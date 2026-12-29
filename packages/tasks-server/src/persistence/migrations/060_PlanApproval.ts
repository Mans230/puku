import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/** Separate from 058, which development databases already ran. */
export const PlanApprovalMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE thread_plan_orchestrators ADD COLUMN pending_approval_id TEXT`;
  yield* sql`ALTER TABLE thread_plan_orchestrators ADD COLUMN active_message_id TEXT`;
  // A plan already waiting needs an id to be approved by.
  yield* sql`UPDATE thread_plan_orchestrators SET pending_approval_id = lower(hex(randomblob(16)))
    WHERE phase = 'awaiting_approval'`;
});
