import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { runExperimentalFeatureMigrations } from "../../../../../apps/server/src/extensionApi.ts";
import { TASK_MIGRATION_CONTRIBUTION } from "./index.ts";

it.effect("upgrading leaves existing bots without a pending welcome or automatic reviews", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runExperimentalFeatureMigrations([
      {
        ...TASK_MIGRATION_CONTRIBUTION,
        migrations: TASK_MIGRATION_CONTRIBUTION.migrations.filter(({ version }) => version < 50),
      },
    ]);
    yield* sql`INSERT INTO task_agents (id, name, enabled, start_statuses_json, start_tags_json,
      config_json, created_at, updated_at) VALUES ('old', 'Old', 1, '[]', '[]', '{}', 'now', 'now')`;
    yield* sql`INSERT INTO bots (agent_id, thread_id, project_id, allowed_projects_json)
      VALUES ('old', 'chat', 'project', '[]')`;
    yield* sql`INSERT INTO bot_dispatches (message_id, fingerprint, project_id, recipient_id, thread_id)
      VALUES ('sent', 'key', 'project', 'old', 'chat')`;
    yield* runExperimentalFeatureMigrations([TASK_MIGRATION_CONTRIBUTION]);
    assert.deepStrictEqual(
      yield* sql`SELECT agent_id, intro_json, memory_review, welcome_prompt FROM bots`,
      [{ agent_id: "old", intro_json: null, memory_review: "off", welcome_prompt: null }],
    );
    assert.deepStrictEqual(yield* sql`SELECT message_id, created_at FROM bot_dispatches`, [
      { message_id: "sent", created_at: null },
    ]);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
