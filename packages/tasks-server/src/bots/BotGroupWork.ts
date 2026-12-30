import type { MessageId, ProjectId, RunId, ThreadId } from "@t3tools/contracts";
import {
  BotGroupSettings,
  defaultBotGroupSettings,
  type BotGroup,
  type TaskAgentId,
} from "@t3tools/tasks-contracts/v1";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import type { ThreadManagementService } from "../../../../apps/server/src/extensionApi.ts";
import { broaderRunMode, type RunModes } from "../agents/runModes.ts";
import { continuationChain, continuedRunId, turnOrigin } from "./BotTurnOrigin.ts";

const WAKE_PREFIX = "message:task-source-wake:";

/** A report may only continue one server-verified brief, even for a batch. */
export const groupTaskBrief = Effect.fn("BotGroupWork.groupTaskBrief")(function* (
  sql: SqlClient.SqlClient,
  threads: ThreadManagementService["Service"],
  threadId: ThreadId,
  origin: MessageId,
) {
  if (!threadId.startsWith("bot-group:") || !origin.startsWith(WAKE_PREFIX)) return null;
  const wake = (yield* threads.getMessagesById(threadId, [origin])).get(origin);
  const source = wake?.notification?.source;
  if (
    wake?.creationSource !== "server" ||
    wake.createdBy !== "agent" ||
    source?.kind !== "task_agent_run" ||
    !source.tasks.length
  )
    return null;
  const tasks = new Set(source.tasks.map(({ id }) => id));
  const rows = yield* sql<{
    readonly id: string;
    readonly runId: RunId;
    readonly brief: MessageId | null;
  }>`
    SELECT DISTINCT t.id, t.source_run_id AS "runId", w.brief_id AS brief
    FROM task_agent_runs ar JOIN tasks t ON t.id = ar.task_id
    LEFT JOIN bot_group_work w ON w.task_id = t.id
    JOIN bot_task_senders own ON own.id = t.id AND own.bot_thread_id = t.source_thread_id
    JOIN bot_groups g ON g.chat_thread_id = t.source_thread_id AND g.project_id = t.project_id
    JOIN bot_group_members m ON m.group_id = g.id AND m.agent_id = ar.agent_id
    WHERE ar.source_wake_batch_id = ${origin.slice(WAKE_PREFIX.length)} AND ar.completed_at IS NOT NULL
      AND t.source_thread_id = ${threadId} AND t.source_run_id IS NOT NULL
      AND (w.task_id IS NULL OR (w.source_run_id = t.source_run_id AND w.recipient_id = ar.agent_id))
      AND t.audience = 'agent' AND t.created_by = 'agent' AND t.archived_at IS NULL
      AND t.id LIKE 'bot-work:%'`;
  if (rows.length !== tasks.size || rows.some(({ id }) => !tasks.has(id))) return null;
  const roots = new Set(rows.flatMap((row) => (row.brief ? [row.brief] : [])));
  // Older assignments predate the durable link. Only a direct initial turn is provable.
  const runIds = [...new Set(rows.flatMap((row) => (row.brief ? [] : [row.runId])))];
  if (runIds.length) {
    const { runs } = yield* threads.getThreadRecords(threadId, ["runs"], { runIds });
    for (const id of runIds) {
      const run = runs.find((candidate) => candidate.id === id && candidate.threadId === threadId);
      if (!run) return null;
      const parent = yield* turnOrigin(threads, run);
      if (parent.startsWith(WAKE_PREFIX)) return null;
      roots.add(parent);
    }
  }
  return roots.size === 1 ? [...roots][0]! : null;
});

/** A newer human turn supersedes the request even if a report follows it.
 * A restart linked to an interrupted run still answers the same request. */
export const eligibleBrief = Effect.fn("BotGroupWork.eligibleBrief")(function* (
  sql: SqlClient.SqlClient,
  threads: ThreadManagementService["Service"],
  threadId: ThreadId,
  brief: MessageId,
  preparing = false,
) {
  const { thread, runs } = yield* threads.getThreadRecords(threadId, ["runs"]);
  if (thread.archivedAt || thread.deletedAt || thread.interactionMode === "plan") return false;
  if (brief.startsWith("scheduled-task-message:")) {
    // A report can arrive after permissions change. Both the original ceiling
    // and the live routine must still authorize this room.
    const [saved] = yield* sql<RunModes & { taskId: string }>`SELECT task_id AS "taskId",
      runtime_mode AS "runtimeMode", interaction_mode AS "interactionMode"
      FROM bot_group_routines WHERE brief_id=${brief}`;
    if (!saved || broaderRunMode(thread, saved)) return false;
    const [current] =
      yield* sql<RunModes>`SELECT runtime_mode AS "runtimeMode",interaction_mode AS "interactionMode"
      FROM scheduled_tasks WHERE task_id=${saved.taskId} AND project_id=${thread.projectId} AND thread_id=${threadId}`;
    if (!current || broaderRunMode(thread, current)) return false;
  }
  const room = runs.filter((run) => run.threadId === threadId);
  const first = room.find((run) => run.userMessageId === brief);
  if (!first && preparing) return true;
  const later = room.filter(
    (run) =>
      run.userMessageId !== brief &&
      (!first || run.ordinal > first.ordinal) &&
      !continuedRunId(run),
  );
  if (later.length) {
    const messages = yield* threads.getMessagesById(
      threadId,
      later.map((run) => run.userMessageId),
    );
    if (
      later.some((run) => {
        const message = messages.get(run.userMessageId);
        return message?.createdBy === "user" && !message.notification && !message.scheduledTaskId;
      })
    )
      return false;
  }
  for (const run of room) {
    if (!["cancelled", "interrupted", "rolled_back"].includes(run.status)) continue;
    const origin = continuationChain(run, room).at(-1)?.userMessageId;
    if (!origin) continue;
    if (origin !== brief) {
      if (origin.startsWith(WAKE_PREFIX)) {
        if (
          !first ||
          run.ordinal <= first.ordinal ||
          (yield* groupTaskBrief(sql, threads, threadId, origin)) !== brief
        )
          continue;
      } else if (
        !origin.startsWith("bot-peer:resume:") ||
        !(yield* sql`SELECT 1 FROM bot_group_resumes WHERE message_id=${origin} AND brief_id=${brief}`)
          .length
      )
        continue;
    }
    if (run.status !== "interrupted" || !room.some((next) => continuedRunId(next) === run.id))
      return false;
  }
  return true;
});

export const countGroupWork = Effect.fn("BotGroupWork.countGroupWork")(function* (
  sql: SqlClient.SqlClient,
  group: Pick<BotGroup, "id" | "threadId">,
  includeUnreported = false,
) {
  if (!group.threadId) return 0;
  const [active] = yield* sql<{ readonly n: number }>`
      SELECT (
        SELECT COUNT(*) FROM bot_dispatches d JOIN bot_mentions m ON m.message_id = d.message_id
        JOIN bot_dispatches r ON r.message_id = d.root_message_id
        WHERE d.group_id = ${group.id} AND r.thread_id = ${group.threadId} AND m.status = 'pending'
      ) + (
        SELECT COUNT(*) FROM tasks t WHERE (
          t.root_thread_id = ${group.threadId} OR
          (t.root_thread_id IS NULL AND t.source_thread_id = ${group.threadId})
        ) AND t.parent_task_id IS NULL AND t.archived_at IS NULL AND (
          EXISTS (SELECT 1 FROM task_agent_runs ar WHERE ar.task_id = t.id
            AND (ar.completed_at IS NULL ${includeUnreported ? sql`OR ar.source_wake_at IS NULL` : sql``}))
          OR (t.audience = 'agent' AND t.status = 'To Do'
            AND NOT EXISTS (SELECT 1 FROM task_agent_runs ar WHERE ar.task_id = t.id))
        )
      ) ${
        includeUnreported
          ? sql`+ (SELECT COUNT(*) FROM bot_group_addresses q
          JOIN bot_dispatches r ON r.message_id=q.brief_id
          WHERE r.group_id=${group.id} AND r.thread_id=${group.threadId} AND q.state='queued')`
          : sql``
      } AS n`;
  return active?.n ?? 0;
});

const decodeSettings = Schema.decodeUnknownEffect(Schema.fromJsonString(BotGroupSettings));

/** Recovery can race the live relay or a wait. A pending question already
 * owns one slot, but reopening a settled question needs a fresh slot. */
export const canContinueQuestion = Effect.fn("BotGroupWork.canContinueQuestion")(function* (
  sql: SqlClient.SqlClient,
  threads: ThreadManagementService["Service"],
  messageId: string,
  threadId: ThreadId,
  switchingAccount: boolean,
) {
  if (!threadId.startsWith("bot-member:")) return true;
  const [row] = yield* sql<{
    id: string;
    threadId: ThreadId;
    brief: MessageId;
    settings: string | null;
    status: string;
  }>`
    SELECT g.id,g.chat_thread_id AS "threadId",r.message_id AS brief,g.settings_json AS settings,m.status
    FROM bot_mentions m JOIN bot_dispatches d USING(message_id)
    JOIN bot_dispatches r ON r.message_id=d.root_message_id
    JOIN bot_groups g ON g.id=d.group_id AND g.chat_thread_id=r.thread_id
    JOIN bot_group_members member ON member.agent_id=m.agent_id AND member.group_id=g.id
    JOIN bot_group_members lead ON lead.agent_id=r.recipient_id AND lead.group_id=g.id AND lead.president=1
    WHERE m.bot_thread_id=${threadId} AND m.message_id=${messageId}`;
  if (!row) return false;
  const settings = row.settings ? yield* decodeSettings(row.settings) : defaultBotGroupSettings;
  if (switchingAccount && settings.retry !== "backup") return false;
  if (
    (yield* countGroupWork(sql, row)) + (row.status === "pending" ? 0 : 1) >
    settings.maxConcurrent
  )
    return false;
  return yield* eligibleBrief(sql, threads, row.threadId, row.brief);
});

export interface GroupWork {
  readonly id: string;
  readonly owner: TaskAgentId;
  readonly title: string;
  readonly status: string;
  readonly run: string;
  readonly updatedAt: string;
  readonly result: string | null;
}

/** Workers run separately from chat. Share only this conversation's assignments,
 * and only the addressee's own work when answering a question. */
export const recentGroupWork = (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  projectId: ProjectId,
  member?: string,
) => sql<GroupWork>`
  SELECT t.id, m.agent_id AS owner, substr(t.title, 1, 120) AS title, t.status,
    COALESCE(r.status, 'not started') AS run, t.updated_at AS "updatedAt",
    CASE WHEN r.status = 'completed' AND json_type(e.payload_json, '$.summary') = 'text'
      THEN substr(json_extract(e.payload_json, '$.summary'), 1, 500) ||
        CASE WHEN length(json_extract(e.payload_json, '$.summary')) > 500 THEN '…' ELSE '' END
    END AS result
  FROM tasks t JOIN bot_groups g ON g.chat_thread_id = t.source_thread_id AND g.project_id = t.project_id
  LEFT JOIN task_agent_runs r ON r.id = (
    SELECT id FROM task_agent_runs WHERE task_id = t.id ORDER BY started_at DESC, id DESC LIMIT 1
  )
  LEFT JOIN task_events e ON e.id = r.id || ':task-agent-result'
    AND e.task_id = t.id AND e.kind = 'task.agent-result'
    AND json_extract(e.payload_json, '$.source') = 'task_agent_result'
    AND json_extract(e.payload_json, '$.agentRunId') = r.id
    AND json_extract(e.payload_json, '$.agentId') = r.agent_id
    AND json_extract(e.payload_json, '$.threadId') = r.thread_id
  JOIN bot_group_members m ON m.group_id = g.id AND m.agent_id = COALESCE(
    r.agent_id, json_extract(t.metadata_json, '$.targetAgentId')
  )
  WHERE t.source_thread_id = ${threadId} AND t.project_id = ${projectId}
    AND t.archived_at IS NULL AND t.audience = 'agent'
    AND (t.id LIKE 'bot-work:%' OR r.id IS NOT NULL)
    ${member ? sql`AND m.agent_id = ${member}` : sql``}
  ORDER BY (r.completed_at IS NULL AND (r.id IS NOT NULL OR t.status = 'To Do')) DESC,
    t.updated_at DESC, t.id LIMIT ${member ? 3 : 8}`;
