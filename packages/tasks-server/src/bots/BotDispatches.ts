import {
  CommandId,
  MessageId,
  type OrchestrationV2Run,
  type RunId,
  type ThreadId,
  type RuntimeMode,
} from "@t3tools/contracts";
import {
  BotCoordinateInput,
  type BotGroupWriteInput,
  BotMessageInput,
  botMemoryData,
  type Bot,
  type TaskAgentId,
  TaskError,
} from "@t3tools/tasks-contracts/v1";
import * as DateTime from "effect/DateTime";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Semaphore from "effect/Semaphore";
import type * as SqlClient from "effect/sql/SqlClient";
import type { ThreadManagementService } from "../../../../apps/server/src/extensionApi.ts";
import { broaderRunMode } from "../agents/runModes.ts";
import { makeBotGroups } from "./BotGroups.ts";
import type { TaskRepository } from "../persistence/TaskRepository.ts";
import { archivedBotRefusal, type BotService } from "./BotService.ts";
import {
  activeTurn,
  continuedRunId,
  isPeerRequest,
  isPresidentBrief,
  PEER_TURN_REFUSAL,
} from "./BotTurnOrigin.ts";

const decodeMessage = Schema.decodeEffect(BotMessageInput);
const decodeBrief = Schema.decodeEffect(BotCoordinateInput);
const fail = (message: string, code?: string) =>
  new TaskError({ message, ...(code === undefined ? {} : { code }) });
const isTaskError = Schema.is(TaskError);
const asError = (cause: unknown) =>
  isTaskError(cause)
    ? cause
    : new TaskError({ message: "Couldn't deliver the bot message.", cause });

interface AgentCaller {
  readonly threadId: ThreadId;
  readonly runtimeModeCeiling?: RuntimeMode | undefined;
}

interface Receipt {
  readonly fingerprint: string;
  readonly threadId: ThreadId;
  readonly sent: number;
}

export function makeBotDispatches<ConnectionError, ReplyError>(
  digest: (data: ReadonlyArray<string | null | undefined>) => string,
  sql: SqlClient.SqlClient,
  repository: TaskRepository["Service"],
  bots: BotService["Service"],
  threads: ThreadManagementService["Service"],
  lock: Semaphore.Semaphore,
  lostReason: (messageId: string) => Effect.Effect<string | null, ConnectionError>,
  replyText: (
    threadId: ThreadId,
    run: OrchestrationV2Run,
  ) => Effect.Effect<{ readonly reply: string | undefined }, ReplyError>,
  showSent: (sender: Bot, target: Bot, id: MessageId, text: string) => Effect.Effect<void>,
) {
  const groups = makeBotGroups(sql, repository);

  const active = Effect.fn("BotDispatches.active")(function* (id: TaskAgentId) {
    const bot = yield* bots.get(id);
    if (bot.agent.archivedAt !== null) return yield* archivedBotRefusal(bot.agent.name);
    if (!bot.agent.enabled)
      return yield* fail(
        `${bot.agent.name} is disabled, so it takes no messages. Enable it or choose another bot.`,
        "bot_disabled",
      );
    const { thread } = yield* threads.getThreadRecords(bot.threadId, []);
    if (
      thread.projectId !== bot.projectId ||
      thread.deletedAt !== null ||
      thread.archivedAt !== null
    )
      return yield* fail(`${bot.agent.name}'s permanent chat is unavailable in its project.`);
    return { bot, thread };
  });

  // Derive the source from the invoking thread's active run. A queued request cannot confer a
  // president's rights on a different run. The same turn can contact at most eight peers.
  const activeDispatch = Effect.fn("BotDispatches.activeDispatch")(function* (sender: Bot) {
    const turn = yield* activeTurn(threads, sender.threadId);
    if (!turn) return null;
    const { origin } = turn;
    if (isPeerRequest(origin)) return yield* fail(PEER_TURN_REFUSAL);
    const [dispatch] = yield* sql<{ readonly groupId: string | null }>`
      SELECT group_id AS "groupId" FROM bot_dispatches
      WHERE thread_id = ${sender.threadId} AND message_id = ${origin}`;
    if (isPresidentBrief(origin) && !dispatch)
      return yield* fail("This group brief could not be found. Ask the user for a new one.");
    return { origin, dispatch };
  }, Effect.mapError(asError));

  const source = Effect.fn("BotDispatches.source")(function* (sender: Bot, groupId?: string) {
    const active = yield* activeDispatch(sender);
    if (!active) return yield* fail("Send from a running turn in your permanent chat.");
    const { origin, dispatch } = active;
    if (
      dispatch &&
      (groupId !== dispatch.groupId ||
        !groupId ||
        (yield* groups.get(groupId)).presidentId !== sender.agent.id)
    )
      return yield* fail("Coordinate only with members of the group you currently lead.");
    return origin;
  });

  const deliver = Effect.fn("BotDispatches.deliver")(
    function* (input: BotMessageInput | BotCoordinateInput, caller?: AgentCaller) {
      const peer = "senderId" in input;
      const calling = caller && peer ? yield* bots.get(input.senderId) : null;
      if (caller && caller.threadId !== calling?.threadId)
        return yield* fail("This bot cannot send from the calling thread.");
      // An agent may pick the same request id in a later turn, for a new question.
      const sourceId = calling ? yield* source(calling, input.groupId) : null;
      const messageId = MessageId.make(
        (peer ? "bot-peer:" : "bot-president:") +
          digest([
            caller ? "agent" : "user",
            peer ? input.senderId : input.groupId,
            input.requestId,
            ...(sourceId === null ? [] : [sourceId]),
          ]),
      );
      const fingerprint = digest([input.groupId, peer ? input.recipientId : null, input.text]);
      const [prior] = yield* sql<Receipt>`SELECT fingerprint, thread_id AS "threadId", sent
      FROM bot_dispatches WHERE message_id = ${messageId}`;
      if (prior && prior.fingerprint !== fingerprint)
        return yield* fail("This request id was used for a different bot message.");
      if (prior?.sent) return { threadId: prior.threadId, messageId };

      const group = input.groupId === undefined ? undefined : yield* groups.get(input.groupId);
      const recipientId = peer ? input.recipientId : group?.presidentId;
      if (!recipientId) return yield* fail("Assign a president to this group first.");
      if (peer && input.senderId === recipientId) return yield* fail("Choose another bot.");
      const { bot: target, thread } = yield* active(recipientId);
      const { threadId, projectId } = target;
      if (prior && prior.threadId !== threadId)
        return yield* fail("The recipient changed. Start a new request.");
      if (
        group &&
        (group.projectId !== projectId ||
          !group.memberIds.includes(recipientId) ||
          (peer && !group.memberIds.includes(input.senderId)))
      )
        return yield* fail("Both bots must be members of this group.");

      const from = peer ? yield* active(input.senderId) : null;
      const sender = from?.bot;
      if (
        from &&
        (from.bot.projectId !== projectId ||
          from.thread.interactionMode === "plan" ||
          broaderRunMode(thread, from.thread) !== null)
      )
        return yield* fail(
          "Choose a bot in the same project with permissions within the sender's chat modes.",
        );
      if (
        caller?.runtimeModeCeiling &&
        broaderRunMode(thread, {
          runtimeMode: caller.runtimeModeCeiling,
          interactionMode: "default",
        }) !== null
      )
        return yield* fail("This bot cannot send with its current permissions.");
      if (sourceId && sender && !prior) {
        const [count] = yield* sql<{ readonly n: number }>`SELECT COUNT(*) AS n FROM bot_dispatches
        WHERE sender_id = ${sender.agent.id} AND source_message_id = ${sourceId}`;
        if (count && count.n >= 8)
          return yield* fail("This turn has already sent eight bot messages.");
      }

      const context = botMemoryData({
        ...(sender && {
          sender: {
            id: sender.agent.id,
            name: sender.agent.name,
            initiatedBy: caller ? "bot" : "user",
          },
        }),
        ...(group && { group: { id: group.id, name: group.name } }),
      });
      const createdAt = DateTime.formatIso(yield* DateTime.now);
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`INSERT OR IGNORE INTO bot_dispatches
        (message_id, fingerprint, project_id, group_id, sender_id, source_message_id, recipient_id, thread_id, created_at)
        VALUES (${messageId}, ${fingerprint}, ${projectId}, ${group?.id ?? null}, ${sender?.agent.id ?? null},
          ${sourceId}, ${recipientId}, ${threadId}, ${createdAt})`;
          if (sender)
            yield* sql`INSERT INTO bot_mentions
          (message_id, agent_id, bot_thread_id, origin_thread_id, status, context, created_at)
          VALUES (${messageId}, ${recipientId}, ${threadId}, ${sender.threadId}, 'pending', ${context},
            ${createdAt})
          ON CONFLICT(message_id) DO UPDATE SET status = 'pending' WHERE run_id IS NULL`;
        }),
      );
      const prefix = sender
        ? `${caller ? "From bot" : "Sent by the user via bot"} ${botMemoryData(sender.agent.name)}${group ? " in " + botMemoryData(group.name) : ""}`
        : `For the president of ${botMemoryData(group?.name ?? "")}`;
      const sent = yield* threads
        .sendToThread({
          projectId,
          threadId,
          messageId,
          commandId: CommandId.make(messageId),
          text: `${prefix}\n\n${input.text}`,
          attachments: [],
          mode: "queue",
          ...(sender
            ? { createdBy: "agent" as const, senderThreadId: sender.threadId }
            : { createdBy: "user" as const }),
          creationSource: caller ? "mcp" : "web",
        })
        .pipe(
          Effect.tapError(() =>
            sql`DELETE FROM bot_mentions
      WHERE message_id = ${messageId} AND run_id IS NULL`.pipe(Effect.ignore),
          ),
        );
      if (sender) {
        yield* sql`UPDATE bot_mentions SET run_id = ${sent.run.id}
        WHERE message_id = ${messageId} AND run_id IS NULL`;
        yield* showSent(sender, target, messageId, input.text);
      }
      yield* sql`UPDATE bot_dispatches SET sent = 1 WHERE message_id = ${messageId}`;
      return { threadId, messageId };
    },
    lock.withPermits(1),
    Effect.mapError(asError),
  );

  // Narrow the wait to this sender's specific message. Never return the target's chat history,
  // tool output, intermediate reasoning, or unrelated runs.
  const wait = Effect.fn("BotDispatches.wait")(function* (sender: Bot, id: MessageId) {
    const receipt = sql<{
      readonly threadId: ThreadId;
      readonly runId: RunId | null;
      readonly status: string | null;
    }>`
      SELECT d.thread_id AS "threadId", m.run_id AS "runId", m.status FROM bot_dispatches d
      LEFT JOIN bot_mentions m ON m.message_id = d.message_id
      WHERE d.message_id = ${id} AND d.sender_id = ${sender.agent.id}
        AND (m.run_id IS NOT NULL OR d.sent = 1)`;
    const [row] = yield* receipt;
    if (!row) return yield* fail("No message from this bot was found.");
    const { threadId } = row;
    let runId = row.runId;
    const gone = (reason: string) => ({ status: "failed" as const, reason });
    const lost = yield* lostReason(id);
    if (lost !== null) return gone(lost);
    const deadline = (yield* Clock.currentTimeMillis) + 20000;
    const seen = new Set<RunId>();
    while (runId !== null && !seen.has(runId)) {
      const timeoutMs = deadline - (yield* Clock.currentTimeMillis);
      if (timeoutMs <= 0) break;
      seen.add(runId);
      const { run } = yield* threads.waitForThread({
        threadId,
        runId,
        projectId: sender.projectId,
        timeoutMs,
      });
      // The link can also end while this waits.
      const lostMeanwhile = yield* lostReason(id);
      if (lostMeanwhile !== null) return gone(lostMeanwhile);
      if (!run || run.id !== runId) break;
      if (run.status === "failed" || run.status === "cancelled") {
        // The orchestrator can finish before the relay chooses another account and updates the receipt.
        const { runs } = yield* threads.getThreadRecords(threadId, ["runs"]);
        const [current] = yield* receipt;
        const next =
          runs.findLast((candidate) => continuedRunId(candidate) === run.id)?.id ??
          (current?.runId !== run.id ? current?.runId : undefined);
        if (next) {
          runId = next;
          continue;
        }
        if (current?.status === "pending") break;
      }
      if (run.status !== "completed") return { status: run.status };
      const { reply } = yield* replyText(threadId, run);
      return {
        status: run.status,
        reply: reply?.slice(0, 8000),
        truncated: (reply?.length ?? 0) > 8000,
      };
    }
    return { status: "pending" as const };
  }, Effect.mapError(asError));

  return {
    groups: groups.groups,
    groupFeed: groups.groupFeed,
    saveGroup: (input: BotGroupWriteInput) => lock.withPermits(1)(groups.saveGroup(input)),
    removeGroup: (id: string) => lock.withPermits(1)(groups.removeGroup(id)),
    peers: groups.peers,
    sendMessage: (input: BotMessageInput, caller?: AgentCaller) =>
      decodeMessage(input).pipe(
        Effect.mapError(() => fail("Check the bot message and request id.")),
        Effect.flatMap((message) => deliver(message, caller)),
      ),
    coordinate: (input: BotCoordinateInput) =>
      decodeBrief(input).pipe(
        Effect.mapError(() => fail("Check the group brief and request id.")),
        Effect.flatMap((message) => deliver(message)),
      ),
    wait,
  };
}
