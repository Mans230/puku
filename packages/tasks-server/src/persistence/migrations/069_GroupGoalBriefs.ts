import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export const GroupGoalBriefsMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Deleting an assignment must not refund a brief's delegation budget.
  yield* sql`CREATE TABLE IF NOT EXISTS bot_group_work (
    task_id TEXT PRIMARY KEY,
    brief_id TEXT NOT NULL REFERENCES bot_dispatches(message_id) ON DELETE CASCADE,
    source_run_id TEXT NOT NULL,
    recipient_id TEXT NOT NULL
  )`;
  yield* sql`CREATE TABLE IF NOT EXISTS bot_group_routines (
    brief_id TEXT PRIMARY KEY REFERENCES bot_dispatches(message_id) ON DELETE CASCADE,
    task_id TEXT NOT NULL,
    runtime_mode TEXT NOT NULL,
    interaction_mode TEXT NOT NULL
  )`;
  yield* sql`CREATE TABLE IF NOT EXISTS bot_group_resumes (
    message_id TEXT PRIMARY KEY,
    brief_id TEXT NOT NULL REFERENCES bot_dispatches(message_id) ON DELETE CASCADE
  )`;
  yield* sql`CREATE INDEX IF NOT EXISTS bot_group_work_brief ON bot_group_work(brief_id)`;
});
