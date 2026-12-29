import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { isPlanOrchestratorThread } from "@t3tools/tasks-contracts/v1";

import { useThreadBot } from "../bots/botsData";

/** Whether a chat can use the orchestrator. A bot's own chat cannot, on a phone or a tablet. */
export function useCanOrchestrate(
  thread: Pick<EnvironmentThreadShell, "environmentId" | "id" | "lineage" | "workflowRun"> | null,
): boolean {
  const bot = useThreadBot(thread?.environmentId ?? null, thread?.id ?? null);
  return thread !== null && bot === null && isPlanOrchestratorThread(thread);
}
