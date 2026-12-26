// oxlint-disable effecttsgo/node-builtin-import -- The tests corrupt and inspect files the host owns.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";

import * as HookInbox from "../hooks/HookInbox.ts";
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

describe("Node relay durability", () => {
  it.effect("queued jobs survive a restart, retry after their delay and end as dead letters", () =>
    Effect.gen(function* () {
      const dataDir = NodePath.join(yield* tempDirectory, "db");

      yield* Effect.scoped(
        Effect.gen(function* () {
          const queues = DurableQueue.make(yield* openDatabase(dataDir));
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
          const db = yield* openDatabase(NodePath.join(root, "db"));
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
      expect(error.reason).toBe("invalid");
      expect(JSON.stringify(error)).not.toContain("leaked-private-key");
      expect(error.message).not.toContain("leaked-private-key");
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
