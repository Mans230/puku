import type { EnvironmentId } from "@t3tools/contracts";
import { MAX_ACTIVE_SHARED_MEMORIES, type SharedMemoryVersion } from "@t3tools/tasks-contracts/v1";
import type {
  SharedMemoryExtractNowInput,
  SharedMemoryExtractNowResult,
  SharedMemoryForgetInput,
  SharedMemoryForgetResult,
  SharedMemoryHistoryInput,
  SharedMemoryHistoryResult,
  SharedMemoryListInput,
  SharedMemoryListResult,
  SharedMemoryProfileItem,
  SharedMemorySaveInput,
  SharedMemorySetLockedInput,
  SharedMemoryStatus,
  SharedMemoryUpdateSettingsInput,
} from "@t3tools/tasks-contracts/v1";

import type { TasksWebAvailability, TasksWebRpcClient } from "../rpc/index.ts";
import { isUnknownMethodError } from "../rpc/unknownMethod.ts";

export interface SharedMemorySnapshot {
  readonly status: SharedMemoryStatus | null;
  readonly items: ReadonlyArray<SharedMemoryProfileItem>;
  /** Facts that ended without a replacement. Bots can still look them up until forgotten. */
  readonly retired: ReadonlyArray<SharedMemoryProfileItem>;
  readonly loaded: boolean;
  readonly failed: boolean;
  readonly unsupported: boolean;
}

export const EMPTY_SHARED_MEMORY_SNAPSHOT: SharedMemorySnapshot = {
  status: null,
  items: [],
  retired: [],
  loaded: false,
  failed: false,
  unsupported: false,
};

export type SharedMemoryView = "loading" | "failed" | "update-required" | "ready";

/** What a settings page can show. Only "ready" has settings that came from the computer. */
export function sharedMemoryView(
  snapshot: SharedMemorySnapshot,
  availability: TasksWebAvailability,
): SharedMemoryView {
  if (snapshot.unsupported || availability === "unavailable") return "update-required";
  if (snapshot.status !== null) return "ready";
  return snapshot.failed ? "failed" : "loading";
}

/** Computers and later versions of a fact must not show each other's history. */
export const sharedMemoryHistoryKey = (
  environmentId: EnvironmentId,
  version: Pick<SharedMemoryVersion, "id" | "versionNumber">,
) => JSON.stringify([environmentId, version.id, version.versionNumber]);

interface EnvironmentStore {
  snapshot: SharedMemorySnapshot;
  fetching: boolean;
  fetchAgain: boolean;
  readonly listeners: Set<() => void>;
  stopChanges: (() => void) | undefined;
  unsupported: boolean;
}

export interface SharedMemoryStoreOptions {
  readonly client: (environmentId: EnvironmentId) => Pick<TasksWebRpcClient, "sharedMemory">;
}

export function createSharedMemoryStore(options: SharedMemoryStoreOptions) {
  const stores = new Map<EnvironmentId, EnvironmentStore>();

  const storeFor = (environmentId: EnvironmentId): EnvironmentStore => {
    let store = stores.get(environmentId);
    if (!store) {
      store = {
        snapshot: EMPTY_SHARED_MEMORY_SNAPSHOT,
        fetching: false,
        fetchAgain: false,
        listeners: new Set(),
        stopChanges: undefined,
        unsupported: false,
      };
      stores.set(environmentId, store);
    }
    return store;
  };

  const notify = (store: EnvironmentStore) => {
    for (const listener of store.listeners) listener();
  };

  const markUnsupported = (store: EnvironmentStore) => {
    if (store.unsupported) return;
    store.unsupported = true;
    store.snapshot = { ...EMPTY_SHARED_MEMORY_SNAPSHOT, loaded: true, unsupported: true };
    store.stopChanges?.();
    store.stopChanges = undefined;
    notify(store);
  };

  const refresh = async (environmentId: EnvironmentId, store: EnvironmentStore) => {
    if (stores.get(environmentId) !== store || store.unsupported) return;
    if (store.fetching) {
      store.fetchAgain = true;
      return;
    }
    store.fetching = true;
    try {
      const api = options.client(environmentId).sharedMemory;
      const [status, current, retired] = await Promise.all([
        api.status({}),
        api.list({ allProjects: true, limit: MAX_ACTIVE_SHARED_MEMORIES }),
        api.list({ allProjects: true, retired: true }),
      ]);
      if (stores.get(environmentId) !== store || store.unsupported) return;
      store.snapshot = {
        status,
        items: current.items,
        // An older server ignores `retired` and answers with the current facts.
        retired: retired.items.filter((item) => !item.current.isCurrent),
        loaded: true,
        failed: false,
        unsupported: false,
      };
      notify(store);
    } catch (error) {
      if (stores.get(environmentId) !== store) return;
      if (isUnknownMethodError(error)) {
        markUnsupported(store);
        return;
      }
      store.snapshot = { ...store.snapshot, failed: true };
      notify(store);
    } finally {
      store.fetching = false;
      if (store.fetchAgain && stores.get(environmentId) === store && !store.unsupported) {
        store.fetchAgain = false;
        void refresh(environmentId, store);
      }
    }
  };

  /** Whether this opened the stream, so changes from before it may have been missed. */
  const ensureSubscribed = (environmentId: EnvironmentId, store: EnvironmentStore) => {
    if (store.stopChanges !== undefined || store.unsupported) return false;
    store.stopChanges = options.client(environmentId).sharedMemory.subscribe(
      () => {
        if (stores.get(environmentId) !== store || store.unsupported) return;
        void refresh(environmentId, store);
      },
      (error) => {
        if (isUnknownMethodError(error)) markUnsupported(store);
      },
    );
    return true;
  };

  const releaseIfIdle = (store: EnvironmentStore) => {
    if (store.listeners.size === 0) {
      store.stopChanges?.();
      store.stopChanges = undefined;
    }
  };

  const wrapUnknown = <T>(environmentId: EnvironmentId, promise: Promise<T>): Promise<T> =>
    promise.catch((error) => {
      if (isUnknownMethodError(error)) markUnsupported(storeFor(environmentId));
      throw error;
    });

  return {
    getSnapshot(environmentId: EnvironmentId): SharedMemorySnapshot {
      return stores.get(environmentId)?.snapshot ?? EMPTY_SHARED_MEMORY_SNAPSHOT;
    },

    subscribe(environmentId: EnvironmentId, listener: () => void): () => void {
      const store = storeFor(environmentId);
      if (store.listeners.size === 0) store.unsupported = false;
      store.listeners.add(listener);
      const opened = ensureSubscribed(environmentId, store);
      if ((opened || !store.snapshot.loaded) && !store.fetching) {
        void refresh(environmentId, store);
      }
      return () => {
        store.listeners.delete(listener);
        releaseIfIdle(store);
      };
    },

    refresh(environmentId: EnvironmentId): Promise<void> {
      const store = storeFor(environmentId);
      store.unsupported = false;
      if (store.listeners.size > 0) ensureSubscribed(environmentId, store);
      return refresh(environmentId, store);
    },

    async updateSettings(
      environmentId: EnvironmentId,
      input: SharedMemoryUpdateSettingsInput,
    ): Promise<SharedMemoryStatus> {
      const status = await wrapUnknown(
        environmentId,
        options.client(environmentId).sharedMemory.updateSettings(input),
      );
      const store = storeFor(environmentId);
      store.unsupported = false;
      store.snapshot = { ...store.snapshot, status, failed: false, unsupported: false };
      notify(store);
      return status;
    },

    list(
      environmentId: EnvironmentId,
      input: SharedMemoryListInput = {},
    ): Promise<SharedMemoryListResult> {
      return wrapUnknown(environmentId, options.client(environmentId).sharedMemory.list(input));
    },

    history(
      environmentId: EnvironmentId,
      input: SharedMemoryHistoryInput,
    ): Promise<SharedMemoryHistoryResult> {
      return wrapUnknown(environmentId, options.client(environmentId).sharedMemory.history(input));
    },

    async save(
      environmentId: EnvironmentId,
      input: SharedMemorySaveInput,
    ): Promise<SharedMemoryProfileItem> {
      const saved = await wrapUnknown(
        environmentId,
        options.client(environmentId).sharedMemory.save(input),
      );
      void refresh(environmentId, storeFor(environmentId));
      return saved;
    },

    async setLocked(
      environmentId: EnvironmentId,
      input: SharedMemorySetLockedInput,
    ): Promise<SharedMemoryProfileItem | null> {
      const updated = await wrapUnknown(
        environmentId,
        options.client(environmentId).sharedMemory.setLocked(input),
      );
      void refresh(environmentId, storeFor(environmentId));
      return updated;
    },

    async forget(
      environmentId: EnvironmentId,
      input: SharedMemoryForgetInput,
    ): Promise<SharedMemoryForgetResult> {
      const result = await wrapUnknown(
        environmentId,
        options.client(environmentId).sharedMemory.forget(input),
      );
      void refresh(environmentId, storeFor(environmentId));
      return result;
    },

    async extractNow(
      environmentId: EnvironmentId,
      input: SharedMemoryExtractNowInput = {},
    ): Promise<SharedMemoryExtractNowResult> {
      const result = await wrapUnknown(
        environmentId,
        options.client(environmentId).sharedMemory.extractNow(input),
      );
      void refresh(environmentId, storeFor(environmentId));
      return result;
    },

    forgetEnvironment(environmentId: EnvironmentId): void {
      const store = stores.get(environmentId);
      if (!store) return;
      store.stopChanges?.();
      store.stopChanges = undefined;
      store.listeners.clear();
      stores.delete(environmentId);
    },
  };
}

export type SharedMemoryStore = ReturnType<typeof createSharedMemoryStore>;
