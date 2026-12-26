import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export const BotIntroductionsMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE bots ADD COLUMN intro_json TEXT`;
  yield* sql`ALTER TABLE bots ADD COLUMN memory_review TEXT NOT NULL DEFAULT 'off'
    CHECK (memory_review IN ('on', 'off'))`;
  yield* sql`ALTER TABLE bots ADD COLUMN welcome_prompt TEXT`;
  yield* sql`ALTER TABLE bots ADD COLUMN welcome_placeholder TEXT`;
  // Renames can also come from the chat or agent settings, even back to the original name.
  yield* sql`CREATE TRIGGER bot_keep_chosen_name AFTER UPDATE OF name ON task_agents
    WHEN OLD.name <> NEW.name BEGIN
      UPDATE bots SET welcome_placeholder = NULL WHERE agent_id = NEW.id;
    END`;
  yield* sql`ALTER TABLE bot_dispatches ADD COLUMN created_at TEXT`;
  yield* sql`CREATE INDEX bot_dispatch_group ON bot_dispatches(group_id, project_id, created_at)`;
});
