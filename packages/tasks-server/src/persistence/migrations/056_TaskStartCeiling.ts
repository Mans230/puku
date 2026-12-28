import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export const TaskStartCeilingMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // NULL limits nothing: a person or the server made the last change agents react to.
  // Otherwise the caller's run modes as JSON, where 'null' starts no agent.
  yield* sql`ALTER TABLE tasks ADD COLUMN start_ceiling_json TEXT`;
});
