import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export const BotSendersMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Independent launches have no parent in thread lineage. NULL identifies a remote bot.
  yield* sql`CREATE TABLE bot_senders (thread_id TEXT PRIMARY KEY, bot_thread_id TEXT)`;
  yield* sql`CREATE TABLE bot_schedule_senders (
    task_id TEXT PRIMARY KEY REFERENCES scheduled_tasks(task_id) ON DELETE CASCADE,
    bot_thread_id TEXT
  )`;
  yield* sql`CREATE TABLE bot_task_senders (
    id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE, bot_thread_id TEXT
  )`;
  yield* sql`CREATE TABLE bot_agent_senders (
    id TEXT PRIMARY KEY REFERENCES task_agents(id) ON DELETE CASCADE, bot_thread_id TEXT
  )`;
  yield* sql`CREATE TABLE bot_automation_senders (
    id TEXT PRIMARY KEY REFERENCES task_automations(id) ON DELETE CASCADE, bot_thread_id TEXT
  )`;
  // Older tasks retained their root chat, but not who edited them or created a worker.
  yield* sql`INSERT INTO bot_automation_senders
    SELECT a.id, b.thread_id FROM task_automations a JOIN bots b ON b.thread_id = a.source_thread_id
    WHERE a.created_by = 'agent'`;
  yield* sql`INSERT INTO bot_task_senders
    SELECT t.id, b.thread_id FROM tasks t JOIN bots b ON b.thread_id = t.root_thread_id
    WHERE t.created_by = 'agent'
    UNION ALL SELECT t.id, a.bot_thread_id FROM tasks t JOIN bot_automation_senders a
      ON t.created_by = 'automation:' || a.id`;
  yield* sql`INSERT INTO bot_senders
    SELECT r.thread_id, s.bot_thread_id FROM task_agent_runs r JOIN bot_task_senders s ON s.id = r.task_id
    WHERE 1 ON CONFLICT(thread_id) DO UPDATE SET bot_thread_id = CASE
      WHEN bot_thread_id = excluded.bot_thread_id THEN bot_thread_id ELSE NULL END`;
  // An automation and its workers can run after a restart, without the initiating MCP call.
  yield* sql`CREATE TRIGGER bot_automation_task AFTER INSERT ON tasks
    WHEN NEW.created_by GLOB 'automation:*' BEGIN
      INSERT INTO bot_task_senders (id, bot_thread_id)
        SELECT NEW.id, bot_thread_id FROM bot_automation_senders
        WHERE id = substr(NEW.created_by, length('automation:') + 1);
    END`;
  yield* sql`CREATE TRIGGER bot_worker_thread AFTER INSERT ON task_agent_runs BEGIN
    INSERT INTO bot_senders (thread_id, bot_thread_id)
      SELECT NEW.thread_id, bot_thread_id FROM bot_task_senders WHERE id = NEW.task_id
      UNION ALL SELECT NEW.thread_id, bot_thread_id FROM bot_agent_senders WHERE id = NEW.agent_id
      UNION ALL SELECT NEW.thread_id, s.bot_thread_id FROM bot_senders s
        JOIN task_agent_runs r ON r.thread_id = s.thread_id
        WHERE r.id IN (NEW.continues_run_id, NEW.trigger_run_id)
      ON CONFLICT(thread_id) DO UPDATE SET bot_thread_id = CASE
        WHEN bot_thread_id = excluded.bot_thread_id THEN bot_thread_id ELSE NULL END;
    END`;
});
