import type { EnvironmentId, ModelSelection, ThreadId } from "@t3tools/contracts";
import type {
  PlanOrchestratorDefaults,
  PlanOrchestratorPhase,
  ThreadPlanOrchestratorState,
} from "@t3tools/tasks-contracts/v1";

import type { TasksWebRpcClient } from "../rpc/index.ts";
import { isUnknownMethodError } from "../rpc/unknownMethod.ts";

export interface PlanOrchestratorDefaultsSnapshot {
  readonly defaults: PlanOrchestratorDefaults | null;
  readonly loaded: boolean;
  readonly failed: boolean;
  readonly unsupported: boolean;
}

export interface ThreadPlanOrchestratorSnapshot {
  readonly state: ThreadPlanOrchestratorState | null;
  readonly loaded: boolean;
  readonly failed: boolean;
  readonly unsupported: boolean;
}

export const EMPTY_ORCHESTRATOR_DEFAULTS_SNAPSHOT: PlanOrchestratorDefaultsSnapshot = {
  defaults: null,
  loaded: false,
  failed: false,
  unsupported: false,
};

export const EMPTY_THREAD_ORCHESTRATOR_SNAPSHOT: ThreadPlanOrchestratorSnapshot = {
  state: null,
  loaded: false,
  failed: false,
  unsupported: false,
};

export const isPlanOrchestratorPhaseActive = (phase: PlanOrchestratorPhase): boolean =>
  phase !== "idle";

export const formatOrchestratorModelPair = (
  planner: ModelSelection | null | undefined,
  executor: ModelSelection | null | undefined,
): string | null => {
  if (!planner || !executor) return null;
  return `${planner.model} -> ${executor.model}`;
};

interface EnvironmentStore {
  defaults: PlanOrchestratorDefaultsSnapshot;
  defaultsFetching: boolean;
  defaultsAgain: boolean;
  readonly threads: Map<ThreadId, ThreadPlanOrchestratorSnapshot>;
  readonly threadsFetching: Set<ThreadId>;
  readonly threadsAgain: Set<ThreadId>;
  readonly listeners: Set<() => void>;
  readonly threadListeners: Map<ThreadId, Set<() => void>>;
  stopChanges: (() => void) | undefined;
  unsupported: boolean;
}

export interface PlanOrchestratorStoreOptions {
  readonly client: (environmentId: EnvironmentId) => Pick<TasksWebRpcClient, "orchestrator">;
}

export function createPlanOrchestratorStore(options: PlanOrchestratorStoreOptions) {
  const stores = new Map<EnvironmentId, EnvironmentStore>();

  const storeFor = (environmentId: EnvironmentId): EnvironmentStore => {
    let store = stores.get(environmentId);
    if (!store) {
      store = {
        defaults: EMPTY_ORCHESTRATOR_DEFAULTS_SNAPSHOT,
        defaultsFetching: false,
        defaultsAgain: false,
        threads: new Map(),
        threadsFetching: new Set(),
        threadsAgain: new Set(),
        listeners: new Set(),
        threadListeners: new Map(),
        stopChanges: undefined,
        unsupported: false,
      };
      stores.set(environmentId, store);
    }
    return store;
  };

  const notifyDefaults = (store: EnvironmentStore) => {
    for (const listener of store.listeners) listener();
  };

  const notifyThread = (store: EnvironmentStore, threadId: ThreadId) => {
    const listeners = store.threadListeners.get(threadId);
    if (listeners) {
      for (const listener of listeners) listener();
    }
  };

  const notifyAll = (store: EnvironmentStore) => {
    notifyDefaults(store);
    for (const threadId of store.threadListeners.keys()) notifyThread(store, threadId);
  };

  const totalListeners = (store: EnvironmentStore) => {
    let count = store.listeners.size;
    for (const set of store.threadListeners.values()) count += set.size;
    return count;
  };

  const markUnsupported = (store: EnvironmentStore) => {
    if (store.unsupported) return;
    store.unsupported = true;
    store.defaults = { defaults: null, loaded: true, failed: false, unsupported: true };
    for (const threadId of new Set([...store.threads.keys(), ...store.threadListeners.keys()])) {
      store.threads.set(threadId, { state: null, loaded: true, failed: false, unsupported: true });
    }
    store.stopChanges?.();
    store.stopChanges = undefined;
    notifyAll(store);
  };

  const refreshDefaults = async (environmentId: EnvironmentId, store: EnvironmentStore) => {
    if (stores.get(environmentId) !== store || store.unsupported) return;
    if (store.defaultsFetching) {
      store.defaultsAgain = true;
      return;
    }
    store.defaultsFetching = true;
    try {
      const defaults = await options.client(environmentId).orchestrator.getDefaults({});
      if (stores.get(environmentId) !== store) return;
      store.defaults = { defaults, loaded: true, failed: false, unsupported: false };
      notifyDefaults(store);
    } catch (error) {
      if (stores.get(environmentId) !== store) return;
      if (isUnknownMethodError(error)) {
        markUnsupported(store);
        return;
      }
      store.defaults = { ...store.defaults, failed: true };
      notifyDefaults(store);
    } finally {
      store.defaultsFetching = false;
      if (store.defaultsAgain && stores.get(environmentId) === store && !store.unsupported) {
        store.defaultsAgain = false;
        void refreshDefaults(environmentId, store);
      }
    }
  };

  const refreshThread = async (
    environmentId: EnvironmentId,
    store: EnvironmentStore,
    threadId: ThreadId,
  ) => {
    if (stores.get(environmentId) !== store || store.unsupported) return;
    if (store.threadsFetching.has(threadId)) {
      store.threadsAgain.add(threadId);
      return;
    }
    store.threadsFetching.add(threadId);
    try {
      const state = await options.client(environmentId).orchestrator.getThread({ threadId });
      if (stores.get(environmentId) !== store) return;
      store.threads.set(threadId, { state, loaded: true, failed: false, unsupported: false });
      notifyThread(store, threadId);
    } catch (error) {
      if (stores.get(environmentId) !== store) return;
      if (isUnknownMethodError(error)) {
        markUnsupported(store);
        return;
      }
      const previous = store.threads.get(threadId) ?? EMPTY_THREAD_ORCHESTRATOR_SNAPSHOT;
      store.threads.set(threadId, { ...previous, failed: true });
      notifyThread(store, threadId);
    } finally {
      store.threadsFetching.delete(threadId);
      if (
        store.threadsAgain.delete(threadId) &&
        stores.get(environmentId) === store &&
        !store.unsupported
      ) {
        void refreshThread(environmentId, store, threadId);
      }
    }
  };

  /** Whether this opened the stream, so changes from before it may have been missed. */
  const ensureSubscribed = (environmentId: EnvironmentId, store: EnvironmentStore) => {
    if (store.stopChanges !== undefined || store.unsupported) return false;
    // Nothing said when these changed while the stream was closed.
    for (const threadId of store.threads.keys())
      if (!store.threadListeners.has(threadId)) store.threads.delete(threadId);
    store.stopChanges = options.client(environmentId).orchestrator.subscribe(
      (change) => {
        if (stores.get(environmentId) !== store || store.unsupported) return;
        if (change.kind === "sync" || change.defaultsChanged) {
          if (store.listeners.size > 0 || store.defaults.loaded) {
            void refreshDefaults(environmentId, store);
          }
        }
        const targets =
          change.kind === "sync"
            ? new Set([
                ...store.threadListeners.keys(),
                ...store.threads.keys(),
                ...store.threadsFetching,
              ])
            : change.threadIds;
        for (const threadId of targets) {
          if (store.threadListeners.has(threadId) || store.threadsFetching.has(threadId)) {
            void refreshThread(environmentId, store, threadId);
          } else {
            // Nobody shows this chat now, so it is read again when somebody does.
            store.threads.delete(threadId);
          }
        }
      },
      (error) => {
        if (isUnknownMethodError(error)) markUnsupported(store);
      },
    );
    return true;
  };

  const releaseIfIdle = (store: EnvironmentStore) => {
    if (totalListeners(store) === 0) {
      store.stopChanges?.();
      store.stopChanges = undefined;
    }
  };

  const setDefaults = (environmentId: EnvironmentId, defaults: PlanOrchestratorDefaults) => {
    const store = storeFor(environmentId);
    store.unsupported = false;
    store.defaults = { defaults, loaded: true, failed: false, unsupported: false };
    notifyDefaults(store);
  };

  const setThreadState = (
    environmentId: EnvironmentId,
    threadId: ThreadId,
    state: ThreadPlanOrchestratorState | null,
  ) => {
    const store = storeFor(environmentId);
    store.unsupported = false;
    store.threads.set(threadId, { state, loaded: true, failed: false, unsupported: false });
    notifyThread(store, threadId);
  };

  const forgetEnvironment = (environmentId: EnvironmentId) => {
    const store = stores.get(environmentId);
    if (!store) return;
    stores.delete(environmentId);
    store.stopChanges?.();
    store.stopChanges = undefined;
    notifyAll(store);
    store.listeners.clear();
    store.threadListeners.clear();
  };

  return {
    readDefaults: (environmentId: EnvironmentId): PlanOrchestratorDefaultsSnapshot =>
      stores.get(environmentId)?.defaults ?? EMPTY_ORCHESTRATOR_DEFAULTS_SNAPSHOT,
    readThread: (
      environmentId: EnvironmentId,
      threadId: ThreadId,
    ): ThreadPlanOrchestratorSnapshot =>
      stores.get(environmentId)?.threads.get(threadId) ?? EMPTY_THREAD_ORCHESTRATOR_SNAPSHOT,
    subscribeDefaults: (environmentId: EnvironmentId, listener: () => void) => {
      const store = storeFor(environmentId);
      store.listeners.add(listener);
      const opened = ensureSubscribed(environmentId, store);
      if ((opened || !store.defaults.loaded) && !store.defaultsFetching) {
        void refreshDefaults(environmentId, store);
      }
      return () => {
        store.listeners.delete(listener);
        releaseIfIdle(store);
      };
    },
    subscribeThread: (environmentId: EnvironmentId, threadId: ThreadId, listener: () => void) => {
      const store = storeFor(environmentId);
      let set = store.threadListeners.get(threadId);
      if (!set) {
        set = new Set();
        store.threadListeners.set(threadId, set);
      }
      set.add(listener);
      const opened = ensureSubscribed(environmentId, store);
      if (
        (opened || !store.threads.get(threadId)?.loaded) &&
        !store.threadsFetching.has(threadId)
      ) {
        void refreshThread(environmentId, store, threadId);
      }
      return () => {
        const current = store.threadListeners.get(threadId);
        if (current) {
          current.delete(listener);
          if (current.size === 0) store.threadListeners.delete(threadId);
        }
        releaseIfIdle(store);
      };
    },
    refreshDefaults: (environmentId: EnvironmentId) =>
      refreshDefaults(environmentId, storeFor(environmentId)),
    refreshThread: (environmentId: EnvironmentId, threadId: ThreadId) =>
      refreshThread(environmentId, storeFor(environmentId), threadId),
    setDefaults,
    setThreadState,
    forgetEnvironment,
  };
}
