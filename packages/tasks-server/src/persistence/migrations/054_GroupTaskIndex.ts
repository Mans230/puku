import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export const GroupTaskIndexMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Both the group capacity check and its recent work read by source conversation.
  yield* sql`CREATE INDEX tasks_source_chat ON tasks(source_thread_id, updated_at DESC)
    WHERE source_thread_id IS NOT NULL AND archived_at IS NULL AND audience = 'agent'`;
});
