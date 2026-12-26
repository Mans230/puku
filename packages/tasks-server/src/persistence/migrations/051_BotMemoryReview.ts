import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export const BotMemoryReviewMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Queued runs can finish out of ordinal order. Break ties in completion time by ordinal.
  yield* sql`ALTER TABLE bots ADD COLUMN reviewed_through TEXT NOT NULL DEFAULT ''`;
  yield* sql`ALTER TABLE bots ADD COLUMN reviewed_ordinal INTEGER NOT NULL DEFAULT 0`;
  yield* sql`ALTER TABLE bots ADD COLUMN review_retry_at INTEGER NOT NULL DEFAULT 0`;
  yield* sql`ALTER TABLE bots ADD COLUMN memory_saved_at TEXT NOT NULL DEFAULT ''`;
  yield* sql`ALTER TABLE bots ADD COLUMN review_failures INTEGER NOT NULL DEFAULT 0`;
  // Keep the reset even if a person edits or deletes the memory before the next sweep.
  const reset = sql`WHEN NEW.owner = 'bot' AND NEW.status = 'active' BEGIN
    UPDATE bots SET memory_saved_at = NEW.updated_at WHERE agent_id = NEW.agent_id;
  END`;
  yield* sql`CREATE TRIGGER bot_review_insert AFTER INSERT ON bot_memories ${reset}`;
  yield* sql`CREATE TRIGGER bot_review_update AFTER UPDATE OF text ON bot_memories ${reset}`;
  // A review must not save again what a person told the bot and then deleted.
  yield* sql`CREATE TRIGGER bot_review_delete AFTER UPDATE OF deleted_at ON bot_memories
    WHEN NEW.owner = 'user' AND OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL BEGIN
      UPDATE bots SET memory_saved_at = NEW.deleted_at WHERE agent_id = NEW.agent_id;
    END`;
});
