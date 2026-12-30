import { CommandId, type MessageId, type ModelSelection, ThreadId } from "@t3tools/contracts";
import {
  defaultBotGroupSettings,
  type Bot,
  type BotGroup,
  type TaskAgentId,
  TaskError,
} from "@t3tools/tasks-contracts/v1";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import {
  type ThreadManagementService,
  TurnContextRefusal,
} from "../../../../apps/server/src/extensionApi.ts";
import type { TurnContextInput } from "../../../../apps/server/src/orchestration-v2/TurnContext.ts";
import { broaderRunMode, type RunModes } from "../agents/runModes.ts";
import type { makeBotGroups } from "./BotGroups.ts";
import type { BotService } from "./BotService.ts";
import { isPeerRequest, turnOrigin } from "./BotTurnOrigin.ts";
import { eligibleBrief } from "./BotGroupWork.ts";
import { groupTurnContext } from "./BotContextRecovery.ts";

export const memberRequest = (sql: SqlClient.SqlClient, threadId: ThreadId, origin: MessageId) =>
  sql<{
    brief: MessageId;
    status: string;
  }>`SELECT d.root_message_id AS brief,m.status FROM bot_mentions m
      JOIN bot_group_sessions s ON s.thread_id = m.bot_thread_id AND s.agent_id = m.agent_id
      JOIN bot_groups g ON g.id = s.group_id AND g.chat_thread_id = s.room_thread_id
      JOIN bot_dispatches d ON d.message_id = m.message_id AND d.thread_id = m.bot_thread_id
      JOIN bot_dispatches root ON root.message_id = d.root_message_id AND root.group_id = d.group_id
      JOIN bot_group_members sender ON sender.agent_id = d.sender_id AND sender.group_id = d.group_id
      JOIN bot_group_members chief ON chief.group_id = g.id AND chief.president = 1
      WHERE m.bot_thread_id = ${threadId}
      AND (m.message_id = ${origin} OR m.retry_message_id = ${origin})
      AND d.group_id = g.id AND d.recipient_id = m.agent_id AND root.thread_id = s.room_thread_id
      AND root.sender_id IS NULL AND root.recipient_id = chief.agent_id`;

interface Session {
  readonly agentId: TaskAgentId;
  readonly threadId: ThreadId;
}

const unavailable = () =>
  new TaskError({ message: "This group member's session is no longer available." });
const refused = () =>
  new TurnContextRefusal({
    code: "bot_group_unavailable",
    title: "Group member unavailable",
    message: "Send a new question from the current group conversation.",
  });

// A member needs its own native provider history in each room. Copying a bot's role
// is intentional. Forking its permanent chat would also copy private conversation.
export function makeBotGroupSessions(
  sql: SqlClient.SqlClient,
  groups: ReturnType<typeof makeBotGroups>,
  bots: BotService["Service"],
  threads: ThreadManagementService["Service"],
  uuid: Effect.Effect<string>,
) {
  const forThread = Effect.fn("BotGroupSessions.forThread")(
    function* (threadId: ThreadId) {
      const [session] = yield* sql<{ room: ThreadId; agentId: TaskAgentId }>`
      SELECT s.room_thread_id AS room, s.agent_id AS "agentId" FROM bot_group_sessions s
      JOIN bot_groups g ON g.id = s.group_id AND g.chat_thread_id = s.room_thread_id
      JOIN bot_group_members m ON m.group_id = g.id AND m.agent_id = s.agent_id
      WHERE s.thread_id = ${threadId}`;
      if (!session) return null;
      const group = yield* groups.forThread(session.room);
      if (!group || !group.memberIds.includes(session.agentId)) return null;
      const bot = yield* bots.get(session.agentId);
      if (bot.projectId !== group.projectId || !bot.agent.enabled || bot.agent.archivedAt)
        return null;
      return { group, bot };
    },
    Effect.mapError(() => unavailable()),
  );

  // Serialized with sends, roster edits and resets by BotDispatches.
  const memberChat = Effect.fn("BotGroupSessions.memberChat")(function* (
    group: BotGroup,
    bot: Bot,
    own: RunModes & { readonly modelSelection: ModelSelection },
  ) {
    if (
      !group.threadId ||
      !group.memberIds.includes(bot.agent.id) ||
      bot.projectId !== group.projectId
    )
      return yield* unavailable();
    const [saved] = yield* sql<{ threadId: ThreadId }>`
      SELECT thread_id AS "threadId" FROM bot_group_sessions
      WHERE room_thread_id = ${group.threadId} AND agent_id = ${bot.agent.id}`;
    if (saved) {
      const session = yield* threads.getThreadShell(saved.threadId);
      if (session && !session.archivedAt && !session.deletedAt) {
        if (session.projectId !== group.projectId) return yield* unavailable();
        if (broaderRunMode(session, own) === "runtimeMode")
          yield* threads.dispatch({
            type: "thread.runtime-mode.set",
            commandId: CommandId.make(yield* uuid),
            threadId: saved.threadId,
            runtimeMode: own.runtimeMode,
          });
        if (own.interactionMode === "plan" && session.interactionMode !== "plan")
          yield* threads.dispatch({
            type: "thread.interaction-mode.set",
            commandId: CommandId.make(yield* uuid),
            threadId: saved.threadId,
            interactionMode: "plan",
          });
        return saved.threadId;
      }
      yield* sql`DELETE FROM bot_group_sessions WHERE thread_id = ${saved.threadId}`;
    }
    const threadId = ThreadId.make(`bot-member:${yield* uuid}`);
    yield* threads.dispatch({
      type: "thread.create",
      commandId: CommandId.make(yield* uuid),
      createdBy: "agent",
      creationSource: "server",
      threadId,
      projectId: group.projectId,
      title: `${group.name} · ${bot.agent.name}`,
      modelSelection: own.modelSelection,
      runtimeMode: own.runtimeMode,
      interactionMode: own.interactionMode,
      branch: null,
      worktreePath: null,
      sidebarHidden: true,
    });
    yield* sql`INSERT INTO bot_group_sessions (group_id, room_thread_id, agent_id, thread_id)
      VALUES (${group.id}, ${group.threadId}, ${bot.agent.id}, ${threadId})`.pipe(
      Effect.tapError(() =>
        threads
          .dispatch({
            type: "thread.delete",
            threadId,
            onlyIfUnused: true,
            commandId: CommandId.make(`cleanup:${threadId}`),
          })
          .pipe(Effect.ignore),
      ),
    );
    return threadId;
  });

  const retire = Effect.fn("BotGroupSessions.retire")(function* (
    room: ThreadId,
    erase: boolean,
    keep: ReadonlyArray<TaskAgentId> = [],
  ) {
    const sessions = yield* sql<Session>`SELECT agent_id AS "agentId", thread_id AS "threadId"
      FROM bot_group_sessions WHERE room_thread_id = ${room}`;
    for (const { agentId, threadId } of sessions) {
      if (keep.includes(agentId)) continue;
      const shell = yield* threads.getThreadShell(threadId);
      if (shell && !shell.deletedAt && (erase || !shell.archivedAt))
        yield* threads.dispatch({
          type: erase ? "thread.delete" : "thread.archive",
          threadId,
          commandId: CommandId.make(yield* uuid),
        });
      yield* sql`DELETE FROM bot_group_sessions WHERE thread_id = ${threadId}`;
    }
  });

  // A thread id alone is never permission to speak as a member. The exact question
  // (or a recorded retry) must belong to this member, current room and current lead.
  const memberContext = Effect.fn("BotGroupSessions.memberContext")(
    function* (input: TurnContextInput) {
      const origin = input.run ? yield* turnOrigin(threads, input.run) : input.messageId;
      if (!isPeerRequest(origin)) return yield* refused();
      const current = yield* forThread(input.threadId);
      if (!current || current.group.projectId !== input.projectId || !current.group.threadId)
        return yield* refused();
      const { bot } = current;
      const [receipt] = yield* memberRequest(sql, input.threadId, origin);
      const settings = current.group.settings ?? defaultBotGroupSettings;
      if (
        !receipt ||
        receipt.status !== "pending" ||
        (input.run?.usageLimitContinuationOfRunId && settings.retry !== "backup") ||
        (yield* groups.activeWork(current.group)) > settings.maxConcurrent ||
        !(yield* eligibleBrief(sql, threads, current.group.threadId, receipt.brief))
      )
        return yield* refused();
      const own = yield* threads.getThreadShell(bot.threadId);
      const session = yield* threads.getThreadShell(input.threadId);
      const room = yield* threads.getThreadShell(current.group.threadId);
      if (
        !own ||
        !session ||
        !room ||
        [own, session, room].some(
          (thread) => thread.projectId !== input.projectId || thread.archivedAt || thread.deletedAt,
        ) ||
        broaderRunMode(session, own) ||
        broaderRunMode(session, room) ||
        room.interactionMode === "plan"
      )
        return yield* refused();
      // Reassert who is answering on every handoff without repeating the full instructions.
      const identity = `You are ${bot.agent.name}, ${bot.agent.config.role}.`;
      return groupTurnContext(
        input,
        `<bot_member>
${identity} Speak for yourself in this group. Match the user's tone. Answer a greeting in one friendly line. The recent group messages below are part of this conversation, including messages sent while you were quiet. Check them before saying you don't know. Keep private details out of your answer. Never claim work you have not done.
${bot.agent.config.instructions}
</bot_member>`,
        { readOnly: true, unchanged: `<bot_member>${identity}</bot_member>` },
      );
    },
    Effect.mapError(() => refused()),
  );

  return { memberChat, forThread, retire, memberContext };
}
