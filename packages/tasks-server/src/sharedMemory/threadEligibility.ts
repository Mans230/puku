import type { ProjectId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

/**
 * What a thread is to shared memory. Only `chat`, `bot` and `group` are conversations a person
 * holds. The rest are work an agent started, which neither reads nor writes shared memory.
 */
export type SharedMemoryThreadKind = "chat" | "bot" | "group" | "task-run" | "child" | "workflow";

export interface SharedMemoryThreadRow {
  readonly threadId: ThreadId;
  readonly kind: SharedMemoryThreadKind;
  readonly botId: string | null;
}

/** Whether Puku keeps this bot's memory. A bot whose agent keeps its own is left out. */
const managedBot = (sql: SqlClient.SqlClient, alias: string) => sql`EXISTS (
  SELECT 1 FROM task_agents a
  WHERE a.id = ${sql(alias)}.agent_id AND a.enabled = 1 AND a.archived_at IS NULL
    AND ${sql(alias)}.memory_mode = 'upcomputer')`;

/** One member that is left out leaves out the group, because the room's answers reach it. */
const managedGroup = (sql: SqlClient.SqlClient, alias: string) => sql`NOT EXISTS (
  SELECT 1 FROM bot_group_members member JOIN bots mb ON mb.agent_id = member.agent_id
  WHERE member.group_id = ${sql(alias)}.id AND NOT ${managedBot(sql, "mb")})`;

/**
 * The one definition of who may use shared memory, so prompts, tools and learning cannot disagree.
 * A fork is a chat when a person made it, and work of the agent that made it otherwise. Nothing
 * before `since` may be read, and automatic learning starts at `auto_since`. `revision` changes
 * with every choice that includes or excludes the chat.
 */
export const sharedMemoryThreads = (sql: SqlClient.SqlClient) => {
  const field = (path: string) => sql`json_extract(t.payload_json, ${path})`;
  return sql`SELECT c.*, COALESCE(seen.since, '') AS since,
      COALESCE(seen.project_after_ordinal, 0) AS project_after_ordinal,
      MAX(s.auto_extract_since, COALESCE(seen.since, ''),
        CASE c.kind WHEN 'chat' THEN s.chats_since ELSE '' END) AS auto_since,
      COALESCE(seen.revision, 0) || '/' ||
        CASE c.kind WHEN 'chat' THEN s.chats_revision ELSE '' END AS revision
    FROM (SELECT t.thread_id, t.project_id, t.archived_at, t.payload_json, b.agent_id AS bot_id,
        CASE
          WHEN ${field("$.lineage.workflowStep")} = 1 OR ${field("$.workflowRun")} IS NOT NULL
            THEN 'workflow'
          WHEN ${field("$.lineage.relationshipToParent")} = 'subagent'
            OR (${field("$.lineage.relationshipToParent")} = 'fork'
              AND ${field("$.createdBy")} IS NOT 'user')
            OR ${field("$.lineage.sideChat")} = 1
            OR ${field("$.delegatedFrom")} IS NOT NULL
            OR ${field("$.parentThreadId")} IS NOT NULL
            OR (${field("$.lineage.parentThreadId")} IS NOT NULL
              AND ${field("$.lineage.relationshipToParent")} IS NOT 'fork')
            OR t.thread_id GLOB 'bot-member:*'
            OR t.thread_id GLOB 'bot-ext:*'
            THEN 'child'
          WHEN b.agent_id IS NOT NULL THEN 'bot'
          WHEN EXISTS (SELECT 1 FROM task_agent_runs run WHERE run.thread_id = t.thread_id)
            OR ${field("$.sidebarHidden")} = 1
            THEN 'task-run'
          WHEN t.thread_id GLOB 'bot-group:*' THEN 'group'
          ELSE 'chat'
        END AS kind
      FROM orchestration_v2_projection_threads t
      LEFT JOIN bots b ON b.thread_id = t.thread_id
      WHERE t.deleted_at IS NULL) c
    JOIN shared_memory_settings s ON s.id = 1
    LEFT JOIN shared_memory_threads seen ON seen.thread_id = c.thread_id
    WHERE CASE c.kind
      WHEN 'chat' THEN s.include_ordinary_chats
      WHEN 'bot' THEN EXISTS (
        SELECT 1 FROM bots b WHERE b.agent_id = c.bot_id AND ${managedBot(sql, "b")})
      WHEN 'group' THEN EXISTS (
        SELECT 1 FROM bot_groups g WHERE g.chat_thread_id = c.thread_id AND ${managedGroup(sql, "g")})
      ELSE 0
    END`;
};

// Member sessions inherit read access only. They are never sources for automatic learning.
export const sharedMemoryMember = (sql: SqlClient.SqlClient, threadId: ThreadId) =>
  sql<{
    botId: string;
    projectId: ProjectId;
  }>`SELECT s.agent_id AS "botId", g.project_id AS "projectId"
    FROM bot_group_sessions s
    JOIN bot_groups g ON g.id = s.group_id AND g.chat_thread_id = s.room_thread_id
    JOIN bot_group_members m ON m.group_id = g.id AND m.agent_id = s.agent_id
    JOIN bots b ON b.agent_id = m.agent_id AND b.project_id = g.project_id
    JOIN (${sharedMemoryThreads(sql)}) room ON room.thread_id = s.room_thread_id
      AND room.kind = 'group' AND room.project_id = g.project_id AND room.archived_at IS NULL
    JOIN orchestration_v2_projection_threads t ON t.thread_id = s.thread_id
      AND t.project_id = g.project_id AND t.deleted_at IS NULL AND t.archived_at IS NULL
    JOIN orchestration_v2_projection_threads own ON own.thread_id = b.thread_id
      AND own.project_id = g.project_id AND own.deleted_at IS NULL AND own.archived_at IS NULL
    WHERE s.thread_id = ${threadId} AND json_extract(t.payload_json, '$.sidebarHidden') = 1
      AND json_extract(t.payload_json, '$.lineage.parentThreadId') IS NULL`;

/**
 * Notes which bot and group chats may be read now. One that was left out until this moment is
 * read from here on only, because what was said in it before was never meant for shared memory.
 *
 * Run it in the transaction that changes a bot or a group. Each sweep runs it too, for changes
 * made elsewhere.
 */
export const recordParticipation = Effect.fn("SharedMemory.recordParticipation")(function* (
  sql: SqlClient.SqlClient,
) {
  const now = DateTime.formatIso(yield* DateTime.now);
  // An ordinary chat a person turns into a bot was read already, unless ordinary chats were off.
  yield* sql`INSERT INTO shared_memory_threads (thread_id, included, since)
    SELECT thread_id, included, CASE WHEN included = 1 THEN COALESCE((
      SELECT CASE WHEN s.include_ordinary_chats = 1 THEN s.chats_since ELSE ${now} END
      FROM shared_memory_settings s), '') ELSE '' END
    FROM (
      SELECT b.thread_id, ${managedBot(sql, "b")} AS included FROM bots b
      UNION ALL
      SELECT g.chat_thread_id, ${managedGroup(sql, "g")} FROM bot_groups g
      WHERE g.chat_thread_id IS NOT NULL
      UNION ALL
      SELECT t.thread_id, NULL FROM shared_memory_threads t WHERE t.included IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM bots b WHERE b.thread_id = t.thread_id)
        AND NOT EXISTS (SELECT 1 FROM bot_groups g WHERE g.chat_thread_id = t.thread_id))
    WHERE true
    ON CONFLICT(thread_id) DO UPDATE SET included = excluded.included, revision = revision + 1,
      since = CASE WHEN included = 0 THEN ${now} ELSE MAX(since, excluded.since) END
    WHERE included IS NOT excluded.included`;
});
