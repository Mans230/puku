import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/** Separate from 059, which development databases already ran. */
export const SharedMemoryHardeningMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const now = DateTime.formatIso(yield* DateTime.now);

  // Chats from before this point are only read when the person asks to learn from them.
  yield* sql`ALTER TABLE shared_memory_settings ADD COLUMN auto_extract_since TEXT NOT NULL DEFAULT ''`;
  yield* sql`ALTER TABLE shared_memory_settings ADD COLUMN revision INTEGER NOT NULL DEFAULT 0`;
  yield* sql`UPDATE shared_memory_settings SET auto_extract_since = ${now}`;
  yield* sql`ALTER TABLE shared_memory_cursors ADD COLUMN next_attempt_at INTEGER NOT NULL DEFAULT 0`;

  // Survives the facts it names, so a chat read before the person forgot one cannot restore it.
  yield* sql`CREATE TABLE shared_memory_forgotten (
    slot TEXT NOT NULL,
    subject_key TEXT NOT NULL,
    project_key TEXT NOT NULL,
    forgotten_at TEXT NOT NULL,
    PRIMARY KEY (slot, subject_key, project_key)
  )`;

  // Forgetting used to mark one version and keep the older ones readable. Finish those requests:
  // every version up to the last deleted one goes, and what was saved again after it stays.
  yield* sql`INSERT INTO shared_memory_forgotten (slot, subject_key, project_key, forgotten_at)
    SELECT slot, subject_key, COALESCE(project_id, ''), MAX(COALESCE(valid_to, valid_from))
    FROM shared_memory_versions WHERE status = 'deleted'
    GROUP BY slot, subject_key, COALESCE(project_id, '')`;
  yield* sql`DELETE FROM shared_memory_versions WHERE id IN (
    SELECT id FROM (
      SELECT id, MAX(status = 'deleted') OVER (
        PARTITION BY slot, subject_key, COALESCE(project_id, '')
        ORDER BY version_number, valid_from, id
        ROWS BETWEEN CURRENT ROW AND UNBOUNDED FOLLOWING) AS forgotten
      FROM shared_memory_versions)
    WHERE forgotten = 1)`;

  yield* sql`DROP INDEX shared_memory_one_current_active`;
  yield* sql`DROP INDEX shared_memory_current_lookup`;
  yield* sql`DROP INDEX shared_memory_subject_history`;
  yield* sql`ALTER TABLE shared_memory_versions RENAME TO shared_memory_versions_059`;
  yield* sql`CREATE TABLE shared_memory_versions (
    id TEXT PRIMARY KEY,
    slot TEXT NOT NULL CHECK (slot IN (
      'design_taste',
      'skills_and_workflows',
      'choices_and_tradeoffs',
      'loves_and_dislikes',
      'interests_and_projects',
      'actions_and_milestones',
      'guardrails',
      'quirks'
    )),
    subject_key TEXT NOT NULL CHECK (subject_key <> ''),
    project_id TEXT,
    value TEXT NOT NULL,
    chose_over TEXT,
    reason TEXT,
    owner TEXT NOT NULL DEFAULT 'system' CHECK (owner IN ('user', 'system')),
    locked_by_user INTEGER NOT NULL DEFAULT 0 CHECK (locked_by_user IN (0, 1)),
    source_bot_id TEXT,
    source_thread_id TEXT,
    version_number INTEGER NOT NULL CHECK (version_number >= 1),
    valid_from TEXT NOT NULL,
    valid_to TEXT,
    is_current INTEGER NOT NULL,
    status TEXT NOT NULL,
    superseded_by TEXT REFERENCES shared_memory_versions(id) DEFERRABLE INITIALLY DEFERRED,
    retirement_reason TEXT,
    CHECK (valid_to IS NULL OR valid_to >= valid_from),
    CHECK (
      (status = 'active' AND is_current = 1 AND valid_to IS NULL
        AND superseded_by IS NULL AND retirement_reason IS NULL)
      OR (status = 'superseded' AND is_current = 0 AND valid_to IS NOT NULL)
    )
  )`;
  // A replacement closed the old version and opened the next in the same instant. A retired
  // fact that was saved again later has a gap, so it gets no successor.
  yield* sql`INSERT INTO shared_memory_versions (
      id, slot, subject_key, project_id, value, chose_over, reason, owner, locked_by_user,
      source_bot_id, source_thread_id, version_number, valid_from, valid_to, is_current, status,
      superseded_by)
    SELECT id, slot, subject_key, project_id, value, chose_over, reason, owner,
      locked_by_user <> 0, source_bot_id, source_thread_id, position, valid_from,
      CASE WHEN current THEN NULL ELSE MAX(valid_from, COALESCE(valid_to, valid_from)) END,
      current, CASE WHEN current THEN 'active' ELSE 'superseded' END,
      CASE WHEN NOT current AND next_from = valid_to THEN next_id END
    FROM (
      SELECT *, is_current = 1 AND status = 'active' AS current,
        ROW_NUMBER() OVER subject AS position,
        LEAD(id) OVER subject AS next_id,
        LEAD(valid_from) OVER subject AS next_from
      FROM shared_memory_versions_059
      WHERE subject_key <> ''
      WINDOW subject AS (PARTITION BY slot, subject_key, COALESCE(project_id, '')
        ORDER BY version_number, valid_from, id)
    )`;
  yield* sql`DROP TABLE shared_memory_versions_059`;
  yield* sql`CREATE UNIQUE INDEX shared_memory_one_current_active
    ON shared_memory_versions(slot, subject_key, COALESCE(project_id, ''))
    WHERE is_current = 1`;
  yield* sql`CREATE UNIQUE INDEX shared_memory_version_identity
    ON shared_memory_versions(slot, subject_key, COALESCE(project_id, ''), version_number)`;
  yield* sql`CREATE INDEX shared_memory_current_lookup
    ON shared_memory_versions(is_current, slot, valid_from DESC)`;
  yield* sql`CREATE INDEX shared_memory_successor ON shared_memory_versions(superseded_by)
    WHERE superseded_by IS NOT NULL`;
});
