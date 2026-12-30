import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export const MemoryHotPathIndexesMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE INDEX IF NOT EXISTS bot_memories_active_order
    ON bot_memories(agent_id, status, updated_at DESC, id) WHERE deleted_at IS NULL`;
  yield* sql`CREATE INDEX IF NOT EXISTS shared_memory_active_order
    ON shared_memory_versions(project_id, locked_by_user DESC,
      CASE owner WHEN 'user' THEN 0 ELSE 1 END, valid_from DESC) WHERE is_current = 1`;
  yield* sql`CREATE INDEX IF NOT EXISTS shared_memory_version_lookup
    ON shared_memory_versions(slot, subject_key, COALESCE(project_id, ''), version_number DESC)`;
  // A delayed extraction can land after a newer statement. Version dates record write time.
  const columns = yield* sql<{ name: string }>`PRAGMA table_info(shared_memory_versions)`;
  if (!columns.some((column) => column.name === "evidence_at"))
    yield* sql`ALTER TABLE shared_memory_versions ADD COLUMN evidence_at TEXT`;
});
