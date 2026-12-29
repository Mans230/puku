import type { MessageId, OrchestrationV2Run, RunId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

const isIsolatedBotMessage = (id: MessageId) => /^bot-(peer|welcome|inbound):/.test(id);

/**
 * External conversations, inbound deliveries, peer requests and welcomes have their own
 * audience and permissions. Continuations keep the original turn's isolation.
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
    if (/^bot-ext:/.test(run.threadId) || isIsolatedBotMessage(run.userMessageId)) return true;
    current =
      run.restartContinuationOfRunId ??
      run.usageLimitContinuationOfRunId ??
      run.manualContinuationOfRunId;
  }
  return false;
}

/**
 * Promoting a queued delivery into a user's active turn would give it that turn's permissions.
 * A group brief also has to start its own turn, but may take steers once running.
 */
export const ensureNotBotTurn = (
  messageId: MessageId,
  runs: ReadonlyArray<OrchestrationV2Run>,
  targetRunId: RunId,
) =>
  isIsolatedBotMessage(messageId) ||
  messageId.startsWith("bot-president:") ||
  isBotOwnTurn(runs, targetRunId)
    ? Effect.fail("A message from or for a bot needs its own turn, so it stays queued.")
    : Effect.void;
