import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export const PlanReadOnlyRunMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE thread_plan_orchestrators ADD COLUMN read_only_run_id TEXT`;
  yield* sql`UPDATE thread_plan_orchestrators SET read_only_run_id = active_run_id
    WHERE enabled = 1 AND phase IN ('planning', 'reviewing')`;
});
