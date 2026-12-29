import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export const GroupQuestionsMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Only older tasks without a recorded root use their report destination for group capacity.
  yield* sql`CREATE INDEX tasks_group_legacy_origin ON tasks(source_thread_id)
    WHERE root_thread_id IS NULL AND source_thread_id IS NOT NULL AND parent_task_id IS NULL AND archived_at IS NULL`;
  // Keep the original roster order and request ids, never a second copy of the user's message.
  yield* sql`CREATE TABLE bot_group_addresses (
    brief_id TEXT NOT NULL REFERENCES bot_dispatches(message_id) ON DELETE CASCADE,
    recipient_id TEXT NOT NULL,
    position INTEGER NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('queued','sent','failed')),
    reason TEXT,
    PRIMARY KEY (brief_id,recipient_id)
  )`;
  yield* sql`CREATE INDEX bot_group_address_due ON bot_group_addresses(brief_id,position)
    WHERE state='queued'`;
  // A slow reply can resume its lead until a successful wait or wake consumes it.
  yield* sql`ALTER TABLE bot_mentions ADD COLUMN wake_lead INTEGER NOT NULL DEFAULT 0`;
  yield* sql`CREATE INDEX bot_group_wake_due ON bot_mentions(message_id) WHERE wake_lead=1`;
});
