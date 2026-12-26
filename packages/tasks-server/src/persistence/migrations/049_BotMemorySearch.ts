import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as SqlClient from "effect/sql/SqlClient";

export const BotMemorySearchMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE bot_memories ADD COLUMN inclusion TEXT NOT NULL DEFAULT 'essential'
    CHECK (inclusion IN ('essential', 'searchable'))`;
  yield* sql`ALTER TABLE bot_memories ADD COLUMN last_used_at TEXT`;

  // Keep the composite key in the index. VACUUM may reassign bot_memories.rowid.
  const indexed = yield* sql`CREATE VIRTUAL TABLE bot_memory_search USING fts5(
    agent_id UNINDEXED, id, text
  )`.pipe(
    Effect.as(true),
    Effect.catchIf(
      (error) =>
        Predicate.hasProperty(error.reason.cause, "errcode") && error.reason.cause.errcode === 1,
      () => Effect.succeed(false),
    ),
  );
  if (!indexed) return;
  yield* sql`INSERT INTO bot_memory_search (agent_id, id, text)
    SELECT agent_id, id, text FROM bot_memories WHERE status = 'active' AND deleted_at IS NULL`;
  yield* sql`CREATE TRIGGER bot_memory_insert AFTER INSERT ON bot_memories
    WHEN NEW.status = 'active' AND NEW.deleted_at IS NULL BEGIN
      INSERT INTO bot_memory_search (agent_id, id, text) VALUES (NEW.agent_id, NEW.id, NEW.text);
    END`;
  yield* sql`CREATE TRIGGER bot_memory_update AFTER UPDATE OF agent_id, id, text, status, deleted_at
    ON bot_memories BEGIN
      DELETE FROM bot_memory_search WHERE agent_id = OLD.agent_id AND id = OLD.id;
      INSERT INTO bot_memory_search (agent_id, id, text)
        SELECT NEW.agent_id, NEW.id, NEW.text WHERE NEW.status = 'active' AND NEW.deleted_at IS NULL;
    END`;
  yield* sql`CREATE TRIGGER bot_memory_delete AFTER DELETE ON bot_memories BEGIN
    DELETE FROM bot_memory_search WHERE agent_id = OLD.agent_id AND id = OLD.id;
  END`;
});
