import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Schema-Driven Type 2 (SCD Type 2) Shared Memory across all bots and chats.
 * Facts are versioned via valid_from / valid_to / is_current rather than overwritten.
 */
export const SharedMemoryMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE shared_memory_settings (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    enabled INTEGER NOT NULL DEFAULT 1,
    auto_learn INTEGER NOT NULL DEFAULT 1,
    include_ordinary_chats INTEGER NOT NULL DEFAULT 1,
    max_prompt_chars INTEGER NOT NULL DEFAULT 4000,
    last_extracted_at TEXT,
    last_error TEXT,
    updated_at TEXT NOT NULL
  )`;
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
    subject_key TEXT NOT NULL,
    project_id TEXT,
    value TEXT NOT NULL,
    chose_over TEXT,
    reason TEXT,
    owner TEXT NOT NULL DEFAULT 'system' CHECK (owner IN ('user', 'system')),
    locked_by_user INTEGER NOT NULL DEFAULT 0,
    source_bot_id TEXT,
    source_thread_id TEXT,
    version_number INTEGER NOT NULL DEFAULT 1,
    valid_from TEXT NOT NULL,
    valid_to TEXT,
    is_current INTEGER NOT NULL DEFAULT 1,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'superseded', 'deleted'))
  )`;
  yield* sql`CREATE UNIQUE INDEX shared_memory_one_current_active
    ON shared_memory_versions(slot, subject_key, COALESCE(project_id, ''))
    WHERE is_current = 1 AND status = 'active'`;
  yield* sql`CREATE INDEX shared_memory_current_lookup
    ON shared_memory_versions(is_current, status, slot, valid_from DESC)`;
  yield* sql`CREATE INDEX shared_memory_subject_history
    ON shared_memory_versions(slot, subject_key, project_id, version_number DESC)`;
  yield* sql`CREATE TABLE shared_memory_cursors (
    thread_id TEXT PRIMARY KEY,
    last_ordinal INTEGER NOT NULL DEFAULT 0,
    last_completed_at TEXT NOT NULL,
    failures INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL
  )`;
});
