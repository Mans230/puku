import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import { makeBotMcpHttpClient } from "./BotMcpHttp.ts";
import { makeBotMcpSseClient } from "./BotMcpSse.ts";
import { makeBotMcpStdioClient } from "./BotMcpStdio.ts";
import {
  BOT_MCP_MAX_CACHED_TOOL_LISTS,
  botMcpError,
  botMcpHandleKey,
  isBotMcpError,
  validateBotMcpHandle,
  type BotMcpClient,
  type BotMcpConnectionHandle,
  type BotMcpError,
  type BotMcpTool,
  type BotMcpToolCallResult,
  type BotMcpTransportConfig,
} from "./BotMcpTypes.ts";

export const BOT_MCP_POOL_DEFAULT_IDLE_TTL_MS = 5 * 60 * 1000;
const BOT_MCP_POOL_DEFAULT_TOOL_CACHE_TTL_MS = 5 * 60 * 1000;
export const BOT_MCP_POOL_DEFAULT_MAX_CLIENTS = 64;
const BOT_MCP_POOL_MIN_SWEEP_INTERVAL_MS = 5;
const BOT_MCP_POOL_MAX_SWEEP_INTERVAL_MS = 5_000;

const isDisconnected = (error: BotMcpError): boolean =>
  error.code === "closed" ||
  error.code === "not_connected" ||
  (error.code === "http_error" && (error.statusCode === undefined || error.statusCode === 404));

export interface BotMcpClientPoolOptions {
  /** Milliseconds a live client may sit unused before it is closed. */
  readonly idleTtlMs?: number;
  /** Maximum age of a live client's cached tool list, in milliseconds. */
  readonly toolCacheTtlMs?: number;
  /** Maximum number of live clients kept across all bot connections. */
  readonly maxClients?: number;
  /** Maximum number of cached `tools/list` results kept across revisions. */
  readonly maxCachedToolLists?: number;
  /** Clock used for idle and cache expiry checks. */
  readonly now?: () => number;
  /** Transport connector override; defaults to the real stdio/HTTP/SSE clients. */
  readonly createClient?: (
    config: BotMcpTransportConfig,
    handle: BotMcpConnectionHandle,
  ) => Effect.Effect<BotMcpClient, BotMcpError>;
}

export interface BotMcpClientPoolShape {
  readonly listTools: (
    handle: BotMcpConnectionHandle,
    config: BotMcpTransportConfig,
    options?: { readonly forceRefresh?: boolean },
  ) => Effect.Effect<ReadonlyArray<BotMcpTool>, BotMcpError>;
  readonly callTool: (
    handle: BotMcpConnectionHandle,
    config: BotMcpTransportConfig,
    toolName: string,
    args?: Readonly<Record<string, unknown>>,
  ) => Effect.Effect<BotMcpToolCallResult, BotMcpError>;
  /** Closes every live client and drops cached tool lists for one connection. */
  readonly invalidateConnection: (connectionId: string) => Effect.Effect<void>;
  /** Closes every live client and makes the pool refuse further work. */
  readonly closeAll: () => Effect.Effect<void>;
  readonly liveClientCount: Effect.Effect<number>;
  readonly cachedToolListCount: Effect.Effect<number>;
}

export class BotMcpClientPool extends Context.Service<BotMcpClientPool, BotMcpClientPoolShape>()(
  "@t3tools/tasks-server/botConnections/mcp/BotMcpClientPool",
) {}

const createTransportClient = (
  config: BotMcpTransportConfig,
): Effect.Effect<BotMcpClient, BotMcpError> => {
  switch (config.transport) {
    case "stdio":
      return makeBotMcpStdioClient(config);
    case "http":
      return makeBotMcpHttpClient(config);
    case "sse":
      return makeBotMcpSseClient(config);
    default:
      return Effect.fail(botMcpError("invalid_config", "Unsupported MCP transport configuration"));
  }
};

interface ClientSlot {
  readonly connectionId: string;
  readonly cancelled: Deferred.Deferred<never, BotMcpError>;
}

interface PoolEntry {
  readonly key: string;
  readonly handle: BotMcpConnectionHandle;
  readonly slot: ClientSlot;
  readonly client: BotMcpClient;
  lastUsedAt: number;
  inFlight: number;
  retired: boolean;
}

interface CachedToolList {
  readonly expiresAt: number;
  readonly tools: ReadonlyArray<BotMcpTool>;
}

// The full handle separates bots sharing a connection and invalidates clients when credentials change.
export const makeBotMcpClientPool = Effect.fn("BotMcpClientPool.make")(function* (
  options: BotMcpClientPoolOptions = {},
): Effect.fn.Return<BotMcpClientPoolShape, never, Scope.Scope> {
  const idleTtlMs = Math.max(1, Math.floor(options.idleTtlMs ?? BOT_MCP_POOL_DEFAULT_IDLE_TTL_MS));
  const toolCacheTtlMs =
    options.toolCacheTtlMs !== undefined && Number.isFinite(options.toolCacheTtlMs)
      ? Math.max(0, Math.floor(options.toolCacheTtlMs))
      : BOT_MCP_POOL_DEFAULT_TOOL_CACHE_TTL_MS;
  const maxClients = Math.max(
    1,
    Math.floor(options.maxClients ?? BOT_MCP_POOL_DEFAULT_MAX_CLIENTS),
  );
  const maxCachedToolLists = Math.max(
    1,
    Math.floor(options.maxCachedToolLists ?? BOT_MCP_MAX_CACHED_TOOL_LISTS),
  );
  const clock = yield* Clock.Clock;
  const now = options.now ?? (() => clock.currentTimeMillisUnsafe());
  const createClient = options.createClient ?? createTransportClient;

  const entries = new Map<string, PoolEntry>();
  const cachedTools = new Map<PoolEntry, CachedToolList>();
  // Count connecting and closing transports as well as clients available for checkout.
  const slots = new Set<ClientSlot>();
  let capacityChanged: Deferred.Deferred<void> | undefined;
  const locks = new Map<string, Semaphore.Semaphore>();
  // Incremented by invalidateConnection so an in-flight connect cannot insert a stale client.
  const epochs = new Map<string, number>();
  let closed = false;

  const lockFor = (key: string): Semaphore.Semaphore => {
    let lock = locks.get(key);
    if (lock === undefined) {
      lock = Semaphore.makeUnsafe(1);
      locks.set(key, lock);
    }
    return lock;
  };

  const wakeWaiters = () => {
    if (capacityChanged === undefined) return;
    const waiting = capacityChanged;
    capacityChanged = undefined;
    Deferred.doneUnsafe(waiting, Effect.void);
  };

  const releaseSlot = (slot: ClientSlot) =>
    Effect.sync(() => {
      slots.delete(slot);
      wakeWaiters();
    });

  const retire = (entry: PoolEntry): void => {
    entry.retired = true;
    entries.delete(entry.key);
    cachedTools.delete(entry);
  };

  const closeEntries = (retired: ReadonlyArray<PoolEntry>): Effect.Effect<void> =>
    Effect.forEach(
      retired,
      (entry) =>
        Effect.suspend(() => entry.client.close()).pipe(Effect.ensuring(releaseSlot(entry.slot))),
      { concurrency: "unbounded", discard: true },
    ).pipe(Effect.uninterruptible);

  const sweepIdle = Effect.suspend(() => {
    const timestamp = now();
    const expired: PoolEntry[] = [];
    for (const entry of entries.values()) {
      if (entry.inFlight === 0 && timestamp - entry.lastUsedAt >= idleTtlMs) {
        retire(entry);
        expired.push(entry);
      }
    }
    for (const [entry, cached] of cachedTools) {
      if (timestamp >= cached.expiresAt) cachedTools.delete(entry);
    }
    return expired.length === 0 ? Effect.void : closeEntries(expired);
  }).pipe(Effect.uninterruptible);

  const rememberTools = (entry: PoolEntry, tools: ReadonlyArray<BotMcpTool>): void => {
    if (entry.retired || toolCacheTtlMs === 0) return;
    cachedTools.delete(entry);
    cachedTools.set(entry, { expiresAt: now() + toolCacheTtlMs, tools });
    if (cachedTools.size > maxCachedToolLists) {
      const oldest = cachedTools.keys().next();
      if (!oldest.done) cachedTools.delete(oldest.value);
    }
  };

  const isCurrent = (handle: BotMcpConnectionHandle, epoch: number) =>
    !closed && (epochs.get(handle.connectionId) ?? 0) === epoch;

  const createEntry = Effect.fn("BotMcpClientPool.createEntry")(function* (
    key: string,
    handle: BotMcpConnectionHandle,
    config: BotMcpTransportConfig,
    epoch: number,
  ): Effect.fn.Return<PoolEntry, BotMcpError> {
    let oldest: PoolEntry | undefined;
    while (slots.size >= maxClients && isCurrent(handle, epoch)) {
      for (const entry of entries.values()) {
        if (entry.inFlight === 0 && (!oldest || entry.lastUsedAt < oldest.lastUsedAt)) {
          oldest = entry;
        }
      }
      if (oldest) break;
      capacityChanged ??= Deferred.makeUnsafe<void>();
      yield* Effect.interruptible(Deferred.await(capacityChanged));
    }
    if (!isCurrent(handle, epoch)) {
      return yield* botMcpError("closed", "MCP client was invalidated while waiting");
    }

    // Transfer the idle client's slot before yielding to its asynchronous close.
    const slot = {
      connectionId: handle.connectionId,
      cancelled: Deferred.makeUnsafe<never, BotMcpError>(),
    };
    if (oldest) {
      retire(oldest);
      slots.delete(oldest.slot);
    }
    slots.add(slot);
    const client = yield* Effect.gen(function* () {
      if (oldest) yield* oldest.client.close();
      return yield* Deferred.await(slot.cancelled).pipe(
        Effect.raceFirst(Effect.suspend(() => createClient(config, handle))),
        Effect.interruptible,
      );
    }).pipe(Effect.onError(() => releaseSlot(slot)));
    if (!isCurrent(handle, epoch)) {
      yield* client.close().pipe(Effect.ensuring(releaseSlot(slot)));
      return yield* botMcpError("closed", "MCP client was invalidated while connecting");
    }
    const entry: PoolEntry = {
      key,
      handle,
      slot,
      client,
      lastUsedAt: now(),
      inFlight: 1,
      retired: false,
    };
    entries.set(key, entry);
    const stale: PoolEntry[] = [];
    for (const existing of entries.values()) {
      if (
        existing.key !== key &&
        existing.handle.connectionId === handle.connectionId &&
        (existing.handle.agentId ?? "") === (handle.agentId ?? "")
      ) {
        retire(existing);
        stale.push(existing);
      }
    }
    if (stale.length > 0) yield* closeEntries(stale);
    return entry;
  });

  const checkoutClient = (
    key: string,
    handle: BotMcpConnectionHandle,
    config: BotMcpTransportConfig,
    epoch: number,
  ): Effect.Effect<PoolEntry, BotMcpError> =>
    Effect.suspend(() => {
      if (!isCurrent(handle, epoch)) {
        return Effect.fail(botMcpError("closed", "MCP client pool is closed or invalidated"));
      }
      const current = entries.get(key);
      if (current === undefined) return createEntry(key, handle, config, epoch);
      current.inFlight += 1;
      return Effect.succeed(current);
    });

  const finishCall = (entry: PoolEntry, exit: Exit.Exit<unknown, unknown>): Effect.Effect<void> => {
    entry.inFlight -= 1;
    if (entry.retired) return Effect.void;
    entry.lastUsedAt = now();
    if (Exit.isFailure(exit)) {
      cachedTools.delete(entry);
      const failure = Option.getOrUndefined(Exit.findErrorOption(exit));
      if (
        isBotMcpError(failure) &&
        (isDisconnected(failure) ||
          failure.code === "protocol_error" ||
          failure.code === "buffer_overflow")
      ) {
        retire(entry);
        return closeEntries([entry]);
      }
    }
    if (entry.inFlight === 0) wakeWaiters();
    return Effect.void;
  };

  const listTools = Effect.fn("BotMcpClientPool.listTools")(function* (
    handle: BotMcpConnectionHandle,
    config: BotMcpTransportConfig,
    options?: { readonly forceRefresh?: boolean },
  ): Effect.fn.Return<ReadonlyArray<BotMcpTool>, BotMcpError> {
    yield* validateBotMcpHandle(handle);
    const epoch = epochs.get(handle.connectionId) ?? 0;
    yield* sweepIdle;
    const key = botMcpHandleKey(handle);
    return yield* lockFor(key).withPermit(
      Effect.gen(function* () {
        if (!isCurrent(handle, epoch)) {
          return yield* botMcpError("closed", "MCP client pool is closed or invalidated");
        }
        const current = entries.get(key);
        if (current) {
          const cached = cachedTools.get(current);
          cachedTools.delete(current);
          if (!options?.forceRefresh && cached && now() < cached.expiresAt) {
            cachedTools.set(current, cached);
            return cached.tools;
          }
        }
        const fetch = Effect.acquireUseRelease(
          checkoutClient(key, handle, config, epoch),
          (entry) =>
            entry.client
              .listTools()
              .pipe(Effect.tap((tools) => Effect.sync(() => rememberTools(entry, tools)))),
          finishCall,
        );
        // Only retry discovery on a previously established session. Never replay a tool call.
        if (!current) return yield* fetch;
        return yield* fetch.pipe(
          Effect.catchIf(
            (error) => isDisconnected(error) && isCurrent(handle, epoch),
            () => fetch,
          ),
        );
      }),
    );
  });

  const callTool = Effect.fn("BotMcpClientPool.callTool")(function* (
    handle: BotMcpConnectionHandle,
    config: BotMcpTransportConfig,
    toolName: string,
    args?: Readonly<Record<string, unknown>>,
  ): Effect.fn.Return<BotMcpToolCallResult, BotMcpError> {
    yield* validateBotMcpHandle(handle);
    const epoch = epochs.get(handle.connectionId) ?? 0;
    yield* sweepIdle;
    const key = botMcpHandleKey(handle);
    const checkout = Effect.acquireRelease(checkoutClient(key, handle, config, epoch), finishCall);
    return yield* Effect.scoped(
      lockFor(key)
        .withPermit(checkout)
        .pipe(Effect.flatMap((entry) => entry.client.callTool(toolName, args))),
    );
  });

  const invalidate = (connectionId?: string): Effect.Effect<void> =>
    Effect.suspend(() => {
      if (connectionId === undefined) {
        closed = true;
      } else {
        epochs.set(connectionId, (epochs.get(connectionId) ?? 0) + 1);
      }
      for (const slot of slots) {
        if (connectionId === undefined || slot.connectionId === connectionId) {
          Deferred.doneUnsafe(
            slot.cancelled,
            Effect.fail(botMcpError("closed", "MCP client was invalidated")),
          );
        }
      }
      const removed: PoolEntry[] = [];
      for (const entry of entries.values()) {
        if (connectionId === undefined || entry.handle.connectionId === connectionId) {
          retire(entry);
          removed.push(entry);
        }
      }
      wakeWaiters();
      return closeEntries(removed);
    }).pipe(Effect.uninterruptible);

  const invalidateConnection = (connectionId: string): Effect.Effect<void> =>
    typeof connectionId === "string" && connectionId.trim().length > 0
      ? invalidate(connectionId)
      : Effect.void;

  const closeAll = (): Effect.Effect<void> => invalidate();

  const sweepIntervalMs = Math.max(
    BOT_MCP_POOL_MIN_SWEEP_INTERVAL_MS,
    Math.min(Math.floor(idleTtlMs / 2), BOT_MCP_POOL_MAX_SWEEP_INTERVAL_MS),
  );

  yield* Effect.addFinalizer(closeAll);
  yield* Effect.forkScoped(
    Effect.forever(Effect.sleep(Duration.millis(sweepIntervalMs)).pipe(Effect.andThen(sweepIdle))),
  );

  return {
    listTools,
    callTool,
    invalidateConnection,
    closeAll,
    liveClientCount: sweepIdle.pipe(Effect.map(() => entries.size)),
    cachedToolListCount: sweepIdle.pipe(Effect.map(() => cachedTools.size)),
  };
});

export const makeBotMcpClientPoolLive = (
  options: BotMcpClientPoolOptions = {},
): Layer.Layer<BotMcpClientPool> => Layer.effect(BotMcpClientPool, makeBotMcpClientPool(options));

export const BotMcpClientPoolLive: Layer.Layer<BotMcpClientPool> = makeBotMcpClientPoolLive();
