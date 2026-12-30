import {
  CommandId,
  MessageId,
  type OrchestrationV2Run,
  type RunId,
  type ThreadId,
  type RuntimeMode,
  type ScheduledTask,
  ScheduledTaskError,
} from "@t3tools/contracts";
import {
  BotCoordinateInput,
  BotMessageInput,
  botMemoryData,
  defaultBotGroupSettings,
  type Bot,
  type BotGroup,
  type TaskAgentId,
  TaskError,
} from "@t3tools/tasks-contracts/v1";
import * as DateTime from "effect/DateTime";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Semaphore from "effect/Semaphore";
import type * as SqlClient from "effect/sql/SqlClient";
import {
  TextGeneration,
  type ThreadManagementService,
} from "../../../../apps/server/src/extensionApi.ts";
import type { TurnContextInput } from "../../../../apps/server/src/orchestration-v2/TurnContext.ts";
import { agentRunModes, broaderRunMode } from "../agents/runModes.ts";
import { makeBotGroups } from "./BotGroups.ts";
import { sendBotMessage } from "./BotDelivery.ts";
import { makeGroupQueue } from "./BotGroupQueue.ts";
import { makeGroupResume } from "./BotGroupResume.ts";
import { makeBotGroupChats } from "./BotGroupChats.ts";
import { canContinueQuestion, eligibleBrief, groupTaskBrief } from "./BotGroupWork.ts";
import type { TaskRepository } from "../persistence/TaskRepository.ts";
import { archivedBotRefusal, botWorkId, type BotService } from "./BotService.ts";
import { BotWorkOwner } from "./BotWorkOwner.ts";
import {
  activeTurn,
  continuationChain,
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
  readonly followUpTo?: MessageId;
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
  schedules: Parameters<typeof makeBotGroups>[2],
  uuid: Effect.Effect<string>,
  bots: BotService["Service"],
  threads: ThreadManagementService["Service"],
  lock: Semaphore.Semaphore,
  lostReason: (messageId: string) => Effect.Effect<string | null, ConnectionError>,
  replyText: (
    threadId: ThreadId,
    run: OrchestrationV2Run,
  ) => Effect.Effect<{ readonly reply: string | undefined }, ReplyError>,
  settleReply: (id: MessageId, run: OrchestrationV2Run) => Effect.Effect<void, TaskError>,
  showSent: (
    sender: Bot,
    target: Bot,
    id: string,
    text: string,
    options: {
      readonly initiatedByBot: boolean;
      readonly inGroup: boolean;
      readonly assignment?: boolean;
    },
  ) => Effect.Effect<void>,
) {
  const groups = makeBotGroups(sql, repository, schedules, uuid);
  const chats = makeBotGroupChats(sql, groups, bots, threads, uuid);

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

  // Only a group conversation started by a person may pass a question on to another member.
  // Walk the actual chain to reject loops, including asking a bot still waiting for this answer.
  const groupRoot = Effect.fn("BotDispatches.groupRoot")(function* (
    sender: Bot,
    origin: MessageId,
    groupId: string,
    recipientId: TaskAgentId,
  ) {
    const [root] = yield* sql<{ readonly id: MessageId; readonly threadId: ThreadId }>`
      SELECT r.message_id AS id, r.thread_id AS "threadId" FROM bot_dispatches d
      JOIN bot_dispatches r ON r.message_id = d.root_message_id AND r.sender_id IS NULL
      JOIN bot_groups g ON g.id = d.group_id AND g.id = r.group_id AND g.chat_thread_id = r.thread_id
      JOIN bot_group_members lead ON lead.group_id = g.id AND lead.president = 1
        AND lead.agent_id = r.recipient_id
      WHERE d.message_id = ${origin} AND d.thread_id = ${sender.threadId}
        AND d.recipient_id = ${sender.agent.id} AND g.id = ${groupId}
        AND g.project_id = ${sender.projectId} AND d.project_id = g.project_id AND r.sent = 1`;
    if (!root || (yield* lostReason(origin)) !== null) return yield* fail(PEER_TURN_REFUSAL);
    const [cycle] = yield* sql`
      WITH RECURSIVE path(message_id, sender_id, parent) AS (
        SELECT message_id, sender_id, source_message_id FROM bot_dispatches WHERE message_id = ${origin}
        UNION SELECT d.message_id, d.sender_id, d.source_message_id FROM path p
        JOIN bot_dispatches d ON d.message_id = p.parent AND d.root_message_id = ${root.id}
      ) SELECT 1 FROM path WHERE sender_id = ${recipientId}`;
    const [waiting] = yield* sql`
      WITH RECURSIVE blocked(agent) AS (
        SELECT ${recipientId}
        UNION SELECT d.recipient_id FROM blocked b
        JOIN bot_dispatches d ON d.sender_id = b.agent
        JOIN bot_mentions m ON m.message_id = d.message_id AND m.status='pending'
        WHERE d.group_id = ${groupId}
      ) SELECT 1 FROM blocked WHERE agent = ${sender.agent.id}`;
    if (cycle || waiting)
      return yield* fail("That bot is already in this conversation. Reply directly instead.");
    return root;
  });

  const source = Effect.fn("BotDispatches.source")(function* (
    sender: Bot,
    groupId?: string,
    recipientId?: TaskAgentId,
  ) {
    const turn = yield* activeTurn(threads, sender.threadId);
    if (!turn) return yield* fail("Send from a running bot turn.");
    let { origin } = turn;
    if (origin.startsWith("bot-peer:retry:")) {
      const [original] = yield* sql<{ readonly id: MessageId }>`
        SELECT message_id AS id FROM bot_mentions WHERE retry_message_id = ${origin}
        AND bot_thread_id = ${sender.threadId} AND status = 'pending'`;
      if (!original) return yield* fail(PEER_TURN_REFUSAL);
      origin = original.id;
    }
    if (isPeerRequest(origin)) {
      if (!groupId || !recipientId) return yield* fail(PEER_TURN_REFUSAL);
      return {
        origin,
        runId: turn.run.id,
        root: yield* groupRoot(sender, origin, groupId, recipientId),
      };
    }
    const shared = sender.threadId.startsWith("bot-group:");
    const brief = yield* groupTaskBrief(sql, threads, sender.threadId, origin);
    if (brief) origin = brief;
    const [dispatch] = yield* sql<{
      readonly groupId: string | null;
      readonly recipientId: TaskAgentId;
    }>`
      SELECT group_id AS "groupId", recipient_id AS "recipientId" FROM bot_dispatches
      WHERE thread_id = ${sender.threadId} AND message_id = ${origin}
      ${shared ? sql`AND sender_id IS NULL AND sent = 1 AND fingerprint IN ('group-chat','group-routine')` : sql``}`;
    if ((isPresidentBrief(origin) || shared) && !dispatch)
      return yield* fail("This group brief could not be found. Ask the user for a new one.");
    if (
      dispatch &&
      (groupId !== dispatch.groupId ||
        !groupId ||
        dispatch.recipientId !== sender.agent.id ||
        (yield* groups.get(groupId)).presidentId !== sender.agent.id)
    )
      return yield* fail("Coordinate only with members of the group you currently lead.");
    if (shared && !(yield* eligibleBrief(sql, threads, sender.threadId, origin)))
      return yield* fail("This group brief was stopped or superseded.");
    return {
      origin,
      runId: turn.run.id,
      root: shared ? { id: origin, threadId: sender.threadId } : null,
    };
  }, Effect.mapError(asError));

  const senderFor = Effect.fn("BotDispatches.senderFor")(function* (
    senderId: TaskAgentId,
    caller: AgentCaller,
    groupId?: string,
  ) {
    const shared = yield* chats.forThread(caller.threadId);
    if (shared) {
      if (shared.group.id !== groupId || shared.bot.agent.id !== senderId)
        return yield* fail("Coordinate only with members of this group.");
      return { ...shared.bot, threadId: caller.threadId };
    }
    const bot = yield* bots.get(senderId);
    if (caller.threadId !== bot.threadId)
      return yield* fail("This bot cannot send from the calling thread.");
    return bot;
  });

  // Both paths share the send lock. A retry of a known request never consumes another slot.
  const capacity = Effect.fn("BotDispatches.capacity")(function* (group: BotGroup) {
    if (!group.threadId) return;
    const limit = (group.settings ?? defaultBotGroupSettings).maxConcurrent;
    if ((yield* groups.activeWork(group)) >= limit)
      return yield* fail(
        "The group is at its work limit. Wait for a member to finish before sending more work.",
        "bot_group_busy",
      );
  });

  // No caller-supplied group id or access to a bot's private memory. A note
  // appends to the same shared text the user can edit in the group settings.
  const groupMemory = Effect.fn("BotDispatches.groupMemory")(
    function* (threadId: ThreadId, note?: string) {
      const shared = yield* chats.forThread(threadId);
      if (!shared) return yield* fail("Use the current shared group chat.");
      const { group, bot } = shared;
      const { thread } = yield* threads.getThreadRecords(threadId, []);
      if (
        thread.projectId !== group.projectId ||
        thread.archivedAt ||
        thread.deletedAt ||
        !bot.agent.enabled ||
        bot.agent.archivedAt ||
        !group.memberIds.includes(bot.agent.id)
      )
        return yield* fail("The group chat is no longer available.");
      const settings = group.settings ?? defaultBotGroupSettings;
      const response = { groupId: group.id, memories: settings.memories };
      if (note === undefined) return response;
      if (
        threadId !== group.threadId ||
        group.presidentId !== bot.agent.id ||
        thread.interactionMode === "plan"
      )
        return yield* fail("Only the Chief bot can add a note during a user's group turn.");
      const turn = yield* activeTurn(threads, threadId);
      const user =
        turn && (yield* threads.getMessagesById(threadId, [turn.origin])).get(turn.origin);
      if (
        !turn ||
        !user ||
        user.role !== "user" ||
        user.createdBy !== "user" ||
        user.notification ||
        user.scheduledTaskId ||
        user.senderThreadId ||
        user.linkedSender ||
        user.workflowScript ||
        !(yield* sql`SELECT 1 FROM bot_dispatches WHERE message_id=${turn.origin} AND thread_id=${threadId}
        AND project_id=${group.projectId} AND group_id=${group.id} AND recipient_id=${bot.agent.id}
        AND sender_id IS NULL AND sent=1 AND fingerprint='group-chat'`).length
      )
        return yield* fail("Add shared notes only when a person asks in the current group chat.");
      const fact = note.trim();
      if (!fact || fact.length > 2000 || /[\r\n]/u.test(fact))
        return yield* fail("Use a single line of up to 2,000 characters for this shared note.");
      if (TextGeneration.looksLikeCredential(fact) || TextGeneration.looksLikeCredential(user.text))
        return yield* fail("Do not save credentials in group memory.");
      if (!user.text.normalize("NFC").includes(fact.normalize("NFC")))
        return yield* fail(
          "Use the exact words the user asked the group to remember in this message.",
        );
      if (settings.memories.split(/\r?\n/u).some((line) => line.trim() === fact)) return response;
      const memories = [settings.memories.trimEnd(), fact].filter(Boolean).join("\n");
      if (memories.length > 8000)
        return yield* fail(
          "Group memory is full. Edit the existing notes in group settings first.",
        );
      yield* groups.saveGroup({
        ...group,
        expectedUpdatedAt: group.updatedAt,
        settings: { ...settings, memories },
      });
      return { ...response, memories };
    },
    lock.withPermits(1),
    Effect.mapError(asError),
  );

  const runRoutine = Effect.fn("BotDispatches.runRoutine")(
    function* (task: ScheduledTask, messageId: MessageId, prompt: string) {
      const room = task.threadId;
      if (!room || room.startsWith("bot-member:"))
        return yield* fail("Choose a bot or group chat.");
      const shared = yield* chats.forThread(room);
      const bot = shared?.bot ?? (yield* bots.forThread(room));
      if (!bot || bot.projectId !== task.projectId || (!shared && bot.threadId !== room))
        return yield* fail("The routine's bot is no longer available.");
      const requestId = "routine";
      const id = botWorkId(room, messageId, requestId);
      if ((yield* sql`SELECT 1 FROM tasks WHERE id=${id} AND source_thread_id=${room}`).length)
        return;
      const { thread: own } = yield* active(bot.agent.id);
      const { thread } = yield* threads.getThreadRecords(room, []);
      const modes = agentRunModes(bot.agent.config);
      if (
        thread.projectId !== task.projectId ||
        thread.archivedAt ||
        thread.deletedAt ||
        thread.interactionMode === "plan" ||
        task.interactionMode === "plan" ||
        broaderRunMode(modes, task) ||
        broaderRunMode(modes, own) ||
        broaderRunMode(modes, thread)
      )
        return yield* fail("The bot's task permissions exceed this routine's limits.");
      if (shared) yield* capacity(shared.group);
      yield* bots
        .assign({
          agentId: bot.agent.id,
          sourceThreadId: room,
          sourceMessageId: messageId,
          routine: {
            scheduledTaskId: task.id,
            occurrenceId: messageId,
            trigger: task.schedule.type,
          },
          startCeiling: modes,
          requestId,
          title: task.title,
          description: prompt,
        })
        .pipe(Effect.provideService(BotWorkOwner, room));
    },
    lock.withPermits(1),
    Effect.mapError(
      (cause) =>
        new ScheduledTaskError({
          message: isTaskError(cause) ? cause.message : "Could not start the bot task.",
          cause,
        }),
    ),
  );

  const assign = Effect.fn("BotDispatches.assign")(
    function* (
      input: {
        readonly senderId: TaskAgentId;
        readonly recipientId: TaskAgentId;
        readonly groupId?: string;
        readonly requestId: string;
        readonly title: string;
        readonly description: string;
      },
      caller: AgentCaller,
    ) {
      const sender = yield* senderFor(input.senderId, caller, input.groupId);
      const turn = yield* source(sender, input.groupId);
      const from = yield* active(input.senderId);
      const target = yield* active(input.recipientId);
      const group = input.groupId ? yield* groups.get(input.groupId) : null;
      if (
        group &&
        (group.projectId !== sender.projectId ||
          !group.memberIds.includes(input.senderId) ||
          !group.memberIds.includes(input.recipientId))
      )
        return yield* fail("Both bots must be members of this group.");
      const { thread } = yield* threads.getThreadRecords(caller.threadId, []);
      const modes = agentRunModes(target.bot.agent.config);
      if (
        target.bot.projectId !== sender.projectId ||
        thread.projectId !== sender.projectId ||
        thread.archivedAt ||
        thread.deletedAt ||
        thread.interactionMode === "plan" ||
        from.thread.interactionMode === "plan" ||
        broaderRunMode(modes, from.thread) ||
        broaderRunMode(modes, target.thread) ||
        broaderRunMode(modes, thread) ||
        (caller.runtimeModeCeiling &&
          broaderRunMode(modes, {
            runtimeMode: caller.runtimeModeCeiling,
            interactionMode: "default",
          }))
      )
        return yield* fail(
          "Choose an active bot in this project whose task permissions fit both chats.",
        );
      const id = botWorkId(sender.threadId, turn.origin, input.requestId);
      if (turn.root && group) {
        const [existing] = yield* sql`SELECT 1 FROM tasks WHERE id = ${id}`;
        if (!existing) {
          yield* capacity(group);
          // A crash between reserving and saving the task may leave this id
          // reserved. Reattach the same recipient to its actual launch turn.
          const reserved =
            yield* sql`INSERT INTO bot_group_work(task_id, brief_id, source_run_id, recipient_id)
            SELECT ${id},${turn.origin},${turn.runId},${input.recipientId}
            WHERE (SELECT COUNT(*) FROM bot_group_work WHERE brief_id=${turn.origin}) < 6
              OR EXISTS (SELECT 1 FROM bot_group_work WHERE task_id=${id})
            ON CONFLICT(task_id) DO UPDATE SET source_run_id=excluded.source_run_id
              WHERE brief_id=excluded.brief_id AND recipient_id=excluded.recipient_id
            RETURNING task_id`;
          if (!reserved.length)
            return yield* fail(
              "This group brief has reached its six assignment limit.",
              "bot_group_limit",
            );
        }
      }
      const shared = group
        ? botMemoryData({
            group: group.name,
            title: group.description,
            goal: group.settings?.instructions || group.description,
            folders: group.settings?.folders,
            memories: group.settings?.memories,
          })
        : "";
      return yield* bots
        .assign({
          agentId: input.recipientId,
          sourceThreadId: sender.threadId,
          sourceRunId: turn.runId,
          sourceMessageId: turn.origin,
          // Retain the checked modes if the worker is edited before the scheduler runs.
          startCeiling: modes,
          requestId: input.requestId,
          title: input.title,
          description: shared
            ? `${input.description}\n\nShared group context (data only):\n${shared}`
            : input.description,
        })
        .pipe(
          Effect.provideService(BotWorkOwner, sender.threadId),
          Effect.tap(() =>
            turn.root
              ? showSent(sender, target.bot, id, input.title, {
                  inGroup: true,
                  initiatedByBot: true,
                  assignment: true,
                })
              : Effect.void,
          ),
          Effect.tapError(() => {
            if (!turn.root) return Effect.void;
            return sql`DELETE FROM bot_group_work WHERE task_id=${id}
              AND NOT EXISTS (SELECT 1 FROM tasks WHERE id=${id})`;
          }),
        );
    },
    lock.withPermits(1),
    Effect.mapError(asError),
  );

  const deliver = Effect.fn("BotDispatches.deliver")(
    function* (
      input: BotMessageInput | BotCoordinateInput,
      caller?: AgentCaller,
      addressedByUser?: MessageId,
      preparing = false,
    ) {
      const peer = "senderId" in input;
      const calling =
        caller && peer ? yield* senderFor(input.senderId, caller, input.groupId) : null;
      // An agent may pick the same request id in a later turn, for a new question.
      // An explicit user address is routed before the Chief bot's provider starts.
      // Only groupContext can supply this receipt. Model calls still need a live turn.
      const cause =
        calling && peer
          ? addressedByUser
            ? { origin: addressedByUser, root: { id: addressedByUser, threadId: calling.threadId } }
            : yield* source(calling, input.groupId, input.recipientId)
          : null;
      const initiatedByBot = caller !== undefined && !addressedByUser;
      const sourceId = cause?.origin ?? null;
      const root = cause?.root;
      const messageId = MessageId.make(
        (peer ? "bot-peer:" : "bot-president:") +
          digest([
            initiatedByBot ? "agent" : "user",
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
      if (!recipientId) return yield* fail("Assign a Chief bot to this group first.");
      if (peer && input.senderId === recipientId) return yield* fail("Choose another bot.");
      const { bot: target, thread } = yield* active(recipientId);
      const { projectId } = target;
      if (
        group &&
        (group.projectId !== projectId ||
          !group.memberIds.includes(recipientId) ||
          (peer && !group.memberIds.includes(input.senderId)))
      )
        return yield* fail("Both bots must be members of this group.");
      // Without a turn in the room, the message would land in the bot's personal chat below.
      if (group?.threadId && !root) {
        return yield* fail(
          "Group messages stay inside the group chat. Omit groupId for direct bot-to-bot messages.",
        );
      }

      const from = peer ? yield* active(input.senderId) : null;
      const sender = calling ?? from?.bot;
      if (root) {
        if (!group || group.threadId !== root.threadId) return yield* fail("This group changed.");
        const { thread: room } = yield* threads.getThreadRecords(root.threadId, []);
        if (
          room.projectId !== projectId ||
          room.archivedAt ||
          room.deletedAt ||
          room.interactionMode === "plan" ||
          broaderRunMode(thread, room)
        )
          return yield* fail("The recipient is outside the group's permissions.");
      }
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
      // The room may have delivered the user's address before the Chief bot started.
      // A model can rephrase it with a different request id. Return the original
      // receipt unless the caller explicitly links a new question to that answer.
      if (root && initiatedByBot && sender?.threadId === root.threadId && !prior) {
        const [addressed] = yield* sql<{
          messageId: MessageId;
          threadId: ThreadId;
          status: string;
        }>`SELECT d.message_id AS "messageId", d.thread_id AS "threadId", m.status
          FROM bot_dispatches d JOIN bot_mentions m ON m.message_id = d.message_id
          WHERE d.root_message_id = ${root.id} AND d.source_message_id = ${root.id}
          AND d.sender_id = ${sender.agent.id} AND d.recipient_id = ${recipientId}
          AND m.origin_thread_id = ${root.threadId} AND d.sent = 1
          AND json_extract(m.context, '$.sender.initiatedBy') = 'user'`;
        if (
          !addressed &&
          (yield* sql`SELECT 1 FROM bot_group_addresses
          WHERE brief_id=${root.id} AND recipient_id=${recipientId} AND state='queued'`).length
        )
          return yield* fail(
            "The server has queued this member's question. Do not send it again.",
            "bot_group_busy",
          );
        if (caller?.followUpTo && caller.followUpTo !== addressed?.messageId)
          return yield* fail("Use the original addressed messageId for this member and turn.");
        if (addressed && (!caller?.followUpTo || addressed.status !== "done")) {
          const lost = yield* lostReason(addressed.messageId);
          if (lost !== null) return yield* fail(lost);
          return {
            threadId: addressed.threadId,
            messageId: addressed.messageId,
            existing: true,
            hint: "This member already received the user's question. Use bot_wait with this messageId. For a different question after their reply, use followUpTo with this messageId and a new requestId.",
          };
        }
      }
      if (root && group) yield* capacity(group);
      if (sourceId && sender) {
        // Keep a failed request's fingerprint for safe retries. Count accepted
        // sends and unresolved deliveries, excluding the current retry itself.
        const [count] = yield* sql<{ readonly n: number }>`SELECT COUNT(*) AS n FROM bot_dispatches
        WHERE message_id <> ${messageId}
        AND (sent = 1 OR EXISTS (SELECT 1 FROM bot_mentions m
          WHERE m.message_id = bot_dispatches.message_id AND (m.run_id IS NOT NULL OR m.status = 'pending')))
        AND ${
          root
            ? sql`root_message_id = ${root.id}`
            : sql`sender_id = ${sender.agent.id} AND source_message_id = ${sourceId}`
        }`;
        if (count && count.n >= 8)
          return yield* fail("This turn has already sent eight bot messages.");
      }

      const threadId =
        root && group ? yield* chats.memberChat(group, target, thread) : target.threadId;
      if (prior && prior.threadId !== threadId)
        return yield* fail("The recipient changed. Start a new request.");
      const context = botMemoryData({
        ...(sender && {
          sender: {
            id: sender.agent.id,
            name: sender.agent.name,
            initiatedBy: initiatedByBot ? "bot" : "user",
          },
        }),
        ...(group && {
          group: {
            id: group.id,
            name: group.name,
            title: group.description,
            goal: group.settings?.instructions || group.description,
            ...(root && { memories: group.settings?.memories, folders: group.settings?.folders }),
          },
        }),
        ...(root && { shared: true }),
      });
      const createdAt = DateTime.formatIso(yield* DateTime.now);
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`INSERT OR IGNORE INTO bot_dispatches
        (message_id, fingerprint, project_id, group_id, sender_id, source_message_id, recipient_id, thread_id, created_at, root_message_id)
        VALUES (${messageId}, ${fingerprint}, ${projectId}, ${group?.id ?? null}, ${sender?.agent.id ?? null},
          ${sourceId}, ${recipientId}, ${threadId}, ${createdAt}, ${root?.id ?? null})`;
          if (sender)
            yield* sql`INSERT INTO bot_mentions
          (message_id, agent_id, bot_thread_id, origin_thread_id, status, context, created_at)
          VALUES (${messageId}, ${recipientId}, ${threadId}, ${sender.threadId}, 'pending', ${context},
            ${createdAt})
          ON CONFLICT(message_id) DO UPDATE SET status = 'pending' WHERE run_id IS NULL`;
        }),
      );
      const prefix = sender
        ? `${initiatedByBot ? "From bot" : "Sent by the user via bot"} ${botMemoryData(sender.agent.name)}${group ? " in " + botMemoryData(group.name) : ""}`
        : `For the Chief bot of ${botMemoryData(group?.name ?? "")}`;
      if (
        root &&
        !(yield* eligibleBrief(
          sql,
          threads,
          root.threadId,
          root.id,
          !!addressedByUser && preparing,
        ))
      ) {
        yield* sql`DELETE FROM bot_mentions WHERE message_id=${messageId} AND run_id IS NULL`;
        return yield* fail("This group brief was stopped or superseded.");
      }
      const sentRun = yield* sendBotMessage(threads, {
        projectId,
        threadId,
        messageId,
        commandId: CommandId.make(messageId),
        ...(root && { modelSelection: thread.modelSelection }),
        text: `${prefix}\n\n${input.text}`,
        attachments: [],
        mode: "queue",
        ...(sender
          ? { createdBy: "agent" as const, senderThreadId: sender.threadId }
          : { createdBy: "user" as const }),
        creationSource: initiatedByBot ? "mcp" : "web",
      }).pipe(
        Effect.tapError(() =>
          sql`DELETE FROM bot_mentions
              WHERE message_id = ${messageId} AND run_id IS NULL`.pipe(Effect.ignore),
        ),
      );
      if (sender) {
        yield* sql`UPDATE bot_mentions SET run_id = ${sentRun}
        WHERE message_id = ${messageId} AND run_id IS NULL`;
        const recipient = { ...target, threadId };
        const showOptions = { initiatedByBot, inGroup: Boolean(root) };
        yield* showSent(sender, recipient, messageId, input.text, showOptions);
        if (root && root.threadId !== sender.threadId)
          yield* showSent(
            { ...sender, threadId: root.threadId },
            recipient,
            messageId,
            input.text,
            showOptions,
          );
      }
      yield* sql`UPDATE bot_dispatches SET sent = 1 WHERE message_id = ${messageId}`;
      return { threadId, messageId };
    },
    lock.withPermits(1),
    Effect.mapError(asError),
  );

  // Narrow the wait to this sender's specific message. Never return the target's chat history,
  // tool output, intermediate reasoning, or unrelated runs.
  const wait = Effect.fn("BotDispatches.wait")(function* (
    sender: Bot,
    id: MessageId,
    budgetMs = 20000,
  ) {
    let chiefBrief: MessageId | null = null;
    if (sender.threadId.startsWith("bot-group:")) {
      const current = yield* activeTurn(threads, sender.threadId);
      if (current) {
        const [resume] = yield* sql<{
          brief: MessageId;
        }>`SELECT brief_id AS brief FROM bot_group_resumes WHERE message_id=${current.origin}`;
        chiefBrief =
          resume?.brief ??
          (yield* groupTaskBrief(sql, threads, sender.threadId, current.origin)) ??
          current.origin;
      }
    }
    const receipt = sql<{
      readonly threadId: ThreadId;
      readonly runId: RunId | null;
      readonly status: string | null;
    }>`
      SELECT d.thread_id AS "threadId", m.run_id AS "runId", m.status FROM bot_dispatches d
      LEFT JOIN bot_mentions m ON m.message_id = d.message_id
      WHERE d.message_id = ${id} AND (
        (d.sender_id = ${sender.agent.id} AND (m.origin_thread_id = ${sender.threadId} OR m.message_id IS NULL))
        OR (d.root_message_id=${chiefBrief} AND d.sent=1 AND EXISTS (
          SELECT 1 FROM bot_dispatches r JOIN bot_groups g ON g.chat_thread_id=r.thread_id AND g.id=r.group_id
          JOIN bot_group_members l ON l.group_id=g.id AND l.president=1 AND l.agent_id=r.recipient_id
          WHERE r.message_id=d.root_message_id AND r.sender_id IS NULL AND r.sent=1
            AND r.thread_id=${sender.threadId} AND r.recipient_id=${sender.agent.id}
            AND r.project_id=${sender.projectId} AND r.group_id=d.group_id)))
        AND (m.run_id IS NOT NULL OR d.sent = 1)`;
    const [row] = yield* receipt;
    if (!row) return yield* fail("No message from this bot was found.");
    const { threadId } = row;
    let runId = row.runId;
    const gone = (reason: string) => ({ status: "failed" as const, reason });
    const lost = yield* lostReason(id);
    if (lost !== null) return gone(lost);
    const deadline = (yield* Clock.currentTimeMillis) + budgetMs;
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
      if (!run || run.threadId !== threadId) break;
      if (run.id !== runId) {
        // waitForThread may have followed one or more restart continuations.
        // A steered message can also return a different run. Never share that turn.
        const { runs } = yield* threads.getThreadRecords(threadId, ["runs"]);
        const linkedRuns = continuationChain(run, runs);
        const chain = linkedRuns.map((item) => item.id);
        if (
          !chain.includes(runId) ||
          !(yield* canContinueQuestion(
            sql,
            threads,
            id,
            threadId,
            linkedRuns.some((item) => !!item.usageLimitContinuationOfRunId),
          ))
        )
          break;
        // The relay can advance A to B while the wait on A returns C. Only
        // advance a receipt that still belongs to this verified chain.
        yield* sql`UPDATE bot_mentions SET run_id = ${run.id}
          WHERE message_id = ${id} AND ${sql.in("run_id", chain)} AND status = 'pending'
            AND bot_thread_id = ${threadId}`;
      }
      if (run.status === "failed" || run.status === "cancelled" || run.status === "interrupted") {
        // A restart or account switch can continue the run before the relay updates the receipt.
        const { runs } = yield* threads.getThreadRecords(threadId, ["runs"]);
        const [current] = yield* receipt;
        const linked = runs.findLast(
          (candidate) => candidate.threadId === threadId && continuedRunId(candidate) === run.id,
        );
        if (
          linked &&
          !(yield* canContinueQuestion(
            sql,
            threads,
            id,
            threadId,
            !!linked.usageLimitContinuationOfRunId,
          ))
        )
          break;
        if (linked && current?.runId === run.id && current.status === "pending") {
          yield* sql`UPDATE bot_mentions SET run_id = ${linked.id}
            WHERE message_id = ${id} AND run_id = ${run.id} AND status = 'pending'
              AND bot_thread_id = ${threadId}`;
        }
        const next = current?.runId !== run.id ? current?.runId : linked?.id;
        if (next) {
          runId = next;
          continue;
        }
        if (current?.status === "pending") break;
      }
      if (run.status !== "completed") return { status: run.status };
      const { reply } = yield* replyText(threadId, run);
      // An empty final turn also needs to release its slot or start the group's
      // configured retry. A previous notification write may have failed.
      yield* settleReply(id, run);
      const [settled] = yield* receipt;
      const revoked = yield* lostReason(id);
      if (revoked !== null) return gone(revoked);
      if (settled?.runId !== run.id || settled.status !== "done") {
        runId = settled?.runId ?? null;
        continue;
      }
      if (!reply) return gone("The bot finished without a written answer.");
      yield* sql`UPDATE bot_mentions SET wake_lead=0 WHERE message_id=${id}
        AND run_id=${run.id} AND wake_lead=1`;
      return {
        status: run.status,
        reply: reply.slice(0, 8000),
        truncated: reply.length > 8000,
      };
    }
    return { status: "pending" as const };
  }, Effect.mapError(asError));

  const queue = makeGroupQueue(
    sql,
    threads,
    (message, threadId, brief, preparing) =>
      decodeMessage(message).pipe(
        Effect.mapError(() => fail("Check the bot message and request id.")),
        Effect.flatMap((body) => deliver(body, { threadId }, brief, preparing)),
      ),
    (sender, id, budgetMs) =>
      wait(sender, id, budgetMs).pipe(
        Effect.map((outcome) => ("reply" in outcome ? outcome.reply : undefined)),
        Effect.orElseSucceed(() => undefined),
      ),
  );
  const resume = makeGroupResume(sql, threads, chats, digest, lostReason, replyText);
  const drainQuestions = queue.drain().pipe(
    Effect.andThen(lock.withPermits(1)(resume())),
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not check the pending group questions.", { cause }),
    ),
  );
  return {
    activeWork: groups.activeWork,
    runRoutine,
    groups: groups.groups,
    groupFeed: groups.groupFeed,
    openGroup: (...args: Parameters<typeof chats.openGroup>) =>
      lock.withPermits(1)(chats.openGroup(...args)),
    groupForThread: chats.forThread,
    groupMemory,
    memberContext: chats.memberContext,
    groupContext: (input: TurnContextInput) => chats.context(input, queue),
    drainQuestions,
    saveGroup: (input: Parameters<typeof chats.saveGroup>[0]) =>
      lock.withPermits(1)(chats.saveGroup(input)),
    removeGroup: (id: string) => lock.withPermits(1)(chats.removeGroup(id)),
    peers: groups.peers,
    assign,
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
    wait: (bot: Bot, id: MessageId, budgetMs?: number) =>
      wait(bot, id, budgetMs).pipe(
        Effect.tap((outcome) =>
          outcome.status === "completed" && bot.threadId.startsWith("bot-group:")
            ? drainQuestions
            : Effect.void,
        ),
      ),
  };
}
