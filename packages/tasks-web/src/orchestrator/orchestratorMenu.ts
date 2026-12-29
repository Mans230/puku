import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { isPlanOrchestratorThread } from "@t3tools/tasks-contracts/v1";
import {
  orchestratorSetInput,
  orchestratorSettingsView,
} from "@t3tools/tasks-client/orchestrator/orchestratorSettings";
import { msg } from "gt-react";
import { readThreadShell } from "../../../../apps/web/src/state/entities.ts";
import type {
  ExperimentalWebThreadAccessoryProps,
  ExperimentalWebThreadAction,
} from "../../../../apps/web/src/product/WebFeature.ts";
import { isBotChat } from "../bots/botMenu.ts";
import { readTasksWebAccess } from "../environmentApi.ts";
import {
  readPlanOrchestratorDefaults,
  readThreadPlanOrchestrator,
  refreshPlanOrchestrator,
  setThreadPlanOrchestrator,
} from "./orchestratorData.ts";

export function orchestratorThreadActions({
  environmentId,
  threadId,
}: ExperimentalWebThreadAccessoryProps): ReadonlyArray<ExperimentalWebThreadAction> {
  if (!readTasksWebAccess(environmentId).canMutateAgents) return [];
  const thread = readThreadShell(scopeThreadRef(environmentId, threadId));
  if (!thread || isBotChat({ environmentId, threadId }) || !isPlanOrchestratorThread(thread)) {
    return [];
  }
  const threadSnap = readThreadPlanOrchestrator(environmentId, threadId);
  const defaultsSnap = readPlanOrchestratorDefaults(environmentId);
  if (threadSnap.unsupported || defaultsSnap.unsupported) return [];
  // Nothing keeps a chat's state current while it is not open, so every menu asks again.
  void refreshPlanOrchestrator(environmentId, threadId);
  if (orchestratorSettingsView(threadSnap, defaultsSnap) !== "ready") return [];
  const state = threadSnap.state;
  const defaults = defaultsSnap.defaults;
  const enabled = state?.enabled ?? false;
  const plannerModel = state?.plannerModel ?? defaults?.plannerModel ?? null;
  const executorModel = state?.executorModel ?? defaults?.executorModel ?? null;
  if (!enabled && (plannerModel === null || executorModel === null)) return [];
  return [
    {
      id: enabled ? "disable-orchestrator" : "enable-orchestrator",
      label: enabled ? msg("Disable orchestrator") : msg("Enable orchestrator"),
      run: () => {
        void setThreadPlanOrchestrator(
          environmentId,
          orchestratorSetInput(
            threadId,
            { enabled: !enabled },
            { thread: threadSnap, defaults: defaultsSnap },
            null,
          ),
          "Could not update orchestrator",
        );
      },
    },
  ];
}
