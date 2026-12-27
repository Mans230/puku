import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export const BotGroupChatsMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE bot_groups ADD COLUMN chat_thread_id TEXT`;
  yield* sql`ALTER TABLE bot_groups ADD COLUMN settings_json TEXT`;
  yield* sql`CREATE UNIQUE INDEX bot_group_chat ON bot_groups(chat_thread_id)
    WHERE chat_thread_id IS NOT NULL`;
  // All consultations under one user message share a budget, even across continuations.
  yield* sql`ALTER TABLE bot_dispatches ADD COLUMN root_message_id TEXT`;
  // Retry messages have their own provider run, but keep the caller's original receipt.
  yield* sql`ALTER TABLE bot_mentions ADD COLUMN retry_message_id TEXT`;
  yield* sql`CREATE UNIQUE INDEX bot_mention_retry ON bot_mentions(retry_message_id)
    WHERE retry_message_id IS NOT NULL`;
  yield* sql`CREATE INDEX bot_dispatch_root ON bot_dispatches(root_message_id)
    WHERE root_message_id IS NOT NULL`;
});
