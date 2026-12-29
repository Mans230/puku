import { useMemo, useSyncExternalStore } from "react";
import type { EnvironmentId } from "@t3tools/contracts";
import { describeError } from "@t3tools/client-runtime/errors";
import { gateOnAccess } from "@t3tools/tasks-client/accessGate";
import {
  createSharedMemoryStore,
  EMPTY_SHARED_MEMORY_SNAPSHOT,
  type SharedMemorySnapshot,
} from "@t3tools/tasks-client/sharedMemory/sharedMemoryStore";
import type {
  SharedMemoryHistoryInput,
  SharedMemorySaveInput,
  SharedMemorySetLockedInput,
  SharedMemoryUpdateSettingsInput,
  SharedMemoryVersion,
} from "@t3tools/tasks-contracts/v1";

import { toastManager } from "../../../../apps/web/src/components/ui/toast.tsx";
import {
  onTasksWebAccessRevoked,
  readTasksWebAccess,
  readTasksWebClient,
  subscribeTasksWebAccess,
} from "../environmentApi.ts";

const access = { readAccess: readTasksWebAccess, subscribe: subscribeTasksWebAccess };
const store = createSharedMemoryStore({
  client: (environmentId) => readTasksWebClient(environmentId),
});
onTasksWebAccessRevoked((environmentId) => store.forgetEnvironment(environmentId));

export const forgetEnvironmentSharedMemory = (environmentId: EnvironmentId) => {
  store.forgetEnvironment(environmentId);
};

export function useSharedMemory(environmentId: EnvironmentId | null): SharedMemorySnapshot {
  const { subscribe, getSnapshot } = useMemo(
    () => gateOnAccess(access, environmentId, store, EMPTY_SHARED_MEMORY_SNAPSHOT),
    [environmentId],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

function showError(title: string, error: unknown) {
  const plain = describeError(error);
  toastManager.add({
    type: "error",
    title,
    description: plain.reason ?? plain.detail ?? title,
  });
}

export const refreshSharedMemory = (environmentId: EnvironmentId) => store.refresh(environmentId);

export async function updateSharedMemorySettings(
  environmentId: EnvironmentId,
  input: SharedMemoryUpdateSettingsInput,
  errorTitle: string,
) {
  try {
    return await store.updateSettings(environmentId, input);
  } catch (error) {
    showError(errorTitle, error);
    return null;
  }
}

export async function saveSharedMemory(
  environmentId: EnvironmentId,
  input: SharedMemorySaveInput,
  errorTitle: string,
) {
  try {
    return await store.save(environmentId, input);
  } catch (error) {
    showError(errorTitle, error);
    return null;
  }
}

export async function setSharedMemoryLocked(
  environmentId: EnvironmentId,
  input: SharedMemorySetLockedInput,
  errorTitle: string,
) {
  try {
    return await store.setLocked(environmentId, input);
  } catch (error) {
    showError(errorTitle, error);
    return null;
  }
}

export async function forgetSharedMemory(
  environmentId: EnvironmentId,
  id: string,
  errorTitle: string,
) {
  try {
    return await store.forget(environmentId, { id });
  } catch (error) {
    showError(errorTitle, error);
    return null;
  }
}

export async function loadSharedMemoryHistory(
  environmentId: EnvironmentId,
  input: SharedMemoryHistoryInput,
  errorTitle: string,
): Promise<ReadonlyArray<SharedMemoryVersion> | null> {
  try {
    const result = await store.history(environmentId, input);
    return result.versions;
  } catch (error) {
    showError(errorTitle, error);
    return null;
  }
}

export async function extractSharedMemoryNow(environmentId: EnvironmentId, errorTitle: string) {
  try {
    return await store.extractNow(environmentId, {});
  } catch (error) {
    showError(errorTitle, error);
    return null;
  }
}
