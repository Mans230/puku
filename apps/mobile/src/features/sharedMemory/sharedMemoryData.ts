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

import * as Dialog from "../../components/ui/Dialog";
import {
  onTasksAccessRevoked,
  readTasksAccess,
  readTasksClient,
  subscribeTasksAccess,
} from "../tasks/tasksRpc";

const access = { readAccess: readTasksAccess, subscribe: subscribeTasksAccess };
const store = createSharedMemoryStore({
  client: (environmentId) => readTasksClient(environmentId),
});
onTasksAccessRevoked((environmentId) => store.forgetEnvironment(environmentId));

export function useSharedMemory(environmentId: EnvironmentId | null): SharedMemorySnapshot {
  const { subscribe, getSnapshot } = useMemo(
    () => gateOnAccess(access, environmentId, store, EMPTY_SHARED_MEMORY_SNAPSHOT),
    [environmentId],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

function errorMessage(error: unknown, fallback: string): string {
  const plain = describeError(error);
  return plain.reason ?? plain.detail ?? fallback;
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
    Dialog.alert(errorTitle, errorMessage(error, errorTitle));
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
    Dialog.alert(errorTitle, errorMessage(error, errorTitle));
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
    Dialog.alert(errorTitle, errorMessage(error, errorTitle));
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
    Dialog.alert(errorTitle, errorMessage(error, errorTitle));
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
    Dialog.alert(errorTitle, errorMessage(error, errorTitle));
    return null;
  }
}

export async function extractSharedMemoryNow(environmentId: EnvironmentId, errorTitle: string) {
  try {
    return await store.extractNow(environmentId, {});
  } catch (error) {
    Dialog.alert(errorTitle, errorMessage(error, errorTitle));
    return null;
  }
}
