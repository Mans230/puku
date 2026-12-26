import type { MessageId, OrchestrationV2Run, RunId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

/**
 * Whether a run answers another bot or writes a bot's first message. Those turns have rules and a
 * reader of their own, so nothing the user or their work sends may join one.
 */
export function isBotOwnTurn(
  runs: ReadonlyArray<OrchestrationV2Run>,
  runId: RunId | undefined,
): boolean {
  const visited = new Set<RunId>();
  let current = runId;
  while (current !== undefined && !visited.has(current)) {
    visited.add(current);
    const run = runs.find((candidate) => candidate.id === current);
    if (run === undefined) return false;
    if (/^bot-(peer|welcome):/.test(run.userMessageId)) return true;
    current =
      run.restartContinuationOfRunId ??
      run.usageLimitContinuationOfRunId ??
      run.manualContinuationOfRunId;
  }
  return false;
}

/**
 * A bot's welcome, a group brief and another bot's question carry rules and a reply that belong
 * to a turn of their own. Steered into a running turn they would lose both.
 */
export const ensureNotBotTurn = (
  messageId: MessageId,
  runs: ReadonlyArray<OrchestrationV2Run>,
  targetRunId: RunId,
) =>
  /^bot-(peer|president|welcome):/.test(messageId) || isBotOwnTurn(runs, targetRunId)
    ? Effect.fail("A message from or for a bot needs its own turn, so it stays queued.")
    : Effect.void;
