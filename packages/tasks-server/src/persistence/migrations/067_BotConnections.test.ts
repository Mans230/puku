import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { runExperimentalFeatureMigrations } from "../../../../../apps/server/src/extensionApi.ts";
import { TASK_MIGRATION_CONTRIBUTION } from "./index.ts";

const migrationsBefore = (version: number) => ({
  ...TASK_MIGRATION_CONTRIBUTION,
  migrations: TASK_MIGRATION_CONTRIBUTION.migrations.filter(
    (migration) => migration.version < version,
  ),
});

const rejected = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.result(effect), (result) => result._tag === "Failure");

const seedBot = (sql: SqlClient.SqlClient, agentId: string, threadId: string) =>
  Effect.gen(function* () {
    yield* sql`INSERT INTO task_agents (id, project_id, name, enabled, start_statuses_json, start_tags_json, config_json, created_at, updated_at)
      VALUES (${agentId}, NULL, ${agentId}, 0, '[]', '[]', '{}', '2026-12-01T00:00:00Z', '2026-12-02T00:00:00Z')`;
    yield* sql`INSERT INTO bots (agent_id, thread_id, project_id, allowed_projects_json)
      VALUES (${agentId}, ${threadId}, 'project-1', '["project-1"]')`;
  });

const seedConnection = (
  sql: SqlClient.SqlClient,
  connectionId: string,
  agentId: string,
  name: string,
) =>
  sql`INSERT INTO bot_connections (id, agent_id, kind, driver, name, created_at, updated_at)
    VALUES (${connectionId}, ${agentId}, 'app', 'slack', ${name}, '2026-12-02T00:00:00Z', '2026-12-02T00:00:00Z')`;

const seedBinding = (sql: SqlClient.SqlClient, id: string, connectionId: string, hookId: string) =>
  sql`INSERT INTO bot_connection_bindings (id, connection_id, public_hook_id, created_at, updated_at)
    VALUES (${id}, ${connectionId}, ${hookId}, '2026-12-02T00:00:00Z', '2026-12-02T00:00:00Z')`;

const seedDelivery = (
  sql: SqlClient.SqlClient,
  id: string,
  bindingId: string,
  connectionId: string,
  externalEventId: string,
) =>
  sql`INSERT INTO bot_connection_deliveries (id, binding_id, connection_id, external_event_id, received_at, state, payload_json)
    VALUES (${id}, ${bindingId}, ${connectionId}, ${externalEventId}, '2026-12-02T00:00:00Z', 'received', '{}')`;

it.effect.each([55, 66])(
  "upgrading from %i through 67 preserves existing bots and is repeatable",
  (version) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runExperimentalFeatureMigrations([migrationsBefore(version + 1)]);
      yield* sql`INSERT INTO task_agents (id, project_id, name, enabled, start_statuses_json, start_tags_json, config_json, created_at, updated_at)
      VALUES ('existing', NULL, 'Existing', 0, '[]', '[]', '{}', '2026-11-01T00:00:00Z', '2026-11-02T00:00:00Z')`;
      yield* sql`INSERT INTO bots (agent_id, thread_id, project_id, allowed_projects_json)
      VALUES ('existing', 'existing-chat', 'project-1', '["project-1"]')`;

      const applied = yield* runExperimentalFeatureMigrations([TASK_MIGRATION_CONTRIBUTION]);
      assert.equal(applied.length, 67 - version);
      assert.deepStrictEqual(
        yield* runExperimentalFeatureMigrations([TASK_MIGRATION_CONTRIBUTION]),
        [],
      );
      assert.deepStrictEqual(yield* sql`PRAGMA foreign_key_check`, []);
      assert.deepStrictEqual(
        yield* sql`SELECT agent_id, mode, revision, updated_at FROM bot_connection_policies`,
        [
          {
            agent_id: "existing",
            mode: "inherit",
            revision: 1,
            updated_at: "2026-11-02T00:00:00Z",
          },
        ],
      );

      yield* seedBot(sql, "fresh", "fresh-chat");
      assert.equal(
        (yield* sql`SELECT * FROM bot_connection_policies WHERE agent_id = 'fresh'`).length,
        0,
        "bots created after the migration do not get an implicit policy row",
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
it.effect("unique constraints reject duplicate names, deliveries and idempotency keys", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runExperimentalFeatureMigrations([TASK_MIGRATION_CONTRIBUTION]);
    yield* seedBot(sql, "bot", "bot-chat");
    yield* seedConnection(sql, "conn-1", "bot", "Slack");
    yield* seedBinding(sql, "bind-1", "conn-1", "hook-1");
    yield* seedDelivery(sql, "del-1", "bind-1", "conn-1", "event-1");
    yield* sql`INSERT INTO bot_connection_outbox (id, connection_id, operation, idempotency_key, request_json, status, created_at, updated_at)
      VALUES ('out-1', 'conn-1', 'reply', 'key-1', '{}', 'pending', '2026-12-02T00:00:00Z', '2026-12-02T00:00:00Z')`;
    yield* sql`INSERT INTO bot_mcp_links (id, agent_id, source_scope, source_project_id, server_name, approved_config_digest, created_at, updated_at)
      VALUES ('link-1', 'bot', 'project', 'project-1', 'GitHub', 'digest', '2026-12-02T00:00:00Z', '2026-12-02T00:00:00Z')`;

    assert.isTrue(
      yield* rejected(seedConnection(sql, "conn-2", "bot", "slack")),
      "connection names are unique per bot ignoring case",
    );
    yield* seedConnection(sql, "conn-3", "bot", "Slack Two");
    assert.isTrue(
      yield* rejected(seedDelivery(sql, "del-2", "bind-1", "conn-1", "event-1")),
      "deliveries are deduplicated per binding and external event",
    );
    assert.isTrue(
      yield* rejected(sql`INSERT INTO bot_connection_outbox (id, connection_id, operation, idempotency_key, request_json, status, created_at, updated_at)
        VALUES ('out-2', 'conn-1', 'reply', 'key-1', '{}', 'pending', '2026-12-02T00:00:00Z', '2026-12-02T00:00:00Z')`),
      "outbox operations are idempotent per connection",
    );
    assert.isTrue(
      yield* rejected(sql`INSERT INTO bot_mcp_links (id, agent_id, source_scope, source_project_id, server_name, approved_config_digest, created_at, updated_at)
        VALUES ('link-2', 'bot', 'project', 'project-1', 'github', 'digest', '2026-12-02T00:00:00Z', '2026-12-02T00:00:00Z')`),
      "mcp links are unique per bot, source and server name ignoring case",
    );
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("check constraints reject invalid enum and flag values", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runExperimentalFeatureMigrations([TASK_MIGRATION_CONTRIBUTION]);
    yield* seedBot(sql, "bot", "bot-chat");
    yield* seedConnection(sql, "conn-1", "bot", "Slack");
    yield* seedBinding(sql, "bind-1", "conn-1", "hook-1");

    assert.isTrue(
      yield* rejected(sql`INSERT INTO bot_connection_policies (agent_id, mode, updated_at)
        VALUES ('bot', 'invalid', '2026-12-02T00:00:00Z')`),
      "policy mode must be valid",
    );
    assert.isTrue(
      yield* rejected(sql`INSERT INTO bot_connections (id, agent_id, kind, driver, name, created_at, updated_at)
        VALUES ('bad-kind', 'bot', 'email', 'smtp', 'Mail', '2026-12-02T00:00:00Z', '2026-12-02T00:00:00Z')`),
      "connection kind must be valid",
    );
    assert.isTrue(
      yield* rejected(sql`UPDATE bot_connections SET status = 'unknown' WHERE id = 'conn-1'`),
      "connection status must be valid",
    );
    assert.isTrue(
      yield* rejected(sql`UPDATE bot_connections SET enabled = 2 WHERE id = 'conn-1'`),
      "connection enabled must be 0 or 1",
    );
    assert.isTrue(
      yield* rejected(sql`INSERT INTO bot_connection_secrets (connection_id, slot, revision, store_key, source_kind, updated_at)
        VALUES ('conn-1', 'token', 1, 'key', 'plaintext', '2026-12-02T00:00:00Z')`),
      "secret source kind must be valid",
    );
    assert.isTrue(
      yield* rejected(
        sql`UPDATE bot_connection_bindings SET reply_policy = 'mention' WHERE id = 'bind-1'`,
      ),
      "binding reply policy must be valid",
    );
    assert.isTrue(
      yield* rejected(sql`UPDATE bot_connection_bindings SET enabled = -1 WHERE id = 'bind-1'`),
      "binding enabled must be 0 or 1",
    );
    assert.isTrue(
      yield* rejected(
        seedDelivery(sql, "del-bad", "bind-1", "conn-1", "event-bad").pipe(
          Effect.andThen(
            sql`UPDATE bot_connection_deliveries SET state = 'bogus' WHERE id = 'del-bad'`,
          ),
        ),
      ),
      "delivery state must be valid",
    );
    assert.isTrue(
      yield* rejected(sql`INSERT INTO bot_connection_outbox (id, connection_id, operation, idempotency_key, request_json, status, created_at, updated_at)
        VALUES ('out-bad', 'conn-1', 'reply', 'key', '{}', 'unknown', '2026-12-02T00:00:00Z', '2026-12-02T00:00:00Z')`),
      "outbox status must be valid",
    );
    assert.isTrue(
      yield* rejected(sql`INSERT INTO bot_connection_audit (id, agent_id, action, outcome, created_at)
        VALUES ('aud-bad', 'bot', 'call', 'maybe', '2026-12-02T00:00:00Z')`),
      "audit outcome must be valid",
    );
    assert.isTrue(
      yield* rejected(sql`INSERT INTO bot_mcp_links (id, agent_id, source_scope, server_name, approved_config_digest, created_at, updated_at)
        VALUES ('link-bad', 'bot', 'global', 'GitHub', 'digest', '2026-12-02T00:00:00Z', '2026-12-02T00:00:00Z')`),
      "mcp link source scope must be valid",
    );
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect(
  "deleting a bot cascades connection data and enqueues stored and oauth secrets for GC",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA foreign_keys = ON`;
      yield* runExperimentalFeatureMigrations([TASK_MIGRATION_CONTRIBUTION]);
      yield* seedBot(sql, "bot", "bot-chat");
      yield* seedBot(sql, "other", "other-chat");
      yield* seedConnection(sql, "conn-1", "bot", "Slack");
      yield* seedConnection(sql, "conn-keep", "other", "Slack");
      yield* sql`INSERT INTO bot_connection_policies (agent_id, mode, updated_at)
      VALUES ('bot', 'dedicated', '2026-12-02T00:00:00Z')`;
      yield* sql`INSERT INTO bot_connection_secrets (connection_id, slot, revision, store_key, source_kind, updated_at) VALUES
      ('conn-1', 'token', 1, 'store-stored', 'stored', '2026-12-02T00:00:00Z'),
      ('conn-1', 'token', 2, 'store-oauth', 'oauth', '2026-12-02T00:00:00Z'),
      ('conn-1', 'token', 3, 'store-reference', 'reference', '2026-12-02T00:00:00Z')`;
      yield* sql`INSERT INTO bot_connection_secrets (connection_id, slot, revision, store_key, source_kind, updated_at)
      VALUES ('conn-keep', 'token', 1, 'store-kept', 'stored', '2026-12-02T00:00:00Z')`;
      yield* sql`INSERT INTO bot_mcp_links (id, agent_id, source_scope, server_name, approved_config_digest, created_at, updated_at)
      VALUES ('link-1', 'bot', 'environment', 'GitHub', 'digest', '2026-12-02T00:00:00Z', '2026-12-02T00:00:00Z')`;
      yield* seedBinding(sql, "bind-1", "conn-1", "hook-1");
      yield* seedDelivery(sql, "del-1", "bind-1", "conn-1", "event-1");
      yield* sql`INSERT INTO bot_connection_outbox (id, connection_id, delivery_id, operation, idempotency_key, request_json, status, created_at, updated_at)
      VALUES ('out-1', 'conn-1', 'del-1', 'reply', 'key-1', '{}', 'pending', '2026-12-02T00:00:00Z', '2026-12-02T00:00:00Z')`;
      yield* sql`INSERT INTO bot_connection_audit (id, agent_id, connection_id, action, outcome, created_at)
      VALUES ('aud-1', 'bot', 'conn-1', 'call', 'allowed', '2026-12-02T00:00:00Z')`;

      yield* sql`DELETE FROM bots WHERE agent_id = 'bot'`;

      assert.equal((yield* sql`SELECT * FROM bot_connection_policies`).length, 0);
      assert.deepStrictEqual(yield* sql`SELECT id FROM bot_connections`, [{ id: "conn-keep" }]);
      assert.deepStrictEqual(yield* sql`SELECT store_key FROM bot_connection_secrets`, [
        { store_key: "store-kept" },
      ]);
      assert.equal((yield* sql`SELECT * FROM bot_mcp_links`).length, 0);
      assert.equal((yield* sql`SELECT * FROM bot_connection_bindings`).length, 0);
      assert.equal((yield* sql`SELECT * FROM bot_connection_deliveries`).length, 0);
      assert.equal((yield* sql`SELECT * FROM bot_connection_outbox`).length, 0);
      assert.equal(
        (yield* sql`SELECT * FROM bot_connection_audit`).length,
        1,
        "audit rows are retained after the bot is deleted",
      );
      assert.deepStrictEqual(
        yield* sql`SELECT store_key FROM bot_connection_secret_gc ORDER BY store_key`,
        [{ store_key: "store-oauth" }, { store_key: "store-stored" }],
      );

      yield* sql`DELETE FROM bot_connections WHERE id = 'conn-keep'`;
      assert.deepStrictEqual(
        yield* sql`SELECT store_key FROM bot_connection_secret_gc ORDER BY store_key`,
        [{ store_key: "store-kept" }, { store_key: "store-oauth" }, { store_key: "store-stored" }],
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
