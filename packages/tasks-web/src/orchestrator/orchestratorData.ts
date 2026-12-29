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

import { toastManager } from "../../../../apps/web/src/components/ui/toast.tsx";
import {
  onTasksWebAccessRevoked,
  readTasksWebAccess,
  readTasksWebClient,
  subscribeTasksWebAccess,
} from "../environmentApi.ts";

const access = { readAccess: readTasksWebAccess, subscribe: subscribeTasksWebAccess };
const store = createPlanOrchestratorStore({
  client: (environmentId) => readTasksWebClient(environmentId),
});
onTasksWebAccessRevoked(store.forgetEnvironment);

export const forgetEnvironmentOrchestrator = (environmentId: EnvironmentId) => {
  store.forgetEnvironment(environmentId);
};

export const refreshPlanOrchestrator = async (environmentId: EnvironmentId, threadId: ThreadId) => {
  await Promise.all([
    store.refreshThread(environmentId, threadId),
    store.refreshDefaults(environmentId),
  ]);
};

export const readPlanOrchestratorDefaults = (
  environmentId: EnvironmentId,
): PlanOrchestratorDefaultsSnapshot => store.readDefaults(environmentId);

export const readThreadPlanOrchestrator = (
  environmentId: EnvironmentId,
  threadId: ThreadId,
): ThreadPlanOrchestratorSnapshot => store.readThread(environmentId, threadId);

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

function showError(title: string, error: unknown) {
  const plain = describeError(error);
  toastManager.add({
    type: "error",
    title,
    description: plain.reason ?? plain.detail ?? title,
  });
}

export async function updatePlanOrchestratorDefaults(
  environmentId: EnvironmentId,
  input: PlanOrchestratorDefaultsUpdateInput,
  errorTitle: string,
) {
  try {
    const updated = await readTasksWebClient(environmentId).orchestrator.updateDefaults(input);
    store.setDefaults(environmentId, updated);
    return updated;
  } catch (error) {
    showError(errorTitle, error);
    return null;
  }
}

export async function setThreadPlanOrchestrator(
  environmentId: EnvironmentId,
  input: ThreadPlanOrchestratorSetInput,
  errorTitle: string,
) {
  try {
    const updated = await readTasksWebClient(environmentId).orchestrator.setThread(input);
    store.setThreadState(environmentId, input.threadId, updated);
    return updated;
  } catch (error) {
    showError(errorTitle, error);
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
    const updated = await readTasksWebClient(environmentId).orchestrator.approvePlan(input);
    store.setThreadState(environmentId, threadId, updated);
    return updated;
  } catch (error) {
    showError(errorTitle, error);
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
    const updated = await readTasksWebClient(environmentId).orchestrator.dismissPlan(input);
    store.setThreadState(environmentId, threadId, updated);
    return updated;
  } catch (error) {
    showError(errorTitle, error);
    return null;
  }
}

export async function resetThreadPlanOrchestrator(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  errorTitle: string,
) {
  try {
    const updated = await readTasksWebClient(environmentId).orchestrator.resetThread({ threadId });
    store.setThreadState(environmentId, threadId, updated);
    return updated;
  } catch (error) {
    showError(errorTitle, error);
    return null;
  }
}
