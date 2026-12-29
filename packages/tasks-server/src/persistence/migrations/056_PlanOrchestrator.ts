import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export const PlanOrchestratorMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE plan_orchestrator_defaults (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    planner_model_json TEXT,
    executor_model_json TEXT,
    approval_mode TEXT NOT NULL DEFAULT 'auto',
    review_after_execution INTEGER NOT NULL DEFAULT 1,
    max_cycles INTEGER NOT NULL DEFAULT 4,
    default_enabled INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL
  )`;
  yield* sql`CREATE TABLE thread_plan_orchestrators (
    thread_id TEXT PRIMARY KEY,
    enabled INTEGER NOT NULL DEFAULT 1,
    planner_model_json TEXT NOT NULL,
    executor_model_json TEXT NOT NULL,
    approval_mode TEXT NOT NULL DEFAULT 'auto',
    review_after_execution INTEGER NOT NULL DEFAULT 1,
    max_cycles INTEGER NOT NULL DEFAULT 4,
    phase TEXT NOT NULL DEFAULT 'idle',
    cycle_count INTEGER NOT NULL DEFAULT 0,
    active_run_id TEXT,
    source_user_message_id TEXT,
    pending_plan TEXT,
    pending_plan_summary TEXT,
    pending_handback_reason TEXT,
    last_plan TEXT,
    last_plan_summary TEXT,
    updated_at TEXT NOT NULL
  )`;
  yield* sql`CREATE INDEX thread_plan_orchestrators_active
    ON thread_plan_orchestrators(phase)
    WHERE enabled = 1 AND phase <> 'idle'`;
});
