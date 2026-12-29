import {
  CommandId,
  MessageId,
  ThreadId,
  type OrchestrationV2Run,
  type ProjectId,
  type ModelSelection,
} from "@t3tools/contracts";
import { BotGroupSettings, TaskAgentId } from "@t3tools/tasks-contracts/v1";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import type {
  ProviderRegistry,
  ThreadManagementService,
} from "../../../../apps/server/src/extensionApi.ts";
import { broaderRunMode } from "../agents/runModes.ts";
import { fallbackSelections } from "./BotAccountFallback.ts";
import type { BotService } from "./BotService.ts";

const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(BotGroupSettings));

/**
 * A retry is the same read-only question with a new run, never a repeated task or user turn.
 * The original receipt stays live. A deterministic command lets crash recovery retry a send
 * that stopped between accepting the message and recording its new run id.
 */
export function makeGroupRetry(
  sql: SqlClient.SqlClient,
  bots: BotService["Service"],
  threads: ThreadManagementService["Service"],
  providers: ProviderRegistry["Service"],
) {
  return Effect.fn("BotGroupRetry.question")(
    function* (
      row: {
        readonly messageId: string;
        readonly agentId: string;
        readonly originThreadId: string;
        readonly retryMessageId: MessageId | null;
      },
      run: OrchestrationV2Run,
    ) {
      if (run.status !== "failed" && run.status !== "completed") return false;
      const [group] = yield* sql<{
        readonly id: string;
        readonly settings: string;
        readonly threadId: ThreadId;
        readonly projectId: ProjectId;
        readonly lead: TaskAgentId;
        readonly memberSession: number;
      }>`SELECT g.id, g.settings_json AS settings, g.chat_thread_id AS "threadId",
      g.project_id AS "projectId", l.agent_id AS lead,
      EXISTS (SELECT 1 FROM bot_group_sessions s WHERE s.thread_id = d.thread_id
        AND s.room_thread_id = g.chat_thread_id AND s.agent_id = d.recipient_id
        AND s.group_id = g.id) AS "memberSession"
      FROM bot_dispatches d JOIN bot_dispatches r ON r.message_id = d.root_message_id
      JOIN bot_groups g ON g.id = d.group_id AND g.chat_thread_id = r.thread_id AND g.project_id = d.project_id
      JOIN bot_group_members l ON l.group_id = g.id AND l.president = 1 AND l.agent_id = r.recipient_id
      WHERE d.message_id = ${row.messageId} AND d.thread_id = ${run.threadId}
      AND g.settings_json IS NOT NULL`;
      if (!group) return false;
      const policy = (yield* decode(group.settings)).retry;
      if (policy === "wait") return false;
      const original = MessageId.make(row.messageId);
      const question = (yield* threads.getMessagesById(run.threadId, [original])).get(original);
      if (!question) return false;
      const member = yield* bots.get(TaskAgentId.make(row.agentId));
      const lead = yield* bots.get(group.lead);
      if (
        [member, lead].some(
          (bot) => !bot.agent.enabled || bot.agent.archivedAt || bot.projectId !== group.projectId,
        ) ||
        (!group.memberSession && member.threadId !== run.threadId)
      )
        return false;
      const { thread: room } = yield* threads.getThreadRecords(group.threadId, []);
      const { thread: recipient } = yield* threads.getThreadRecords(run.threadId, []);
      const own = group.memberSession
        ? (yield* threads.getThreadRecords(member.threadId, [])).thread
        : recipient;
      const { thread: sender } = yield* threads.getThreadRecords(
        ThreadId.make(row.originThreadId),
        [],
      );
      if (
        [room, sender, recipient, own].some(
          (thread) => thread.projectId !== group.projectId || thread.archivedAt || thread.deletedAt,
        ) ||
        room.interactionMode === "plan" ||
        sender.interactionMode === "plan" ||
        broaderRunMode(recipient, own) ||
        broaderRunMode(recipient, room) ||
        broaderRunMode(recipient, sender)
      )
        return false;
      const previous = Number(/^bot-peer:retry:(\d+):/u.exec(row.retryMessageId ?? "")?.[1] ?? 0);
      // A prepared retry may be missing its command receipt after a crash. Reuse its id.
      const attempt =
        previous && row.retryMessageId !== run.userMessageId ? previous : previous + 1;
      if (attempt > 4) return false;
      const suffix = original.slice("bot-peer:".length);
      if (attempt === 4 && policy === "lead") {
        const id = `bot-peer:lead:${suffix}`;
        const quote = question.text.replace(/^[^\n]*\n\n/u, "").replace(/^/gmu, "> ");
        yield* threads.sendToThread({
          threadId: group.threadId,
          projectId: group.projectId,
          senderThreadId: run.threadId,
          commandId: CommandId.make(id),
          messageId: MessageId.make(id),
          createdBy: "agent",
          creationSource: "server",
          mode: "queue",
          attachments: [],
          text: `${member.agent.name} didn't reply. Please answer as the group's Chief bot.\n\n${quote}`,
        });
        return false;
      }
      let backup: ModelSelection | undefined;
      if (attempt === 4) {
        const candidates = fallbackSelections({
          providers: yield* providers.getProviders,
          selection: run.modelSelection,
          runtimeMode: recipient.runtimeMode,
          tried: new Set([run.providerInstanceId]),
          nowMs: DateTime.toEpochMillis(yield* DateTime.now),
        });
        for (const candidate of candidates) {
          if (
            yield* threads.isProviderInstanceEnabledForProject({
              projectId: group.projectId,
              instanceId: candidate.selection.instanceId,
            })
          ) {
            backup = candidate.selection;
            break;
          }
        }
        if (!backup) return false;
      }
      const id = MessageId.make(`bot-peer:retry:${attempt}:${suffix}`);
      const changed = yield* sql`UPDATE bot_mentions SET retry_message_id = ${id}
      WHERE message_id = ${original} AND status = 'pending' AND (run_id = ${run.id} OR run_id IS NULL)
      AND EXISTS (SELECT 1 FROM bot_groups g JOIN bot_group_members m ON m.group_id = g.id
        WHERE g.chat_thread_id = ${room.id} AND g.settings_json = ${group.settings}
        AND m.agent_id = ${row.agentId}) RETURNING message_id`;
      if (!changed.length) return false;
      const sent = yield* threads.sendToThread({
        projectId: group.projectId,
        threadId: run.threadId,
        senderThreadId: ThreadId.make(row.originThreadId),
        messageId: id,
        commandId: CommandId.make(id),
        text: question.text,
        attachments: [],
        modelSelection: backup ?? run.modelSelection,
        createdBy: "agent",
        creationSource: "server",
        mode: "queue",
      });
      yield* sql`UPDATE bot_mentions SET run_id = ${sent.run.id}
      WHERE message_id = ${original} AND retry_message_id = ${id} AND status = 'pending'`;
      return true;
    },
    Effect.catch((cause) =>
      Effect.logWarning("Could not retry the group question", { cause }).pipe(Effect.as(false)),
    ),
  );
}
