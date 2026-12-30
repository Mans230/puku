import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { runExperimentalFeatureMigrations } from "../../../../../apps/server/src/extensionApi.ts";
import { MemoryHotPathIndexesMigration } from "./068_MemoryHotPathIndexes.ts";
import { GroupGoalBriefsMigration } from "./069_GroupGoalBriefs.ts";
import { TASK_MIGRATION_CONTRIBUTION } from "./index.ts";

it.effect("068 preserves existing facts and can safely replay its schema changes", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runExperimentalFeatureMigrations([
      {
        ...TASK_MIGRATION_CONTRIBUTION,
        migrations: TASK_MIGRATION_CONTRIBUTION.migrations.filter(({ version }) => version <= 67),
      },
    ]);
    yield* sql`INSERT INTO shared_memory_versions
      (id, slot, subject_key, value, version_number, valid_from, is_current, status)
      VALUES ('sm:before', 'quirks', 'github-username', 'mans230', 1, '2026-12-01T12:00:00Z', 1, 'active')`;
    const applied = yield* runExperimentalFeatureMigrations([TASK_MIGRATION_CONTRIBUTION]);
    assert.lengthOf(applied, TASK_MIGRATION_CONTRIBUTION.migrations.length - 67);
    yield* MemoryHotPathIndexesMigration;
    assert.deepStrictEqual(yield* sql`SELECT value, evidence_at FROM shared_memory_versions`, [
      { value: "mans230", evidence_at: null },
    ]);
    assert.deepStrictEqual(
      yield* sql`SELECT name FROM sqlite_master WHERE type = 'index'
      AND name IN ('bot_memories_active_order','shared_memory_active_order','shared_memory_version_lookup') ORDER BY name`,
      [
        { name: "bot_memories_active_order" },
        { name: "shared_memory_active_order" },
        { name: "shared_memory_version_lookup" },
      ],
    );
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("upgrades the 055 task database to the latest version exactly once", () =>
  Effect.gen(function* () {
    const migrations = TASK_MIGRATION_CONTRIBUTION.migrations;
    yield* runExperimentalFeatureMigrations([
      {
        ...TASK_MIGRATION_CONTRIBUTION,
        migrations: migrations.filter(({ version }) => version <= 55),
      },
    ]);
    const applied = yield* runExperimentalFeatureMigrations([TASK_MIGRATION_CONTRIBUTION]);
    assert.lengthOf(applied, migrations.filter(({ version }) => version > 55).length);
    assert.isEmpty(yield* runExperimentalFeatureMigrations([TASK_MIGRATION_CONTRIBUTION]));
    const sql = yield* SqlClient.SqlClient;
    yield* GroupGoalBriefsMigration;
    assert.isEmpty(yield* sql`SELECT * FROM bot_group_work`);
    assert.isEmpty(yield* sql`PRAGMA foreign_key_check`);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
