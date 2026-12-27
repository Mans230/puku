// oxlint-disable effecttsgo/node-builtin-import -- The host owns process-level files: lock, stop and backup requests.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";

import * as IdentityProvider from "../auth/IdentityProvider.ts";
import * as RelayConfiguration from "../Config.ts";
import * as HookForwarder from "../hooks/HookForwarder.ts";
import * as AllowedUsers from "./AllowedUsers.ts";
import * as Assembly from "./assembly.ts";
import * as ClerkInstance from "./ClerkInstance.ts";
import * as CloudflareClients from "./CloudflareClients.ts";
import * as DataAccess from "./DataAccess.ts";
import * as DurableQueue from "./DurableQueue.ts";
import * as HookInboxFiles from "./HookInboxFiles.ts";
import { acquireInstanceLock, dataPaths, RelayHostError } from "./HostFiles.ts";
import * as HttpFront from "./HttpFront.ts";
import * as NodeRelayConfig from "./NodeRelayConfig.ts";
import * as PgliteRelayDb from "./PgliteRelayDb.ts";
import * as SecretKeys from "./SecretKeys.ts";
import * as TokenShape from "./TokenShape.ts";

// Hooks are capped at 1 MiB and app telemetry at 2 MiB by their own routes; this bounds the rest.
const MAX_BODY_BYTES = 4 * 1_048_576;
const REQUEST_POLL = Duration.seconds(1);
const SHUTDOWN_GRACE = Duration.seconds(10);

export const migrationSets = (): ReadonlyArray<PgliteRelayDb.MigrationSet> => [
  // The relay's own migrations, exactly as the Worker deploy applies them.
  {
    name: "relay",
    directory: NodeURL.fileURLToPath(new URL("../../migrations/postgres/", import.meta.url)),
  },
  // Tables only this host uses, kept out of the relay's migration sequence.
  {
    name: "node-host",
    directory: NodeURL.fileURLToPath(new URL("./migrations/", import.meta.url)),
  },
];

const backupFileName = (epochMillis: number) =>
  `relay-db-${DateTime.formatIso(DateTime.makeUnsafe(epochMillis)).replaceAll(/[:.]/gu, "-")}.tar.gz`;

/** Writes one database backup and drops the oldest beyond `keep`. Returns the new file's path. */
export const writeBackup = Effect.fn("relay.node.backup.write")(function* (
  db: Pick<PgliteRelayDb.PgliteRelayDb, "backup">,
  directory: string,
  keep: number,
) {
  const dump = yield* db.backup;
  const now = yield* Clock.currentTimeMillis;
  return yield* Effect.try({
    try: () => {
      NodeFS.mkdirSync(directory, { recursive: true, mode: 0o700 });
      const path = NodePath.join(directory, backupFileName(now));
      // Written beside the final name and renamed, so a crash leaves no half backup that looks whole.
      // Never reuse a previous partial file with unknown permissions.
      NodeFS.writeFileSync(`${path}.partial`, dump, { flag: "wx", mode: 0o600 });
      NodeFS.renameSync(`${path}.partial`, path);
      const backups = NodeFS.readdirSync(directory)
        .filter((name) => /^relay-db-.*\.tar\.gz$/u.test(name))
        .toSorted();
      for (const stale of backups.slice(0, Math.max(backups.length - keep, 0))) {
        NodeFS.rmSync(NodePath.join(directory, stale), { force: true });
      }
      return path;
    },
    catch: (cause) =>
      new RelayHostError({
        reason: "backup-failed",
        detail: "Could not write the database backup.",
        cause,
      }),
  });
});

const newestBackupAgeMs = (directory: string, now: number): number => {
  try {
    const times = NodeFS.readdirSync(directory)
      .filter((name) => /^relay-db-.*\.tar\.gz$/u.test(name))
      .map((name) => NodeFS.statSync(NodePath.join(directory, name)).mtimeMs);
    return times.length === 0 ? Number.POSITIVE_INFINITY : now - Math.max(...times);
  } catch {
    return Number.POSITIVE_INFINITY;
  }
};

const listen = (
  server: ReturnType<typeof HttpFront.createServer>,
  settings: NodeRelayConfig.RelayNodeSettings,
) =>
  Effect.acquireRelease(
    Effect.callback<void, RelayHostError>((resume) => {
      server.once("error", (cause) =>
        resume(
          Effect.fail(
            new RelayHostError({
              reason: "listen-failed",
              detail: `Could not listen on ${settings.listenHost}:${settings.listenPort}.`,
              cause,
            }),
          ),
        ),
      );
      server.listen(settings.listenPort, settings.listenHost, () => resume(Effect.void));
    }),
    () =>
      Effect.callback<void>((resume) => {
        server.close(() => resume(Effect.void));
        server.closeIdleConnections();
      }).pipe(
        // Requests in flight get a moment to finish, then their sockets are closed.
        Effect.timeoutOption(SHUTDOWN_GRACE),
        Effect.andThen(Effect.sync(() => server.closeAllConnections())),
      ),
  );

/**
 * Runs the relay until the process is signalled or a stop is requested (`relay.stop` in the data
 * folder, which is how `stop` works on Windows, where a signal kills without cleanup).
 */
export const serve = Effect.fn("relay.node.serve")(function* (
  settings: NodeRelayConfig.RelayNodeSettings,
  options: { readonly onAccess?: (access: HttpFront.HttpFrontAccess) => void } = {},
) {
  const paths = dataPaths(settings.dataDir);
  yield* DataAccess.createDataFolder(settings.dataDir, settings.access);
  yield* acquireInstanceLock(settings.dataDir);
  NodeFS.rmSync(paths.stopRequest, { force: true });
  NodeFS.rmSync(paths.backupRequest, { force: true });

  // Before the keys, the database or a held webhook is written.
  const access = yield* DataAccess.secureDataFolders(settings.dataDir, settings.access);
  if (!access.runsAsGrantedAccount) {
    yield* Effect.logWarning(
      "The relay is not running as the account named in RELAY_WINDOWS_ACCOUNT.",
    );
  }
  const keys = yield* SecretKeys.loadOrCreate(paths.keys, settings.access);
  const config: RelayConfiguration.RelayConfiguration["Service"] = { ...settings.relay, ...keys };
  const db = yield* PgliteRelayDb.make({
    dataDir: paths.database,
    migrations: migrationSets(),
  });
  if (db.appliedMigrations > 0) {
    yield* Effect.logInfo("Applied database migrations", { count: db.appliedMigrations });
  }
  const layerHttpClient = FetchHttpClient.layer;
  const hookInbox = yield* HookInboxFiles.make({ directory: paths.hookInbox }).pipe(
    Effect.provide(layerHttpClient),
  );

  if (AllowedUsers.isOpenToNobody(settings.allowedUsers)) {
    yield* Effect.logWarning(
      "No allowed users are configured, so every sign-in is refused. Set RELAY_ALLOWED_EMAILS or RELAY_ALLOWED_USER_IDS.",
    );
  }
  if (settings.cloudflare === null) {
    yield* Effect.logWarning(
      "No Cloudflare token is configured, so environments cannot be linked yet.",
    );
  }

  const clerk = ClerkInstance.make(config);
  const allowed = yield* AllowedUsers.make(settings.allowedUsers).pipe(
    Effect.provide(
      TokenShape.layer({
        issuer: settings.clerkIssuer,
        loadKeyIds: clerk.loadKeyIds,
        ...(settings.oauthClientIds === null
          ? {}
          : { oauth: { clientIds: settings.oauthClientIds, inspect: clerk.inspectOAuthToken } }),
      }).pipe(
        Layer.provide(IdentityProvider.layerClerk),
        Layer.provide(Layer.succeed(RelayConfiguration.RelayConfiguration, config)),
      ),
    ),
  );
  const relay = yield* Assembly.make({
    config,
    db,
    queues: DurableQueue.make(db),
    hookInbox,
    layerHttpClient,
    layerIdentity: Layer.succeed(IdentityProvider.IdentityProvider, allowed.identityProvider),
    isUserAllowed: allowed.isAllowed,
    layerCloudflare:
      settings.cloudflare === null
        ? Assembly.layerCloudflareNotConfigured
        : CloudflareClients.layer(settings.cloudflare).pipe(Layer.provide(layerHttpClient)),
  });
  yield* relay.startBackground;

  const takeBackup = writeBackup(db, paths.backups, settings.backup.keep).pipe(
    Effect.tap((path) =>
      Effect.logInfo("Wrote a database backup", { file: NodePath.basename(path) }),
    ),
    Effect.catch((error) => Effect.logError("Database backup failed", { error: error.message })),
  );
  if (settings.backup.intervalHours > 0) {
    const intervalMs = settings.backup.intervalHours * 3_600_000;
    yield* Effect.forkScoped(
      Effect.gen(function* () {
        while (true) {
          const age = newestBackupAgeMs(paths.backups, yield* Clock.currentTimeMillis);
          if (age >= intervalMs) yield* takeBackup;
          yield* Effect.sleep(Duration.minutes(10));
        }
      }),
    );
  }

  const stopRequested = yield* Deferred.make<void>();
  yield* Effect.forkScoped(
    Effect.gen(function* () {
      while (true) {
        yield* Effect.sleep(REQUEST_POLL);
        if (NodeFS.existsSync(paths.backupRequest)) {
          yield* takeBackup;
          NodeFS.rmSync(paths.backupRequest, { force: true });
        }
        if (NodeFS.existsSync(paths.stopRequest)) {
          yield* Deferred.succeed(stopRequested, undefined);
          return;
        }
      }
    }),
  );

  const server = HttpFront.createServer(
    relay.webHandler,
    {
      publicOrigin: settings.publicOrigin,
      trustedProxyHops: settings.trustedProxyHops,
      maxBodyBytes: MAX_BODY_BYTES,
      hideApiDocs: !settings.publicDocs,
      authFailuresPerMinute: settings.authFailuresPerMinute,
      isAuthLimitExempt,
      ...(settings.hostRequests ? {} : { isClosedPath: HttpFront.isHostRequestPath }),
    },
    options.onAccess,
  );
  yield* listen(server, settings);
  yield* Effect.logInfo("Relay is listening", {
    listen: `${settings.listenHost}:${settings.listenPort}`,
    publicOrigin: settings.publicOrigin,
    tunnelZone: config.managedEndpointBaseDomain ?? "not configured",
  });

  yield* Deferred.await(stopRequested);
  yield* Effect.logInfo("Stop requested; shutting down");
  NodeFS.rmSync(paths.stopRequest, { force: true });
});

// Webhook senders are third parties that share addresses, and their route has its own limits.
const isAuthLimitExempt = (path: string) =>
  path === "/health" || HookForwarder.isRelayHookPath(path);

/** Redacts the one path that carries a secret, for the access log. */
export const accessLogPath = (path: string) =>
  HookForwarder.isRelayHookPath(path) ? HookForwarder.redactRelayHookUrl(path) : path;
