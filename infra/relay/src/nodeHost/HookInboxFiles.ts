import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import * as HookInbox from "../hooks/HookInbox.ts";
import * as HookInboxStore from "../hooks/HookInboxStore.ts";
import { sendUpstream, TUNNEL_OFFLINE_STATUS } from "../hooks/upstream.ts";

// Same classification as the Worker's `HookInboxObject`.
const UNREACHABLE_STATUSES = new Set([502, 503, 504, TUNNEL_OFFLINE_STATUS]);
const BUSY_STATUSES = new Set([429, 500]);
const RUN_FAILURE_RETRY_MS = 60_000;
const ENDPOINT_KEY = /^[A-Za-z0-9_-]{1,128}$/u;
const FILE_SUFFIX = ".sqlite";
// SQLite's own companions of a database file.
const COMPANION_SUFFIXES = ["", "-wal", "-shm", "-journal"];

interface OpenInbox {
  readonly context: Context.Context<SqlClient.SqlClient>;
  readonly scope: Scope.Closeable;
}

/**
 * Held webhooks without Durable Objects: one SQLite file per environment endpoint, holding the
 * rows `HookInboxStore` defines, and a timer in place of the object's alarm. Files outlive the
 * process, and `start` picks up every inbox that still holds requests. A file exists only while
 * its inbox holds something: clearing or emptying an inbox closes and removes it.
 */
export const make = Effect.fn("relay.node.hook_inbox.make")(function* (options: {
  /** Folder for the inbox files. Omit to keep inboxes in memory. */
  readonly directory?: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const httpClient = yield* HttpClient.HttpClient;
  const scope = yield* Effect.scope;
  const stores = new Map<string, OpenInbox>();
  const alarms = new Map<string, number>();
  const changed = yield* Queue.sliding<void>(1);
  const cleared: Array<string> = [];
  // Opening, closing and the short writes take turns, so no write meets a closing database.
  const gate = Semaphore.makeUnsafe(1);

  if (options.directory !== undefined) {
    yield* fs.makeDirectory(options.directory, { recursive: true, mode: 0o700 });
  }

  const fileOf = (endpointKey: string) =>
    options.directory === undefined
      ? null
      : path.join(options.directory, `${endpointKey}${FILE_SUFFIX}`);

  // The key becomes a file name, so it is checked before any path is built from it.
  const checkedKey = (endpointKey: string) =>
    ENDPOINT_KEY.test(endpointKey)
      ? Effect.void
      : Effect.die(new Error("Refused a hook inbox key that is not a plain name."));

  const build = Effect.fn("relay.node.hook_inbox.build_store")(function* (
    endpointKey: string,
    filename: string,
  ) {
    const storeScope = yield* Scope.fork(scope);
    const context = yield* Layer.buildWithScope(NodeSqliteClient.layer({ filename }), storeScope);
    // Only the relay's account should be able to read a held request. Windows inherits the folder ACL.
    if (filename !== ":memory:" && (yield* HostProcess.Platform) !== "win32") {
      yield* fs.chmod(filename, 0o600);
    }
    yield* HookInboxStore.migrate.pipe(Effect.provide(context));
    const store: OpenInbox = { context, scope: storeScope };
    stores.set(endpointKey, store);
    return store;
  }, Effect.orDie);

  const openStore = Effect.fn("relay.node.hook_inbox.open_store")(function* (endpointKey: string) {
    const open = stores.get(endpointKey);
    if (open !== undefined) return open;
    yield* checkedKey(endpointKey);
    return yield* build(endpointKey, fileOf(endpointKey) ?? ":memory:");
  });

  /** Never creates an inbox: answers null when nothing is held for the endpoint. */
  const openExisting = Effect.fn("relay.node.hook_inbox.open_existing")(function* (
    endpointKey: string,
  ) {
    const open = stores.get(endpointKey);
    if (open !== undefined) return open;
    yield* checkedKey(endpointKey);
    const filename = fileOf(endpointKey);
    if (filename === null || !(yield* fs.exists(filename))) return null;
    return yield* build(endpointKey, filename);
  }, Effect.orDie);

  /** Closes the inbox and deletes its file. Does nothing, and creates nothing, when there is none. */
  const remove = Effect.fn("relay.node.hook_inbox.remove")(function* (endpointKey: string) {
    yield* checkedKey(endpointKey);
    const open = stores.get(endpointKey);
    stores.delete(endpointKey);
    alarms.delete(endpointKey);
    if (open !== undefined) yield* Scope.close(open.scope, Exit.void);
    const filename = fileOf(endpointKey);
    if (filename === null) return;
    for (const suffix of COMPANION_SUFFIXES) {
      yield* fs.remove(`${filename}${suffix}`, { force: true });
    }
  }, Effect.orDie);

  const holdsNothing = Effect.fn("relay.node.hook_inbox.holds_nothing")(function* (
    store: OpenInbox,
  ) {
    return yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<{ readonly id: string }>`SELECT id FROM held_hooks LIMIT 1`;
      return rows.length === 0;
    }).pipe(Effect.provide(store.context), Effect.orDie);
  });

  const scheduleBy = (endpointKey: string, at: number) =>
    Effect.sync(() => {
      const current = alarms.get(endpointKey);
      if (current === undefined || current > at) {
        alarms.set(endpointKey, at);
        Queue.offerUnsafe(changed, undefined);
      }
    });

  const deliver = (baseUrl: string, hook: HookInboxStore.HeldHook) =>
    sendUpstream(baseUrl, hook).pipe(
      Effect.result,
      Effect.map((result): HookInboxStore.DeliveryOutcome => {
        // Timeouts may have executed; retries reuse delivery IDs for environment deduplication.
        if (Result.isFailure(result) || Option.isNone(result.success)) return "unreachable";
        const status = result.success.value.status;
        if (UNREACHABLE_STATUSES.has(status)) return "unreachable";
        if (BUSY_STATUSES.has(status)) return "busy";
        return "delivered";
      }),
      Effect.provideService(HttpClient.HttpClient, httpClient),
    );

  /** Delivers what is due for one inbox, as the Durable Object's alarm does. */
  const drain = Effect.fn("relay.node.hook_inbox.drain")(function* (endpointKey: string) {
    const store = stores.get(endpointKey);
    if (store === undefined) return null;
    const nextAt = yield* HookInboxStore.deliverDue(deliver).pipe(
      Effect.provide(store.context),
      Effect.orDie,
    );
    if (nextAt !== null) return nextAt;
    // Nothing left to deliver: an empty inbox keeps no file. A hold that came in meanwhile stays.
    yield* gate.withPermits(1)(
      Effect.gen(function* () {
        if (stores.get(endpointKey) === store && (yield* holdsNothing(store))) {
          yield* remove(endpointKey);
        }
      }),
    );
    return null;
  });

  const runAlarm = Effect.fn("relay.node.hook_inbox.run_alarm")(
    function* (endpointKey: string) {
      const store = yield* gate.withPermits(1)(openExisting(endpointKey));
      if (store === null) return;
      const nextAt = yield* drain(endpointKey).pipe(
        // An inbox cleared in the middle of a run closed its database under it: nothing to retry.
        Effect.catchCause((cause) =>
          stores.get(endpointKey) === store ? Effect.failCause(cause) : Effect.succeed(null),
        ),
      );
      if (nextAt !== null) yield* scheduleBy(endpointKey, nextAt);
    },
    (effect, endpointKey) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Held webhook delivery run failed", { cause }).pipe(
            Effect.andThen(Clock.currentTimeMillis),
            Effect.flatMap((now) => scheduleBy(endpointKey, now + RUN_FAILURE_RETRY_MS)),
          ),
        ),
        Effect.withSpan("relay.inbox.deliver", {
          root: true,
          attributes: { "relay.hook.endpoint_key": endpointKey },
        }),
      ),
  );

  /** Runs alarms as they come due, until interrupted. */
  const run = Effect.gen(function* () {
    while (true) {
      const now = yield* Clock.currentTimeMillis;
      const due = Array.from(alarms).filter(([, at]) => at <= now);
      for (const [endpointKey] of due) alarms.delete(endpointKey);
      yield* Effect.forEach(due, ([endpointKey]) => runAlarm(endpointKey), { discard: true });
      if (due.length > 0) continue;
      const next = Math.min(...alarms.values());
      yield* Number.isFinite(next)
        ? Queue.take(changed).pipe(Effect.timeoutOption(Math.max(next - now, 1)))
        : Queue.take(changed);
    }
  });

  /** Schedules every inbox file left by an earlier process, then runs alarms. */
  const start = Effect.gen(function* () {
    if (options.directory !== undefined) {
      const now = yield* Clock.currentTimeMillis;
      const names = yield* fs.readDirectory(options.directory).pipe(Effect.orElseSucceed(() => []));
      for (const name of names) {
        if (!name.endsWith(FILE_SUFFIX)) continue;
        const endpointKey = name.slice(0, -FILE_SUFFIX.length);
        if (ENDPOINT_KEY.test(endpointKey)) yield* scheduleBy(endpointKey, now);
      }
    }
    return yield* run;
  });

  const failed =
    (operation: HookInbox.HookInboxError["operation"], endpointKey: string) =>
    <A>(effect: Effect.Effect<A>) =>
      effect.pipe(
        Effect.catchDefect((cause) =>
          Effect.fail(new HookInbox.HookInboxError({ operation, endpointKey, cause })),
        ),
        Effect.provideService(Scope.Scope, scope),
      );

  const service = HookInbox.HookInbox.of({
    hold: Effect.fn("relay.node.hook_inbox.hold")(function* ({ endpointKey, baseUrl, hook }) {
      return yield* Effect.gen(function* () {
        const store = yield* openStore(endpointKey);
        const dueAt = yield* HookInboxStore.hold(hook, baseUrl).pipe(
          Effect.provide(store.context),
          Effect.orDie,
        );
        if (dueAt === null) return false;
        yield* scheduleBy(endpointKey, dueAt);
        return true;
      }).pipe(gate.withPermits(1), failed("hold", endpointKey));
    }),
    wake: Effect.fn("relay.node.hook_inbox.wake")(function* ({ endpointKey, baseUrl }) {
      return yield* Effect.gen(function* () {
        const store = yield* openExisting(endpointKey);
        if (store === null) return false;
        const pending = yield* HookInboxStore.wake(baseUrl).pipe(
          Effect.provide(store.context),
          Effect.orDie,
        );
        if (pending) yield* scheduleBy(endpointKey, yield* Clock.currentTimeMillis);
        return pending;
      }).pipe(gate.withPermits(1), failed("wake", endpointKey));
    }),
    clear: Effect.fn("relay.node.hook_inbox.clear")(function* ({ endpointKey }) {
      return yield* remove(endpointKey).pipe(
        Effect.tap(() => Effect.sync(() => void cleared.push(endpointKey))),
        gate.withPermits(1),
        failed("clear", endpointKey),
      );
    }),
  });

  return {
    stores,
    /** Every endpoint cleared since start, oldest first. */
    clearedEndpoints: cleared,
    drain,
    start,
    layer: Layer.succeed(HookInbox.HookInbox, service),
  };
});

export type HookInboxFiles = Effect.Success<ReturnType<typeof make>>;
