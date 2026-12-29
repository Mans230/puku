import type { ModelSelection, ThreadId } from "@t3tools/contracts";
import type { ThreadPlanOrchestratorSetInput } from "@t3tools/tasks-contracts/v1";

import type {
  PlanOrchestratorDefaultsSnapshot,
  ThreadPlanOrchestratorSnapshot,
} from "./orchestratorStore.ts";

export type OrchestratorChange = Omit<ThreadPlanOrchestratorSetInput, "threadId">;

/**
 * Whether a chat's settings are the computer's own. Until they are, what a page shows is a guess
 * that must not be edited or saved.
 */
export function orchestratorSettingsView(
  thread: ThreadPlanOrchestratorSnapshot,
  defaults: PlanOrchestratorDefaultsSnapshot,
): "loading" | "failed" | "ready" {
  // A chat without settings of its own shows the computer's defaults.
  const needed = thread.state === null ? [thread, defaults] : [thread];
  if (needed.some((snapshot) => snapshot.failed)) return "failed";
  return needed.every((snapshot) => snapshot.loaded) ? "ready" : "loading";
}

/**
 * Sends only what the person changed, so a page behind the computer cannot undo another setting.
 * A model the computer has none of yet is the exception: it gets the one the page shows.
 */
export function orchestratorSetInput(
  threadId: ThreadId,
  change: OrchestratorChange,
  saved: {
    readonly thread: ThreadPlanOrchestratorSnapshot;
    readonly defaults: PlanOrchestratorDefaultsSnapshot;
  },
  suggested: ModelSelection | null,
): ThreadPlanOrchestratorSetInput {
  const missing = (role: "plannerModel" | "executorModel") =>
    suggested !== null && saved.thread.state === null && !saved.defaults.defaults?.[role];
  return {
    threadId,
    ...(missing("plannerModel") && suggested ? { plannerModel: suggested } : {}),
    ...(missing("executorModel") && suggested ? { executorModel: suggested } : {}),
    ...change,
  };
}
