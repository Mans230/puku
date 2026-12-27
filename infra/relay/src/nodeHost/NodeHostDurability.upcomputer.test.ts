// oxlint-disable effecttsgo/node-builtin-import -- The tests corrupt and inspect files the host owns.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";

import { loadMigratedDump } from "../../testkit/nodeHost/MigratedDatabase.ts";
import * as HookInbox from "../hooks/HookInbox.ts";
import * as DataAccess from "./DataAccess.ts";
import * as DurableQueue from "./DurableQueue.ts";
import * as HookInboxFiles from "./HookInboxFiles.ts";
import * as Host from "./host.ts";
import * as PgliteRelayDb from "./PgliteRelayDb.ts";
import * as SecretKeys from "./SecretKeys.ts";

const QUEUE: DurableQueue.QueueSettings = {
  name: "test-queue",
  batchSize: 10,
  maxRetries: 2,
  retryDelay: "30 seconds",
  deadLetterRetention: "1 day",
};

const openDatabase = (dataDir: string, restoreFrom?: Uint8Array) =>
  PgliteRelayDb.make({
    dataDir,
    migrations: Host.migrationSets(),
    ...(restoreFrom === undefined ? {} : { restoreFrom }),
  });

const tempDirectory = Effect.flatMap(FileSystem.FileSystem, (fs) => fs.makeTempDirectoryScoped());

const SYSTEM = "S-1-5-18";
const ADMINISTRATORS = "S-1-5-32-544";
const LOCAL_SERVICE = "S-1-5-19";

/** Who may reach each path on Windows: sorted account SIDs, with "open" added if it inherits more. */
const windowsAccess = (paths: ReadonlyArray<string>) => {
  const script = `
    $ProgressPreference = 'SilentlyContinue'
    $me = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    foreach ($path in ($env:TEST_ACCESS_PATHS -split [char]10)) {
      $acl = Get-Acl -LiteralPath $path
      $sids = $acl.Access | ForEach-Object {
        if ($_.AccessControlType -ne 'Allow' -or $_.FileSystemRights -ne 'FullControl') { 'other' }
        $_.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value
      }
      if (-not $acl.AreAccessRulesProtected -and ($acl.Access | Where-Object { -not $_.IsInherited })) { $sids += 'open' }
      [Console]::Out.WriteLine((($sids | Sort-Object -Unique) -join ',').Replace($me, 'me'))
    }`;
  return NodeChildProcess.execFileSync(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-EncodedCommand",
      Buffer.from(script, "utf16le").toString("base64"),
    ],
    { env: { ...process.env, TEST_ACCESS_PATHS: paths.join("\n") }, encoding: "utf8" },
  )
    .trim()
    .split(/\r?\n/u)
    .map((line) => line.split(",").toSorted().join(","));
};

describe("Node relay durability", () => {
  it.effect("queued jobs survive a restart, retry after their delay and end as dead letters", () =>
    Effect.gen(function* () {
      const dataDir = NodePath.join(yield* tempDirectory, "db");

      yield* Effect.scoped(
        Effect.gen(function* () {
          const queues = DurableQueue.make(yield* openDatabase(dataDir, yield* loadMigratedDump));
          yield* queues.send(QUEUE.name, [{ job: "ack" }, { job: "retry" }, { job: "undecided" }]);
          const totals = yield* queues.processDue(QUEUE, (messages) =>
            Effect.gen(function* () {
              for (const message of messages) {
                const { job } = message.body as { readonly job: string };
                if (job === "ack") message.ack();
                if (job === "retry") message.retry();
              }
              // The batch fails after two jobs were decided: only the undecided one follows it.
              return yield* Effect.fail("consumer crashed");
            }),
          );
          expect(totals).toMatchObject({ received: 3, acked: 1, retried: 2, dead: 0 });
        }),
      );

      // A new process on the same data folder.
      yield* Effect.scoped(
        Effect.gen(function* () {
          const db = yield* openDatabase(dataDir);
          expect(db.appliedMigrations).toBe(0);
          const queues = DurableQueue.make(db);
          expect(yield* queues.pending(QUEUE.name)).toEqual([
            { job: "retry" },
            { job: "undecided" },
          ]);

          const attempts: Array<number> = [];
          const failing = queues.processDue(QUEUE, (messages) =>
            Effect.sync(() => {
              for (const message of messages) {
                attempts.push(message.attempts);
                message.retry();
              }
            }),
          );
          // Not due yet: the retry delay has not passed.
          expect((yield* failing).received).toBe(0);
          yield* TestClock.adjust("31 seconds");
          expect(yield* failing).toMatchObject({ received: 2, retried: 2 });
          yield* TestClock.adjust("31 seconds");
          expect(yield* failing).toMatchObject({ received: 2, dead: 2 });
          expect(attempts).toEqual([2, 2, 3, 3]);
          expect(yield* queues.pending(QUEUE.name)).toEqual([]);
          expect(yield* queues.deadLetters(QUEUE.name)).toBe(2);
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("a backup restores into an empty folder with its rows and migration history", () =>
    Effect.gen(function* () {
      const root = yield* tempDirectory;
      const backupFile = yield* Effect.scoped(
        Effect.gen(function* () {
          const db = yield* openDatabase(NodePath.join(root, "db"), yield* loadMigratedDump);
          yield* DurableQueue.make(db).send(QUEUE.name, [{ job: "kept" }]);
          return yield* Host.writeBackup(db, NodePath.join(root, "backups"), 2);
        }),
      );
      expect(NodeFS.readdirSync(NodePath.join(root, "backups"))).toEqual([
        NodePath.basename(backupFile),
      ]);

      yield* Effect.scoped(
        Effect.gen(function* () {
          const restored = yield* openDatabase(
            NodePath.join(root, "restored"),
            new Uint8Array(NodeFS.readFileSync(backupFile)),
          );
          expect(restored.appliedMigrations).toBe(0);
          expect(yield* DurableQueue.make(restored).pending(QUEUE.name)).toEqual([{ job: "kept" }]);
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("a held webhook is delivered by the next process", () =>
    Effect.gen(function* () {
      const directory = yield* tempDirectory;
      const delivered = yield* Deferred.make<string>();
      const upstream = Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Deferred.succeed(delivered, request.url).pipe(
            Effect.as(HttpClientResponse.fromWeb(request, new Response("ok", { status: 200 }))),
          ),
        ),
      );
      const platform = Layer.merge(upstream, NodeServices.layer);

      yield* Effect.scoped(
        Effect.gen(function* () {
          const files = yield* HookInboxFiles.make({ directory });
          const inbox = yield* HookInbox.HookInbox.pipe(Effect.provide(files.layer));
          const held = yield* inbox.hold({
            endpointKey: "endpoint1",
            baseUrl: "https://prod-endpoint1.tunnels.example.test",
            hook: {
              id: "delivery-1",
              receivedAt: "1970-01-01T00:00:00.000Z",
              method: "POST",
              rawHookId: "hook-1",
              rawToken: "hook-token",
              hookKey: "hook-1",
              query: "",
              headers: { "content-type": "application/json" },
              body: new TextEncoder().encode("{}"),
            },
          });
          expect(held).toBe(true);
        }),
      ).pipe(Effect.provide(platform));

      yield* Effect.scoped(
        Effect.gen(function* () {
          const files = yield* HookInboxFiles.make({ directory });
          yield* Effect.forkScoped(files.start);
          yield* TestClock.adjust("10 minutes");
          expect(yield* Deferred.await(delivered)).toBe(
            "https://prod-endpoint1.tunnels.example.test/api/hooks/hook-1/hook-token",
          );
        }),
      ).pipe(Effect.provide(platform));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("relay keys are created once, reloaded unchanged and never quoted in errors", () =>
    Effect.gen(function* () {
      const path = NodePath.join(yield* tempDirectory, "keys", "relay-keys.json");
      const first = yield* SecretKeys.loadOrCreate(path);
      const second = yield* SecretKeys.loadOrCreate(path);
      expect(second.cloudMintPublicKey).toBe(first.cloudMintPublicKey);
      expect(Redacted.value(second.cloudMintPrivateKey)).toBe(
        Redacted.value(first.cloudMintPrivateKey),
      );
      expect(first.cloudMintPublicKey).toContain("BEGIN PUBLIC KEY");
      expect(JSON.stringify(first)).not.toContain("PRIVATE KEY");

      NodeFS.writeFileSync(path, '{"version":1,"cloudMintPrivateKey":"leaked-private-key"');
      const error = yield* Effect.flip(SecretKeys.loadOrCreate(path));
      expect(error._tag === "RelayKeyFileError" && error.reason).toBe("invalid");
      expect(JSON.stringify(error)).not.toContain("leaked-private-key");
      expect(error.message).not.toContain("leaked-private-key");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("only the relay's account, SYSTEM and Administrators reach the private folders", () =>
    Effect.gen(function* () {
      const dataDir = yield* tempDirectory;
      const folders = DataAccess.privateFolders(dataDir);
      expect(folders.map((folder) => NodePath.basename(folder)).toSorted()).toEqual([
        "backups",
        "db",
        "hook-inbox",
        "keys",
        "logs",
      ]);
      const first = yield* DataAccess.secureDataFolders(dataDir, { windowsAccount: null });
      expect(first.runsAsGrantedAccount).toBe(true);

      // Written after the folders were restricted, as the relay writes them.
      const keyFile = NodePath.join(dataDir, "keys", "relay-keys.json");
      yield* SecretKeys.loadOrCreate(keyFile);
      const backup = yield* Host.writeBackup(
        { backup: Effect.succeed(new TextEncoder().encode("backup")) },
        NodePath.join(dataDir, "backups"),
        2,
      );
      const everything = [...folders, keyFile, backup];

      if ((yield* HostProcess.Platform) !== "win32") {
        for (const path of everything) expect(NodeFS.statSync(path).mode & 0o077).toBe(0);
        return;
      }
      const mine = ["me", SYSTEM, ADMINISTRATORS].toSorted().join(",");
      expect(windowsAccess(everything)).toEqual(everything.map(() => mine));

      // A named relay account, as when an administrator restores a backup for the service.
      const named = yield* DataAccess.secureDataFolders(dataDir, { windowsAccount: LOCAL_SERVICE });
      expect(named.runsAsGrantedAccount).toBe(false);
      const restored = NodePath.join(dataDir, "db", "restored-by-an-administrator");
      NodeFS.writeFileSync(restored, "data");
      const service = [LOCAL_SERVICE, SYSTEM, ADMINISTRATORS].toSorted().join(",");
      expect(windowsAccess([...everything, restored])).toEqual(
        [...everything, restored].map(() => service),
      );

      const unknown = yield* Effect.flip(
        DataAccess.secureDataFolders(dataDir, { windowsAccount: "no-such-account-here" }),
      );
      expect(unknown.message).toContain("RELAY_WINDOWS_ACCOUNT");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("an inbox keeps a file only while it holds a webhook", () =>
    Effect.gen(function* () {
      const directory = yield* tempDirectory;
      const upstream = Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.succeed(HttpClientResponse.fromWeb(request, new Response("ok", { status: 200 }))),
        ),
      );
      const files = yield* HookInboxFiles.make({ directory }).pipe(Effect.provide(upstream));
      const inbox = yield* HookInbox.HookInbox.pipe(Effect.provide(files.layer));
      const baseUrl = "https://prod-endpoint1.tunnels.example.test";
      const hold = (endpointKey: string) =>
        inbox.hold({
          endpointKey,
          baseUrl,
          hook: {
            id: `delivery-${endpointKey}`,
            receivedAt: "1970-01-01T00:00:00.000Z",
            method: "POST",
            rawHookId: "hook-1",
            rawToken: "hook-token",
            hookKey: "hook-1",
            query: "",
            headers: {},
            body: new TextEncoder().encode("{}"),
          },
        });
      const stored = () => NodeFS.readdirSync(directory).toSorted();

      // Asking about an endpoint that never held anything creates no file.
      expect(yield* inbox.wake({ endpointKey: "never-held", baseUrl })).toBe(false);
      yield* inbox.clear({ endpointKey: "never-held" });
      expect(stored()).toEqual([]);

      expect(yield* hold("cleared")).toBe(true);
      expect(yield* hold("delivered")).toBe(true);
      expect(stored()).toEqual(["cleared.sqlite", "delivered.sqlite"]);
      if ((yield* HostProcess.Platform) !== "win32") {
        for (const name of stored()) {
          expect(NodeFS.statSync(NodePath.join(directory, name)).mode & 0o077).toBe(0);
        }
      }

      // Clearing closes the database, which Windows requires before the file can go.
      yield* inbox.clear({ endpointKey: "cleared" });
      expect(stored()).toEqual(["delivered.sqlite"]);
      expect(files.stores.has("cleared")).toBe(false);
      expect(files.clearedEndpoints).toEqual(["never-held", "cleared"]);

      // Delivering the last held webhook leaves nothing behind either.
      expect(yield* files.drain("delivered")).toBeNull();
      expect(stored()).toEqual([]);
      expect(files.stores.size).toBe(0);

      // A path is never built from a key that is not a plain name.
      const refused = yield* Effect.exit(inbox.clear({ endpointKey: "..\\outside" }));
      expect(refused._tag).toBe("Failure");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
