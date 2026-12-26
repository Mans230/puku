// oxlint-disable effecttsgo/node-builtin-import -- Command entry point: reads argv and request files in the data folder.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as DataAccess from "./DataAccess.ts";
import * as HostFiles from "./HostFiles.ts";
import * as Logging from "./Logging.ts";
import * as NodeRelayConfig from "./NodeRelayConfig.ts";

// The relay itself takes seconds to load, so only the commands that run it or open its database do.
const loadHost = Effect.promise(() => import("./host.ts"));
const loadDatabase = Effect.promise(() => import("./PgliteRelayDb.ts"));

// Clerk's SDK reports usage to Clerk for development instances unless this is set.
process.env.CLERK_TELEMETRY_DISABLED ??= "1";

const USAGE = `Usage: node infra/relay/src/nodeHost/bin.ts <command>

  serve            Run the relay (the default).
  check            Read the configuration and say what is set, without starting anything.
  stop             Ask the running relay to finish its requests and exit.
  backup           Write a database backup now. Works while the relay runs.
  restore <file>   Replace the database with a backup. The relay must be stopped.
  secure           Create the data folders and restrict them to the relay's account.

Configuration comes from environment variables. Use node --env-file=<file> to load them.`;

const waitUntil = Effect.fn("relay.node.cli.wait_until")(function* <E, R>(
  done: Effect.Effect<boolean, E, R>,
  attempts: number,
) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (yield* done) return true;
    yield* Effect.sleep("500 millis");
  }
  return yield* done;
});

// To standard error: run-relay.ps1 keeps that stream, so a failed start is in service.log.
const fail = (message: string) =>
  Console.error(message).pipe(Effect.andThen(Effect.sync(() => void (process.exitCode = 1))));

/** The file given to Node's `--env-file`, which is where the settings and their secrets live. */
const settingsFileFromArguments = (): string | null => {
  const args = process.execArgv;
  for (let index = args.length - 1; index >= 0; index--) {
    const [, inline] = /^--env-file(?:-if-exists)?=(.*)$/u.exec(args[index]!) ?? [];
    if (inline !== undefined) return NodePath.resolve(inline);
    if (/^--env-file(?:-if-exists)?$/u.test(args[index]!) && args[index + 1] !== undefined) {
      return NodePath.resolve(args[index + 1]!);
    }
  }
  return null;
};

const accessTargets = (settings: NodeRelayConfig.RelayNodeSettings): DataAccess.AccessTargets => ({
  dataDir: settings.dataDir,
  settingsFile: settingsFileFromArguments(),
  // A named account means a real install, which must not run from files that account can change.
  program:
    settings.access.windowsAccount === null
      ? null
      : {
          codeRoot: NodeURL.fileURLToPath(new URL("../../../../", import.meta.url)),
          nodeExe: process.execPath,
        },
});

const serve = Effect.gen(function* () {
  const settings = yield* NodeRelayConfig.load;
  // Before anything is loaded or written: the relay does not run on files open to other accounts.
  yield* DataAccess.createDataFolder(settings.dataDir, settings.access);
  yield* DataAccess.verifyAccess(accessTargets(settings), settings.access);
  const Host = yield* loadHost;
  const paths = HostFiles.dataPaths(settings.dataDir);
  // The one writer of relay.log: the request lines and the relay's own log lines share it.
  const writeLog = Logging.makeLogFile({ directory: paths.logs, ...settings.log });
  yield* Host.serve(settings, {
    // No address, query string or user agent: enough to see load and failures, nothing personal.
    onAccess: (access) =>
      writeLog(
        JSON.stringify({
          timestamp: DateTime.formatIso(DateTime.nowUnsafe()),
          level: "INFO",
          message: "request",
          method: access.method,
          path: Host.accessLogPath(access.path),
          status: access.status,
          durationMs: access.durationMs,
        }),
      ),
  }).pipe(Effect.scoped, Effect.provide(Logging.layer(writeLog)));
});

const check = Effect.gen(function* () {
  const settings = yield* NodeRelayConfig.load;
  const { allowedUsers, relay } = settings;
  const running = yield* HostFiles.isRunning(settings.dataDir);
  yield* Console.log(
    [
      `Public origin:        ${settings.publicOrigin}`,
      `Listens on:           ${settings.listenHost}:${settings.listenPort}`,
      `Data folder:          ${settings.dataDir}`,
      `Trusted proxy hops:   ${settings.trustedProxyHops}`,
      `Windows account:      ${settings.access.windowsAccount ?? "the account that runs each command"}`,
      `Failed sign-in limit: ${
        settings.authFailuresPerMinute > 0
          ? `${settings.authFailuresPerMinute} a minute for each address`
          : "off"
      }`,
      `API description:      ${settings.publicDocs ? "public" : "hidden"}`,
      `Host requests:        ${settings.hostRequests ? "on" : "off"}`,
      `Clerk issuer:         ${settings.clerkIssuer}`,
      `OAuth applications:   ${
        settings.oauthClientIds === null
          ? "any of the Clerk instance"
          : `${settings.oauthClientIds.size} allowed`
      }`,
      `Clerk audience:       ${relay.clerkJwtAudience}`,
      `Tunnel zone:          ${relay.managedEndpointBaseDomain ?? "not configured (linking is off)"}`,
      `Tunnel name prefix:   ${relay.managedEndpointNamespace}`,
      `Tunnel cleanup:       ${relay.managedEndpointCleanupMode}`,
      `Allowed users:        ${
        allowedUsers.allowAll
          ? "everyone in the Clerk instance"
          : `${allowedUsers.userIds.size} user IDs, ${allowedUsers.emails.size} addresses${
              allowedUsers.userIds.size + allowedUsers.emails.size === 0
                ? " (nobody can sign in)"
                : ""
            }`
      }`,
      `Push (APNs/FCM/web):  ${relay.apns ? "on" : "off"}/${relay.fcmServiceAccount ? "on" : "off"}/${relay.webPush ? "on" : "off"}`,
      `Backups:              ${
        settings.backup.intervalHours > 0
          ? `every ${settings.backup.intervalHours} h, keep ${settings.backup.keep}`
          : "off"
      }`,
      `Running relay:        ${running ? `yes (process ${HostFiles.recordedPid(settings.dataDir) ?? "unknown"})` : "no"}`,
    ].join("\n"),
  );
  yield* DataAccess.verifyAccess(accessTargets(settings), settings.access);
  yield* Console.log("File access:          closed to other accounts");
});

const stop = Effect.gen(function* () {
  const settings = yield* NodeRelayConfig.load;
  const paths = HostFiles.dataPaths(settings.dataDir);
  const running = HostFiles.isRunning(settings.dataDir);
  if (!(yield* running)) return yield* Console.log("No relay is running on this data folder.");
  NodeFS.writeFileSync(paths.stopRequest, "");
  const stopped = yield* waitUntil(
    Effect.map(running, (isRunning) => !isRunning),
    60,
  );
  if (!stopped) return yield* fail("The relay did not stop within 30 seconds.");
  yield* Console.log("The relay stopped.");
});

const backup = Effect.gen(function* () {
  const settings = yield* NodeRelayConfig.load;
  const paths = HostFiles.dataPaths(settings.dataDir);
  if (yield* HostFiles.isRunning(settings.dataDir)) {
    // The running relay owns the database, so it takes the backup.
    const before = new Set(
      NodeFS.existsSync(paths.backups) ? NodeFS.readdirSync(paths.backups) : [],
    );
    NodeFS.writeFileSync(paths.backupRequest, "");
    const done = yield* waitUntil(
      Effect.sync(() => !NodeFS.existsSync(paths.backupRequest)),
      120,
    );
    const created = NodeFS.existsSync(paths.backups)
      ? NodeFS.readdirSync(paths.backups).filter(
          (name) => !before.has(name) && name.endsWith(".tar.gz"),
        )
      : [];
    const file = created[0];
    if (!done || file === undefined) {
      return yield* fail("The relay did not write a backup. See its log.");
    }
    return yield* Console.log(`Backup written: ${NodePath.join(paths.backups, file)}`);
  }
  const Host = yield* loadHost;
  const PgliteRelayDb = yield* loadDatabase;
  const path = yield* Effect.scoped(
    Effect.gen(function* () {
      yield* HostFiles.acquireInstanceLock(settings.dataDir);
      yield* DataAccess.secureDataFolders(settings.dataDir, settings.access);
      const db = yield* PgliteRelayDb.make({
        dataDir: paths.database,
        migrations: Host.migrationSets(),
      });
      return yield* Host.writeBackup(db, paths.backups, settings.backup.keep);
    }),
  );
  yield* Console.log(`Backup written: ${path}`);
});

const restore = Effect.fn("relay.node.cli.restore")(function* (file: string | undefined) {
  const settings = yield* NodeRelayConfig.load;
  const paths = HostFiles.dataPaths(settings.dataDir);
  if (file === undefined || !NodeFS.existsSync(file)) {
    return yield* fail("Give the path of a backup file: restore <file>");
  }
  if (yield* HostFiles.isRunning(settings.dataDir)) {
    return yield* fail("Stop the relay first: a running relay owns the database.");
  }
  const Host = yield* loadHost;
  const PgliteRelayDb = yield* loadDatabase;
  const dump = new Uint8Array(NodeFS.readFileSync(file));
  const aside = `${paths.database}.before-restore-${yield* Clock.currentTimeMillis}`;
  const tables = yield* Effect.scoped(
    Effect.gen(function* () {
      yield* HostFiles.acquireInstanceLock(settings.dataDir);
      // The current database is moved aside, not deleted, so a wrong restore can be undone by hand.
      const hadDatabase = NodeFS.existsSync(paths.database);
      if (hadDatabase) NodeFS.renameSync(paths.database, aside);
      yield* Effect.addFinalizer((exit) =>
        Effect.sync(() => {
          if (exit._tag === "Success") return;
          NodeFS.rmSync(paths.database, { recursive: true, force: true });
          if (hadDatabase) NodeFS.renameSync(aside, paths.database);
        }),
      );
      // The new database folder is restricted while it is still empty. Whoever runs the restore,
      // the relay's account can open the result.
      yield* DataAccess.secureDataFolders(settings.dataDir, settings.access);
      const db = yield* PgliteRelayDb.make({
        dataDir: paths.database,
        migrations: Host.migrationSets(),
        restoreFrom: dump,
      });
      const rows = yield* db.query<{ readonly n: number }>(
        `SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = 'public'`,
      );
      return { count: rows[0]?.n ?? 0, hadDatabase };
    }),
  );
  yield* Console.log(
    `Restored ${tables.count} tables from ${file}.${tables.hadDatabase ? ` The previous database is in ${aside}.` : ""}`,
  );
});

const secure = Effect.gen(function* () {
  const settings = yield* NodeRelayConfig.load;
  const result = yield* DataAccess.secureDataFolders(settings.dataDir, settings.access);
  yield* Console.log(
    [
      "Restricted to the relay's account, SYSTEM and Administrators:",
      ...DataAccess.privateFolders(settings.dataDir).map((folder) => `  ${folder}`),
      ...(result.runsAsGrantedAccount
        ? []
        : [
            `The relay's account is ${settings.access.windowsAccount}, which is not the account running this command.`,
          ]),
    ].join("\n"),
  );
});

const program = Effect.gen(function* () {
  switch (process.argv[2] ?? "serve") {
    case "serve":
      return yield* serve;
    case "check":
      return yield* check;
    case "stop":
      return yield* stop;
    case "backup":
      return yield* backup;
    case "restore":
      return yield* restore(process.argv[3]);
    case "secure":
      return yield* secure;
    default:
      return yield* fail(USAGE);
  }
});

program.pipe(
  // One plain line instead of a stack trace: the usual cause is a missing or mistyped setting.
  Effect.catchTags({
    ConfigError: (error) => fail(`Configuration problem: ${error.message}`),
    RelayHostError: (error) => fail(error.message),
    DataAccessError: (error) => fail(error.message),
    DataAccessOpen: (error) => fail(error.message),
  }),
  Effect.provide(Layer.merge(NodeServices.layer, Logging.layerConsoleOnly)),
  NodeRuntime.runMain,
);
