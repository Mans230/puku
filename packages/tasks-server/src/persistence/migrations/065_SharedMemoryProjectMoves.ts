import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export const SharedMemoryProjectMovesMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE shared_memory_threads ADD COLUMN project_after_ordinal INTEGER NOT NULL DEFAULT 0`;
  const tables = yield* sql<{ name: string }>`SELECT name FROM sqlite_schema WHERE type = 'table'
    AND name IN ('orchestration_v2_projection_threads', 'orchestration_v2_projection_runs',
      'orchestration_command_receipts')`;
  const has = (name: string) => tables.some((table) => table.name === name);
  if (!has("orchestration_v2_projection_threads") || !has("orchestration_v2_projection_runs"))
    return;

  // Runs have no project id. Bind the old project's last ordinal in the same commit as the move,
  // including queued turns and turns requested in the same millisecond.
  yield* sql`CREATE TRIGGER shared_memory_project_move AFTER UPDATE OF project_id
    ON orchestration_v2_projection_threads WHEN OLD.project_id <> NEW.project_id BEGIN
      INSERT INTO shared_memory_threads (thread_id, project_after_ordinal, revision)
        SELECT NEW.thread_id, COALESCE(MAX(ordinal), 0), 1
        FROM orchestration_v2_projection_runs WHERE thread_id = NEW.thread_id
      ON CONFLICT(thread_id) DO UPDATE SET project_after_ordinal = excluded.project_after_ordinal,
        revision = revision + 1;
    END`;

  // For earlier moves the command receipt survives even when the event log was pruned.
  if (has("orchestration_command_receipts"))
    yield* sql`INSERT INTO shared_memory_threads (thread_id, project_after_ordinal)
      SELECT r.thread_id, MAX(r.ordinal) FROM (
        SELECT aggregate_id, MAX(accepted_at) AS moved_at FROM orchestration_command_receipts
        WHERE aggregate_kind = 'thread' AND status = 'accepted'
          AND command_type IN ('thread.project.move', 'thread.workspace.move', 'thread.project.adopt-folder')
        GROUP BY aggregate_id
      ) c JOIN orchestration_v2_projection_runs r
        ON r.thread_id = c.aggregate_id AND r.requested_at <= c.moved_at
      GROUP BY r.thread_id
      ON CONFLICT(thread_id) DO UPDATE SET project_after_ordinal = excluded.project_after_ordinal`;
});
