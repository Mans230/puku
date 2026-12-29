import { useMemo, useSyncExternalStore } from "react";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describeError } from "@t3tools/client-runtime/errors";
import { gateOnAccess } from "@t3tools/tasks-client/accessGate";
import {
  createPlanOrchestratorStore,
  EMPTY_ORCHESTRATOR_DEFAULTS_SNAPSHOT,
  EMPTY_THREAD_ORCHESTRATOR_SNAPSHOT,
  type PlanOrchestratorDefaultsSnapshot,
  type ThreadPlanOrchestratorSnapshot,
} from "@t3tools/tasks-client/orchestrator/orchestratorStore";
import type {
  PlanOrchestratorDefaultsUpdateInput,
  ThreadPlanApprovalInput,
  ThreadPlanOrchestratorSetInput,
} from "@t3tools/tasks-contracts/v1";

import * as Dialog from "../../components/ui/Dialog";
import {
  onTasksAccessRevoked,
  readTasksAccess,
  readTasksClient,
  subscribeTasksAccess,
} from "../tasks/tasksRpc";

const access = { readAccess: readTasksAccess, subscribe: subscribeTasksAccess };
const store = createPlanOrchestratorStore({
  client: (environmentId) => readTasksClient(environmentId),
});
onTasksAccessRevoked(store.forgetEnvironment);

export function usePlanOrchestratorDefaults(
  environmentId: EnvironmentId | null,
): PlanOrchestratorDefaultsSnapshot {
  const { subscribe, getSnapshot } = useMemo(
    () =>
      gateOnAccess(
        access,
        environmentId,
        { subscribe: store.subscribeDefaults, getSnapshot: store.readDefaults },
        EMPTY_ORCHESTRATOR_DEFAULTS_SNAPSHOT,
      ),
    [environmentId],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function useThreadPlanOrchestrator(
  environmentId: EnvironmentId | null,
  threadId: ThreadId | null,
): ThreadPlanOrchestratorSnapshot {
  const { subscribe, getSnapshot } = useMemo(
    () =>
      gateOnAccess(
        access,
        threadId === null ? null : environmentId,
        {
          subscribe: (computer, listener) =>
            threadId === null ? () => {} : store.subscribeThread(computer, threadId, listener),
          getSnapshot: (computer) =>
            threadId === null
              ? EMPTY_THREAD_ORCHESTRATOR_SNAPSHOT
              : store.readThread(computer, threadId),
        },
        EMPTY_THREAD_ORCHESTRATOR_SNAPSHOT,
      ),
    [environmentId, threadId],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

function errorMessage(error: unknown, fallback: string): string {
  const plain = describeError(error);
  return plain.reason ?? plain.detail ?? fallback;
}

export const refreshPlanOrchestrator = async (environmentId: EnvironmentId, threadId: ThreadId) => {
  await Promise.all([
    store.refreshThread(environmentId, threadId),
    store.refreshDefaults(environmentId),
  ]);
};

export const refreshPlanOrchestratorDefaults = (environmentId: EnvironmentId) =>
  store.refreshDefaults(environmentId);

export async function updatePlanOrchestratorDefaults(
  environmentId: EnvironmentId,
  input: PlanOrchestratorDefaultsUpdateInput,
  errorTitle: string,
) {
  try {
    const updated = await readTasksClient(environmentId).orchestrator.updateDefaults(input);
    store.setDefaults(environmentId, updated);
    return updated;
  } catch (error) {
    Dialog.alert(errorTitle, errorMessage(error, errorTitle));
    return null;
  }
}

export async function setThreadPlanOrchestrator(
  environmentId: EnvironmentId,
  input: ThreadPlanOrchestratorSetInput,
  errorTitle: string,
) {
  try {
    const updated = await readTasksClient(environmentId).orchestrator.setThread(input);
    store.setThreadState(environmentId, input.threadId, updated);
    return updated;
  } catch (error) {
    Dialog.alert(errorTitle, errorMessage(error, errorTitle));
    return null;
  }
}

export async function approveThreadPlan(
  environmentId: EnvironmentId,
  input: ThreadPlanApprovalInput,
  errorTitle: string,
) {
  const { threadId } = input;
  try {
    const updated = await readTasksClient(environmentId).orchestrator.approvePlan(input);
    store.setThreadState(environmentId, threadId, updated);
    return updated;
  } catch (error) {
    Dialog.alert(errorTitle, errorMessage(error, errorTitle));
    return null;
  }
}

export async function dismissThreadPlan(
  environmentId: EnvironmentId,
  input: ThreadPlanApprovalInput,
  errorTitle: string,
) {
  const { threadId } = input;
  try {
    const updated = await readTasksClient(environmentId).orchestrator.dismissPlan(input);
    store.setThreadState(environmentId, threadId, updated);
    return updated;
  } catch (error) {
    Dialog.alert(errorTitle, errorMessage(error, errorTitle));
    return null;
  }
}

export async function resetThreadPlanOrchestrator(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  errorTitle: string,
) {
  try {
    const updated = await readTasksClient(environmentId).orchestrator.resetThread({ threadId });
    store.setThreadState(environmentId, threadId, updated);
    return updated;
  } catch (error) {
    Dialog.alert(errorTitle, errorMessage(error, errorTitle));
    return null;
  }
}
