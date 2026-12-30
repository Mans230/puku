import type { MessageId, OrchestrationV2Run, RunId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

const isIsolatedBotMessage = (id: MessageId) => /^bot-(peer|welcome|inbound):/.test(id);

export const isBotThreadId = (id: ThreadId) => /^bot-(chat|group|member|ext):/.test(id);
const scheduled = (id: MessageId) => id.startsWith("scheduled-task-message:");

type BotThreadCheck = (id: ThreadId) => Effect.Effect<boolean>;
const checks = new Set<BotThreadCheck>();

// Adopted chats retain their original thread IDs.
export const registerBotThreadCheck = (check: BotThreadCheck) =>
  Effect.acquireRelease(
    Effect.sync(() => checks.add(check)),
    () =>
      Effect.sync(() => {
        checks.delete(check);
      }),
  );

export const needsSeparateBotTurn = Effect.fn("BotOwnTurn.needsSeparateBotTurn")(function* (
  runs: ReadonlyArray<OrchestrationV2Run>,
  target: OrchestrationV2Run,
  incoming: boolean,
) {
  if (!incoming && !isBotOwnTurn(runs, target.id, true)) return false;
  if (isBotThreadId(target.threadId)) return true;
  for (const check of checks) if (yield* check(target.threadId)) return true;
  return false;
});

/**
 * External conversations, inbound deliveries, peer requests and welcomes have their own
 * audience and permissions. Continuations keep the original turn's isolation.
 */
export function isBotOwnTurn(
  runs: ReadonlyArray<OrchestrationV2Run>,
  runId: RunId | undefined,
  includeAdopted = false,
): boolean {
  const visited = new Set<RunId>();
  let current = runId;
  while (current !== undefined && !visited.has(current)) {
    visited.add(current);
    const run = runs.find((candidate) => candidate.id === current);
    if (run === undefined) return false;
    if (scheduled(run.userMessageId) && (includeAdopted || isBotThreadId(run.threadId)))
      return true;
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
  (scheduled(messageId) &&
    runs.some((run) => run.id === targetRunId && isBotThreadId(run.threadId))) ||
  isIsolatedBotMessage(messageId) ||
  messageId.startsWith("bot-president:") ||
  isBotOwnTurn(runs, targetRunId)
    ? Effect.fail("A message from or for a bot needs its own turn, so it stays queued.")
    : Effect.void;
