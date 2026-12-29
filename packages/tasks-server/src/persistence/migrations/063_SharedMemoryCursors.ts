import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export const SharedMemoryCursorsMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Ordinary chats start from their own switch, so using it leaves what bots have pending alone.
  yield* sql`ALTER TABLE shared_memory_settings ADD COLUMN chats_since TEXT NOT NULL DEFAULT ''`;
  yield* sql`ALTER TABLE shared_memory_settings ADD COLUMN chats_revision INTEGER NOT NULL DEFAULT 0`;
  yield* sql`UPDATE shared_memory_settings SET chats_since = auto_extract_since`;
  // Each chat keeps its own error now. One for all was cleared by whichever chat worked next.
  yield* sql`ALTER TABLE shared_memory_settings DROP COLUMN last_error`;

  // The first moment of a chat that may be read. `included` is whether the bot or group that
  // answers in it lets Puku read it, and is empty when none does.
  yield* sql`CREATE TABLE shared_memory_threads (
    thread_id TEXT PRIMARY KEY,
    included INTEGER CHECK (included IN (0, 1)),
    since TEXT NOT NULL DEFAULT '',
    revision INTEGER NOT NULL DEFAULT 0
  )`;
  yield* sql`INSERT INTO shared_memory_threads (thread_id, included)
    SELECT b.thread_id, b.memory_mode = 'upcomputer' AND a.enabled = 1 AND a.archived_at IS NULL
    FROM bots b JOIN task_agents a ON a.id = b.agent_id WHERE true
    ON CONFLICT(thread_id) DO UPDATE SET included = excluded.included`;
  yield* sql`INSERT INTO shared_memory_threads (thread_id, included)
    SELECT g.chat_thread_id, NOT EXISTS (
      SELECT 1 FROM bot_group_members m JOIN bots b ON b.agent_id = m.agent_id
      JOIN shared_memory_threads t ON t.thread_id = b.thread_id
      WHERE m.group_id = g.id AND t.included = 0)
    FROM bot_groups g WHERE g.chat_thread_id IS NOT NULL
    ON CONFLICT(thread_id) DO UPDATE SET included = excluded.included`;

  yield* sql`ALTER TABLE shared_memory_cursors RENAME TO shared_memory_cursors_062`;
  yield* sql`CREATE TABLE shared_memory_cursors (
    thread_id TEXT NOT NULL,
    provider_instance_id TEXT NOT NULL,
    last_ordinal INTEGER NOT NULL DEFAULT 0,
    last_completed_at TEXT NOT NULL DEFAULT '',
    last_message_id TEXT,
    failures INTEGER NOT NULL DEFAULT 0,
    next_attempt_at INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (thread_id, provider_instance_id)
  )`;
  // The old position covered every account. A turn requested earlier can still finish later.
  const [runs] =
    yield* sql`SELECT 1 FROM sqlite_schema WHERE name = 'orchestration_v2_projection_runs'`;
  if (runs)
    yield* sql`INSERT INTO shared_memory_cursors
        (thread_id, provider_instance_id, last_ordinal, last_completed_at, updated_at)
      SELECT DISTINCT c.thread_id, r.provider_instance_id, c.last_ordinal, c.last_completed_at, c.updated_at
      FROM shared_memory_cursors_062 c JOIN orchestration_v2_projection_runs r ON r.thread_id = c.thread_id
      WHERE c.last_completed_at <> '' AND r.provider_instance_id IS NOT NULL`;
  yield* sql`DROP TABLE shared_memory_cursors_062`;
  yield* sql`ALTER TABLE bots ADD COLUMN reviewed_message_id TEXT`;
});
