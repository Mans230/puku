import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export const BotGroupsMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE bot_groups (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`;
  yield* sql`CREATE TABLE bot_group_members (
    group_id TEXT NOT NULL REFERENCES bot_groups(id) ON DELETE CASCADE,
    agent_id TEXT NOT NULL REFERENCES bots(agent_id) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    president INTEGER NOT NULL,
    PRIMARY KEY (group_id, agent_id)
  )`;
  yield* sql`CREATE UNIQUE INDEX bot_group_president ON bot_group_members(group_id)
    WHERE president = 1`;
  yield* sql`CREATE INDEX bot_member_groups ON bot_group_members(agent_id)`;
  // A move out and back must not silently restore a previous project's membership or presidency.
  yield* sql`CREATE TRIGGER bot_leave_groups AFTER UPDATE OF project_id ON bots
    WHEN OLD.project_id <> NEW.project_id BEGIN
      DELETE FROM bot_group_members WHERE agent_id = NEW.agent_id;
    END`;

  // Retain request keys independently of bots and groups. A retry must never route an old brief
  // to a new president. The message and reply themselves live in the two permanent chats.
  yield* sql`CREATE TABLE bot_dispatches (
    message_id TEXT PRIMARY KEY,
    fingerprint TEXT NOT NULL,
    project_id TEXT NOT NULL,
    group_id TEXT,
    sender_id TEXT,
    source_message_id TEXT,
    recipient_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    sent INTEGER NOT NULL DEFAULT 0
  )`;
  yield* sql`CREATE INDEX bot_dispatch_source ON bot_dispatches(sender_id, source_message_id)`;
});
