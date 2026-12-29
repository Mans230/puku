import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export const BotConnectionsMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`CREATE TABLE IF NOT EXISTS bot_connection_policies (
    agent_id TEXT PRIMARY KEY REFERENCES bots(agent_id) ON DELETE CASCADE,
    mode TEXT NOT NULL CHECK (mode IN ('dedicated', 'selected', 'inherit')),
    revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
    updated_at TEXT NOT NULL
  )`;

  // Existing bots keep workspace inheritance by default for backwards compatibility.
  yield* sql`INSERT OR IGNORE INTO bot_connection_policies (agent_id, mode, revision, updated_at)
    SELECT bots.agent_id, 'inherit', 1,
      COALESCE(task_agents.updated_at, task_agents.created_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    FROM bots
    LEFT JOIN task_agents ON task_agents.id = bots.agent_id`;

  yield* sql`CREATE TABLE IF NOT EXISTS bot_connections (
    id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL REFERENCES bots(agent_id) ON DELETE CASCADE,
    project_id TEXT,
    kind TEXT NOT NULL CHECK (kind IN ('app', 'mcp', 'http')),
    driver TEXT NOT NULL,
    name TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
    config_json TEXT NOT NULL DEFAULT '{}',
    permissions_json TEXT NOT NULL DEFAULT '{}',
    secret_revision INTEGER NOT NULL DEFAULT 0 CHECK (secret_revision >= 0),
    revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
    status TEXT NOT NULL DEFAULT 'unchecked'
      CHECK (status IN ('unchecked', 'connected', 'disabled', 'needs-auth', 'error')),
    last_checked_at TEXT,
    last_error_code TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`;
  yield* sql`CREATE UNIQUE INDEX IF NOT EXISTS idx_bot_connections_agent_name
    ON bot_connections (agent_id, name COLLATE NOCASE)`;
  yield* sql`CREATE INDEX IF NOT EXISTS idx_bot_connections_agent_enabled
    ON bot_connections (agent_id, enabled)`;

  yield* sql`CREATE TABLE IF NOT EXISTS bot_connection_secrets (
    connection_id TEXT NOT NULL REFERENCES bot_connections(id) ON DELETE CASCADE,
    slot TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK (revision >= 1),
    store_key TEXT NOT NULL,
    source_kind TEXT NOT NULL CHECK (source_kind IN ('stored', 'reference', 'oauth')),
    updated_at TEXT NOT NULL,
    PRIMARY KEY (connection_id, slot, revision)
  )`;

  yield* sql`CREATE TABLE IF NOT EXISTS bot_mcp_links (
    id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL REFERENCES bots(agent_id) ON DELETE CASCADE,
    source_scope TEXT NOT NULL CHECK (source_scope IN ('environment', 'project')),
    source_project_id TEXT,
    server_name TEXT NOT NULL,
    approved_config_digest TEXT NOT NULL,
    permissions_json TEXT NOT NULL DEFAULT '{}',
    enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
    revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`;
  yield* sql`CREATE UNIQUE INDEX IF NOT EXISTS idx_bot_mcp_links_unique
    ON bot_mcp_links (agent_id, source_scope, COALESCE(source_project_id, ''), server_name COLLATE NOCASE)`;

  yield* sql`CREATE TABLE IF NOT EXISTS bot_connection_bindings (
    id TEXT PRIMARY KEY,
    connection_id TEXT NOT NULL REFERENCES bot_connections(id) ON DELETE CASCADE,
    public_hook_id TEXT NOT NULL UNIQUE,
    external_account_id TEXT,
    external_channel_id TEXT,
    event_filter_json TEXT NOT NULL DEFAULT '{}',
    reply_policy TEXT NOT NULL DEFAULT 'inbox' CHECK (reply_policy IN ('inbox', 'auto-reply')),
    enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
    revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`;
  yield* sql`CREATE INDEX IF NOT EXISTS idx_bot_connection_bindings_conn
    ON bot_connection_bindings (connection_id, enabled)`;

  yield* sql`CREATE TABLE IF NOT EXISTS bot_connection_deliveries (
    id TEXT PRIMARY KEY,
    binding_id TEXT NOT NULL REFERENCES bot_connection_bindings(id) ON DELETE CASCADE,
    connection_id TEXT NOT NULL REFERENCES bot_connections(id) ON DELETE CASCADE,
    external_event_id TEXT NOT NULL,
    received_at TEXT NOT NULL,
    state TEXT NOT NULL
      CHECK (state IN ('received', 'queued', 'running', 'completed', 'failed', 'ignored', 'dead-letter')),
    payload_json TEXT NOT NULL,
    message_id TEXT,
    run_id TEXT,
    lease_until TEXT,
    attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    next_attempt_at TEXT,
    error_code TEXT
  )`;
  yield* sql`CREATE UNIQUE INDEX IF NOT EXISTS idx_bot_connection_deliveries_dedupe
    ON bot_connection_deliveries (binding_id, external_event_id)`;
  yield* sql`CREATE INDEX IF NOT EXISTS idx_bot_connection_deliveries_queue
    ON bot_connection_deliveries (state, next_attempt_at)`;

  yield* sql`CREATE TABLE IF NOT EXISTS bot_connection_outbox (
    id TEXT PRIMARY KEY,
    connection_id TEXT NOT NULL REFERENCES bot_connections(id) ON DELETE CASCADE,
    delivery_id TEXT REFERENCES bot_connection_deliveries(id) ON DELETE SET NULL,
    origin_run_id TEXT,
    operation TEXT NOT NULL,
    idempotency_key TEXT NOT NULL,
    request_json TEXT NOT NULL,
    status TEXT NOT NULL
      CHECK (status IN ('pending', 'awaiting-approval', 'approved', 'rejected', 'sending', 'sent', 'failed', 'ambiguous')),
    attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    next_attempt_at TEXT,
    external_result_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`;
  yield* sql`CREATE UNIQUE INDEX IF NOT EXISTS idx_bot_connection_outbox_idemp
    ON bot_connection_outbox (connection_id, idempotency_key)`;
  yield* sql`CREATE INDEX IF NOT EXISTS idx_bot_connection_outbox_queue
    ON bot_connection_outbox (status, next_attempt_at)`;

  yield* sql`CREATE TABLE IF NOT EXISTS bot_connection_audit (
    id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL,
    connection_id TEXT,
    thread_id TEXT,
    run_id TEXT,
    action TEXT NOT NULL,
    outcome TEXT NOT NULL
      CHECK (outcome IN ('allowed', 'denied', 'error', 'queued', 'approved', 'rejected')),
    error_code TEXT,
    created_at TEXT NOT NULL
  )`;
  yield* sql`CREATE INDEX IF NOT EXISTS idx_bot_connection_audit_agent_time
    ON bot_connection_audit (agent_id, created_at DESC)`;

  // Secret store cleanup must outlive the bot or connection row, so cascading
  // deletes enqueue store keys here from a trigger instead of application code.
  yield* sql`CREATE TABLE IF NOT EXISTS bot_connection_secret_gc (
    store_key TEXT PRIMARY KEY,
    created_at TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0)
  )`;
  yield* sql`CREATE TRIGGER IF NOT EXISTS bot_connection_secret_gc_delete
    AFTER DELETE ON bot_connection_secrets
    WHEN OLD.source_kind IN ('stored', 'oauth')
    BEGIN
      INSERT OR IGNORE INTO bot_connection_secret_gc (store_key, created_at)
      VALUES (OLD.store_key, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
    END`;
});
