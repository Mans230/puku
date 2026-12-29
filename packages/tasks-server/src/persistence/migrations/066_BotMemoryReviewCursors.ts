import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export const BotMemoryReviewCursorsMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // The old fields on bots remain the starting position for each account's first review.
  yield* sql`CREATE TABLE bot_memory_review_cursors (
    agent_id TEXT NOT NULL REFERENCES bots(agent_id) ON DELETE CASCADE,
    thread_id TEXT NOT NULL,
    provider_instance_id TEXT NOT NULL,
    reviewed_through TEXT NOT NULL,
    reviewed_ordinal INTEGER NOT NULL,
    reviewed_message_id TEXT,
    review_retry_at INTEGER NOT NULL,
    review_failures INTEGER NOT NULL,
    PRIMARY KEY (agent_id, thread_id, provider_instance_id)
  )`;
});
