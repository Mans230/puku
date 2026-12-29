import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/** Repair databases that ran 061 before it purged earlier versions of a forgotten subject. */
export const SharedMemoryForgetRepairMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO shared_memory_forgotten (slot, subject_key, project_key, forgotten_at)
    SELECT slot, subject_key, COALESCE(project_id, ''), MAX(COALESCE(valid_to, valid_from))
    FROM shared_memory_versions WHERE status = 'deleted'
    GROUP BY slot, subject_key, COALESCE(project_id, '')
    ON CONFLICT(slot, subject_key, project_key) DO UPDATE SET
      forgotten_at = MAX(forgotten_at, excluded.forgotten_at)`;

  // A surviving deletion row breaks timestamp ties by version. A gap without a marker can
  // also mean a retirement, which keeps its history.
  yield* sql`DELETE FROM shared_memory_versions WHERE id IN (
    SELECT id FROM (
      SELECT v.id, v.valid_from, f.forgotten_at, MAX(v.status = 'deleted') OVER (
        PARTITION BY f.slot, f.subject_key, f.project_key
        ORDER BY v.version_number, v.valid_from, v.id
        ROWS BETWEEN CURRENT ROW AND UNBOUNDED FOLLOWING) AS through_deletion
      FROM shared_memory_versions v JOIN shared_memory_forgotten f
        ON f.slot = v.slot AND f.subject_key = v.subject_key
        AND f.project_key = COALESCE(v.project_id, ''))
    WHERE through_deletion = 1 OR valid_from < forgotten_at)`;
});
