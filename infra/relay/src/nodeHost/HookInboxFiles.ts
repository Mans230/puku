import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Scope from "effect/Scope";
import type * as SqlClient from "effect/sql/SqlClient";

import * as HookInbox from "../hooks/HookInbox.ts";
import * as HookInboxStore from "../hooks/HookInboxStore.ts";
import { sendUpstream, TUNNEL_OFFLINE_STATUS } from "../hooks/upstream.ts";

// Same classification as the Worker's `HookInboxObject`.
const UNREACHABLE_STATUSES = new Set([502, 503, 504, TUNNEL_OFFLINE_STATUS]);
const BUSY_STATUSES = new Set([429, 500]);
const RUN_FAILURE_RETRY_MS = 60_000;
const ENDPOINT_KEY = /^[A-Za-z0-9_-]{1,128}$/u;
const FILE_SUFFIX = ".sqlite";

/**
 * Held webhooks without Durable Objects: one SQLite file per environment endpoint, holding the
 * rows `HookInboxStore` defines, and a timer in place of the object's alarm. Files outlive the
 * process, and `start` picks up every inbox that still holds requests.
 */
export const make = Effect.fn("relay.node.hook_inbox.make")(function* (options: {
  /** Folder for the inbox files. Omit to keep inboxes in memory. */
  readonly directory?: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const httpClient = yield* HttpClient.HttpClient;
  const scope = yield* Effect.scope;
  const stores = new Map<string, Context.Context<SqlClient.SqlClient>>();
  const alarms = new Map<string, number>();
  const changed = yield* Queue.sliding<void>(1);
  const cleared: Array<string> = [];

  if (options.directory !== undefined) {
    yield* fs.makeDirectory(options.directory, { recursive: true });
  }

  const openStore = Effect.fn("relay.node.hook_inbox.open_store")(function* (endpointKey: string) {
    const existing = stores.get(endpointKey);
    if (existing !== undefined) return existing;
    if (!ENDPOINT_KEY.test(endpointKey)) {
      return yield* Effect.die(new Error("Refused a hook inbox key that is not a plain name."));
    }
    const filename =
      options.directory === undefined
        ? ":memory:"
        : path.join(options.directory, `${endpointKey}${FILE_SUFFIX}`);
    const store = yield* Layer.buildWithScope(NodeSqliteClient.layer({ filename }), scope);
    yield* HookInboxStore.migrate.pipe(Effect.provide(store));
    stores.set(endpointKey, store);
    return store;
  }, Effect.orDie);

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
    return yield* HookInboxStore.deliverDue(deliver).pipe(Effect.provide(store), Effect.orDie);
  });

  const runAlarm = (endpointKey: string) =>
    openStore(endpointKey).pipe(
      Effect.andThen(drain(endpointKey)),
      Effect.flatMap((nextAt) => (nextAt === null ? Effect.void : scheduleBy(endpointKey, nextAt))),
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
          Effect.provide(store),
          Effect.orDie,
        );
        if (dueAt === null) return false;
        yield* scheduleBy(endpointKey, dueAt);
        return true;
      }).pipe(failed("hold", endpointKey));
    }),
    wake: Effect.fn("relay.node.hook_inbox.wake")(function* ({ endpointKey, baseUrl }) {
      return yield* Effect.gen(function* () {
        const store = yield* openStore(endpointKey);
        const pending = yield* HookInboxStore.wake(baseUrl).pipe(
          Effect.provide(store),
          Effect.orDie,
        );
        if (pending) yield* scheduleBy(endpointKey, yield* Clock.currentTimeMillis);
        return pending;
      }).pipe(failed("wake", endpointKey));
    }),
    clear: Effect.fn("relay.node.hook_inbox.clear")(function* ({ endpointKey }) {
      return yield* Effect.gen(function* () {
        const store = yield* openStore(endpointKey);
        yield* HookInboxStore.clear.pipe(Effect.provide(store), Effect.orDie);
        alarms.delete(endpointKey);
        cleared.push(endpointKey);
      }).pipe(failed("clear", endpointKey));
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
