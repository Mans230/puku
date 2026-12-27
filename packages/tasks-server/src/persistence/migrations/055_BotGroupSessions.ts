import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export const BotGroupSessionsMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Provider history belongs to a member in one conversation. A group's id survives
  // New conversation, so it is deliberately not the key used to resume a session.
  yield* sql`CREATE TABLE bot_group_sessions (
    group_id TEXT NOT NULL REFERENCES bot_groups(id) ON DELETE CASCADE,
    room_thread_id TEXT NOT NULL,
    agent_id TEXT NOT NULL REFERENCES bots(agent_id) ON DELETE CASCADE,
    thread_id TEXT NOT NULL UNIQUE,
    PRIMARY KEY (room_thread_id, agent_id)
  )`;
  yield* sql`CREATE INDEX bot_group_sessions_member ON bot_group_sessions(agent_id)`;
  yield* sql`CREATE TRIGGER bot_leave_group_sessions AFTER UPDATE OF project_id ON bots
    WHEN OLD.project_id <> NEW.project_id BEGIN
      DELETE FROM bot_group_sessions WHERE agent_id = NEW.agent_id;
    END`;
});
