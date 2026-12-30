import {
  type MessageId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import { TaskError } from "@t3tools/tasks-contracts/v1";
import { latestExecutedRun, runRanAfter } from "@t3tools/shared/orchestrationV2ThreadError";
import * as Effect from "effect/Effect";

import {
  isActiveRun,
  type ThreadManagementService,
} from "../../../../apps/server/src/extensionApi.ts";

type Threads = Pick<
  ThreadManagementService["Service"],
  "getThreadRecords" | "getThreadShell" | "getMessagesById"
>;

export const isPeerRequest = (id: MessageId) => id.startsWith("bot-peer:");
export const isMemberThread = (id: ThreadId) => id.startsWith("bot-member:");
export const isGroupThread = (id: ThreadId) => id.startsWith("bot-group:") || isMemberThread(id);
export const isPresidentBrief = (id: MessageId) => id.startsWith("bot-president:");
export const isWelcome = (id: MessageId) => id.startsWith("bot-welcome:");
const isBotDispatch = (id: MessageId) => /^bot-(peer|president|welcome):/.test(id);

export const PEER_TURN_REFUSAL =
  "Reply in your final answer. When answering another bot you can only read, except for a follow-up question explicitly allowed by the shared group. Do not assign tasks, save memories or change tasks, agents, bots, schedules or settings.";

const unknownOrigin = () =>
  new TaskError({ message: "Puku couldn't tell what started this turn." });

export const continuedRunId = (run: OrchestrationV2Run) =>
  run.restartContinuationOfRunId ??
  run.usageLimitContinuationOfRunId ??
  run.manualContinuationOfRunId;

/** Follow explicit links only. A different run on the same thread can be a
 * private conversation, even when a queued message was steered into it. */
export function continuationChain(
  run: OrchestrationV2Run,
  runs: ReadonlyArray<OrchestrationV2Run>,
) {
  const chain: OrchestrationV2Run[] = [];
  const seen = new Set<RunId>();
  const byId = new Map(runs.filter((r) => r.threadId === run.threadId).map((r) => [r.id, r]));
  for (let current: OrchestrationV2Run | undefined = run; current && !seen.has(current.id);) {
    seen.add(current.id);
    chain.push(current);
    const id = continuedRunId(current);
    current = id === undefined ? undefined : byId.get(id);
  }
  return chain;
}

const MESSAGES_READ = 50;

/**
 * The message that started the turn `run` belongs to. A continuation has a message of its own, so
 * its links lead back. A turn woken by background work has no link, only a notification: it stays
 * under the peer request or brief it follows and otherwise counts as a turn of its own.
 */
export const turnOrigin = Effect.fn("BotTurnOrigin.turnOrigin")(function* (
  threads: Threads,
  run: OrchestrationV2Run,
) {
  const { threadId } = run;
  const visited = new Set<RunId>();
  const messages = new Map<MessageId, OrchestrationV2ConversationMessage>();
  let earlier: ReadonlyArray<OrchestrationV2Run> | undefined;
  let ownTurn: MessageId | undefined;
  let ownWork = false;
  let current = run;
  while (true) {
    if (visited.has(current.id)) return yield* unknownOrigin();
    visited.add(current.id);
    const id = current.userMessageId;
    if (isBotDispatch(id)) {
      // Only a continuation is still the welcome turn; work it woke later is not.
      if (ownTurn === undefined) return id;
      return isPresidentBrief(id) || (isPeerRequest(id) && !ownWork) ? id : ownTurn;
    }
    const linked = continuedRunId(current);
    if (linked !== undefined) {
      const source: OrchestrationV2Run | undefined =
        earlier?.find((candidate) => candidate.id === linked) ??
        (yield* threads.getThreadRecords(threadId, ["runs"], { runIds: [linked] })).runs.find(
          (candidate) => candidate.id === linked,
        );
      if (source === undefined) return yield* unknownOrigin();
      current = source;
      continue;
    }
    if (!messages.has(id)) {
      const upTo = earlier === undefined ? -1 : earlier.indexOf(current);
      const ids =
        earlier === undefined || upTo < 0
          ? [id]
          : earlier
              .slice(Math.max(0, upTo - MESSAGES_READ + 1), upTo + 1)
              .map((candidate) => candidate.userMessageId);
      for (const [key, message] of yield* threads.getMessagesById(threadId, ids))
        messages.set(key, message);
    }
    const message = messages.get(id);
    if (message === undefined) return yield* unknownOrigin();
    if (message.notification === undefined && message.delegatedCompletion === undefined)
      return ownTurn ?? id;
    ownTurn ??= id;
    // A turn that answers a bot cannot start a task or watch a pull request, so these are the
    // user's, whichever turn came before them.
    const source = message.notification?.source;
    ownWork ||=
      source?.kind === "task_agent_run" ||
      (source?.kind === "monitor" && source.pullRequest !== undefined);
    // Wakes are rare next to turns people start, so the thread's runs are read only for one.
    earlier ??= (yield* threads.getThreadRecords(threadId, ["runs"])).runs
      .filter(
        (candidate) =>
          candidate.status !== "queued" &&
          !(candidate.status === "cancelled" && candidate.startedAt === null),
      )
      .toSorted((a, b) => (runRanAfter(a, b) ? 1 : -1));
    const cause = message.delegatedCompletion?.parentRunId ?? message.notification?.sourceRunId;
    const before = earlier.findIndex((candidate) => candidate.id === current.id);
    const previous =
      earlier.find((candidate) => candidate.id === cause) ??
      (before < 0 ? earlier.at(-1) : earlier[before - 1]);
    if (previous === undefined) return ownTurn;
    current = previous;
  }
});

/** A continuation can have a new message id even though it still handles a private event. */
export const isInboundTurn = Effect.fn("BotTurnOrigin.isInboundTurn")(function* (
  threads: Threads | undefined,
  input: {
    readonly threadId: ThreadId;
    readonly messageId: MessageId;
    readonly run?: OrchestrationV2Run;
  },
) {
  if (input.threadId.startsWith("bot-ext:") || input.messageId.startsWith("bot-inbound:"))
    return true;
  const { run } = input;
  if (!run) return false;
  if (run.threadId !== input.threadId || run.userMessageId.startsWith("bot-inbound:")) return true;
  if (continuedRunId(run) === undefined) return false;
  if (!threads) return true;
  return (yield* turnOrigin(threads, run)).startsWith("bot-inbound:");
});

/** The running turn of a thread with its origin, or null while none runs. */
export const activeTurn = Effect.fn("BotTurnOrigin.activeTurn")(function* (
  threads: Threads,
  threadId: ThreadId,
) {
  const { runs } = yield* threads.getThreadRecords(threadId, ["runs"], {
    runStatuses: ["running", "waiting"],
  });
  const run = runs.find((r) => r.status === "running" || r.status === "waiting");
  return run === undefined ? null : { run, origin: yield* turnOrigin(threads, run) };
});

/**
 * Why the agent in this thread may only read now, or null. Provider subagents call with their
 * chat's credentials and can outlive the turn that started them, so with no turn running the last
 * one decides, and one a peer request left behind keeps the chat restricted until it ends.
 */
export const botTurnRefusal = Effect.fn("BotTurnOrigin.botTurnRefusal")(function* (
  threads: Threads,
  threadId: ThreadId,
  tool: string,
) {
  const { runs } = yield* threads.getThreadRecords(threadId, ["runs"], {
    runStatuses: ["preparing", "starting", "running", "waiting"],
    includeLatestExecutedRun: true,
  });
  const current = runs.filter(isActiveRun);
  const latest = latestExecutedRun(runs);
  for (const run of current.length > 0 || latest === null ? current : [latest]) {
    const origin = yield* turnOrigin(threads, run);
    if (isWelcome(origin) && tool !== "bot_introduce")
      return "During setup, introduce yourself with bot_introduce. Do not start tasks or delegate your introduction.";
    if (
      isPeerRequest(origin) &&
      !(
        tool === "bot_message" &&
        current.length === 1 &&
        (run.status === "running" || run.status === "waiting")
      )
    )
      return PEER_TURN_REFUSAL;
  }
  const shell = yield* threads.getThreadShell(threadId);
  const background = new Set(
    (shell?.pendingBackgroundTasks ?? []).flatMap((task) =>
      task.kind === "subagent" && task.runId !== undefined ? [task.runId] : [],
    ),
  );
  if (background.size === 0) return null;
  const { runs: owners } = yield* threads.getThreadRecords(threadId, ["runs"], {
    runIds: [...background],
  });
  for (const run of owners)
    if (background.has(run.id) && isPeerRequest(yield* turnOrigin(threads, run)))
      return "A background agent from another bot's request is still running in this chat, so only reading is possible until it ends or the user stops it.";
  return null;
});
