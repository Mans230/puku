import type {
  ArtifactChange,
  SharedMemoryChangeEvent,
  PlanOrchestratorChange,
  BotConnectionChangeEvent,
  TaskChange,
} from "@t3tools/tasks-contracts/v1";
import * as Schema from "effect/Schema";

import { isUnknownMethodError } from "./unknownMethod.ts";

/** A server without the stream gets it only with an update, so it is asked rarely. */
const UNKNOWN_METHOD_RETRY_MS = 300_000;

/** The stream ended without an error, as when its computer goes away; it reconnects. */
export class TaskChangeStreamEnded extends Schema.TaggedError<TaskChangeStreamEnded>()(
  "TaskChangeStreamEnded",
  {},
) {
  override get message(): string {
    return "Task change stream disconnected.";
  }
}

export type TaskChangeListener = (change: TaskChange) => void;
type SubscribeChanges<Change> = (
  listener: (change: Change) => void,
  onError?: (error: unknown) => void,
) => () => void;
export type SubscribeTaskChanges = SubscribeChanges<TaskChange>;
export type SubscribeArtifactChanges = SubscribeChanges<ArtifactChange>;
export type SubscribePlanOrchestratorChanges = SubscribeChanges<PlanOrchestratorChange>;
export type SubscribeSharedMemoryChanges = SubscribeChanges<SharedMemoryChangeEvent>;
export type BotConnectionChange =
  | BotConnectionChangeEvent
  | {
      readonly kind: "sync";
      readonly agentId: null;
      readonly connectionId: null;
      readonly timestamp: null;
    };
export type SubscribeBotConnectionChanges = SubscribeChanges<BotConnectionChange>;

/** Unsequenced invalidations have no replay cursor. Refresh all bots on a replacement session. */
export const createBotConnectionChangeSubscription = (
  open: (
    signal: AbortSignal,
    listener: (change: BotConnectionChangeEvent) => void,
    onReady: () => void,
  ) => Promise<void>,
  retryDelay?: number,
): SubscribeBotConnectionChanges =>
  createChangeSubscription<BotConnectionChange>(
    open,
    () => ({ kind: "sync", agentId: null, connectionId: null, timestamp: null }),
    retryDelay,
  );

/** One stream per environment, shared by the list and selected task details. */
export const createTaskChangeSubscription = (
  open: (signal: AbortSignal, listener: TaskChangeListener) => Promise<void>,
  retryDelay?: number,
): SubscribeTaskChanges =>
  createChangeSubscription(
    open,
    (sequence, missed) => ({
      kind: "sync",
      sequence,
      taskIds: [],
      rootThreadIds: [],
      listChanged: true,
      runsChanged: true,
      ...(missed?.reminders ? { reminders: missed.reminders } : {}),
    }),
    retryDelay,
  );

/** The environment's artifact changes, for every list and open artifact. */
export const createArtifactChangeSubscription = (
  open: (signal: AbortSignal, listener: (change: ArtifactChange) => void) => Promise<void>,
  retryDelay?: number,
): SubscribeArtifactChanges =>
  createChangeSubscription(
    open,
    (sequence, missed) => ({
      kind: "sync",
      sequence,
      artifactIds: [],
      ...(missed?.created ? { created: missed.created } : {}),
    }),
    retryDelay,
  );

export const createPlanOrchestratorChangeSubscription = (
  open: (signal: AbortSignal, listener: (change: PlanOrchestratorChange) => void) => Promise<void>,
  retryDelay?: number,
): SubscribePlanOrchestratorChanges =>
  createChangeSubscription(
    open,
    (sequence) => ({
      kind: "sync",
      sequence,
      defaultsChanged: true,
      threadIds: [],
    }),
    retryDelay,
  );

export const createSharedMemoryChangeSubscription = (
  open: (signal: AbortSignal, listener: (change: SharedMemoryChangeEvent) => void) => Promise<void>,
  retryDelay?: number,
): SubscribeSharedMemoryChanges =>
  createChangeSubscription(
    open,
    (sequence) => ({
      kind: "sync",
      sequence,
      reason: "sync",
      occurredAt: new Date().toISOString() as SharedMemoryChangeEvent["occurredAt"],
    }),
    retryDelay,
  );

function createChangeSubscription<
  Change extends { readonly kind: string; readonly sequence?: number },
>(
  open: (
    signal: AbortSignal,
    listener: (change: Change) => void,
    onReady: () => void,
  ) => Promise<void>,
  /** "Read everything again", with what `missed`, the event after a gap, says only once. */
  sync: (sequence: number, missed?: Change) => Change,
  retryDelay = 1_000,
): SubscribeChanges<Change> {
  const listeners = new Set<{
    readonly listener: (change: Change) => void;
    readonly onError: ((error: unknown) => void) | undefined;
    served: boolean;
  }>();
  let controller: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lastSequence: number | undefined;
  let connected = false;
  let attempts = 0;
  const start = () => {
    const active = new AbortController();
    const reconnecting = controller !== undefined;
    controller = active;
    const deliver = (event: Change, fromStream = true) => {
      if (active.signal.aborted) return;
      let delivered = event;
      if (event.sequence !== undefined) {
        if (event.kind !== "sync") {
          if (lastSequence !== undefined && event.sequence <= lastSequence) return;
          if (lastSequence === undefined || event.sequence !== lastSequence + 1)
            delivered = sync(event.sequence, event);
        }
        lastSequence = event.sequence;
      }
      connected = true;
      if (fromStream) attempts = 0;
      for (const entry of listeners) {
        entry.served = true;
        entry.listener(delivered);
      }
    };
    void open(active.signal, deliver, () => {
      if (reconnecting) deliver(sync(0), false);
    }).then(
      () => retry(new TaskChangeStreamEnded()),
      (error) => retry(error),
    );
    function retry(error: unknown) {
      if (active.signal.aborted || listeners.size === 0) return;
      active.abort();
      connected = false;
      // Only a served, sequenced listener can recover silently. Unsequenced readers
      // need to know their view may be stale until the reconnect invalidation.
      for (const entry of listeners) {
        if (!entry.served || lastSequence === undefined) entry.onError?.(error);
      }
      if (controller !== active) return;
      // Backoff only on connection failures, never periodic data polling.
      timer = setTimeout(
        start,
        isUnknownMethodError(error)
          ? UNKNOWN_METHOD_RETRY_MS
          : Math.min(retryDelay * 2 ** attempts++, 30_000),
      );
    }
  };
  return (listener, onError) => {
    const entry = { listener, onError, served: false };
    listeners.add(entry);
    if (listeners.size === 1) start();
    else if (connected)
      queueMicrotask(() => {
        if (!listeners.has(entry) || !connected) return;
        entry.served = true;
        listener(sync(lastSequence ?? 0));
      });
    return () => {
      listeners.delete(entry);
      if (listeners.size === 0) {
        controller?.abort();
        controller = undefined;
        clearTimeout(timer);
        connected = false;
        lastSequence = undefined;
        attempts = 0;
      }
    };
  };
}
