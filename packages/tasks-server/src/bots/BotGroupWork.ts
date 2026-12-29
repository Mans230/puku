import type { MessageId, ProjectId, RunId, ThreadId } from "@t3tools/contracts";
import type { TaskAgentId } from "@t3tools/tasks-contracts/v1";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type { ThreadManagementService } from "../../../../apps/server/src/extensionApi.ts";
import { turnOrigin } from "./BotTurnOrigin.ts";

const WAKE_PREFIX = "message:task-source-wake:";

/**
 * A server report can finish the user's original group request. Require a single
 * verified brief across the whole batch. A follow-up task's own report cannot
 * authorize another round, and a member reply or a notification alone never can.
 */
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
  const rows = yield* sql<{ readonly id: string; readonly runId: RunId }>`
    SELECT DISTINCT t.id, t.source_run_id AS "runId"
    FROM task_agent_runs ar JOIN tasks t ON t.id = ar.task_id
    JOIN bot_task_senders own ON own.id = t.id AND own.bot_thread_id = t.source_thread_id
    JOIN bot_groups g ON g.chat_thread_id = t.source_thread_id AND g.project_id = t.project_id
    JOIN bot_group_members m ON m.group_id = g.id AND m.agent_id = ar.agent_id
    WHERE ar.source_wake_batch_id = ${origin.slice(WAKE_PREFIX.length)} AND ar.completed_at IS NOT NULL
      AND t.source_thread_id = ${threadId} AND t.source_run_id IS NOT NULL
      AND t.audience = 'agent' AND t.created_by = 'agent' AND t.archived_at IS NULL
      AND t.id LIKE 'bot-work:%'`;
  if (rows.length !== tasks.size || rows.some(({ id }) => !tasks.has(id))) return null;
  const runIds = [...new Set(rows.map(({ runId }) => runId))];
  const { runs } = yield* threads.getThreadRecords(threadId, ["runs"], { runIds });
  let brief: MessageId | null = null;
  for (const id of runIds) {
    const run = runs.find((candidate) => candidate.id === id && candidate.threadId === threadId);
    if (!run) return null;
    const parent = yield* turnOrigin(threads, run);
    if (parent.startsWith(WAKE_PREFIX) || (brief !== null && brief !== parent)) return null;
    brief = parent;
  }
  // Both the prompt and the tool path also check the current group's lead and brief receipt.
  return brief;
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
