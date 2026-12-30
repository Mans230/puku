import { type ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import {
  ProjectStoreV2,
  runExperimentalFeatureMigrations,
  TextGeneration,
} from "../../../../apps/server/src/extensionApi.ts";
import { TASK_MIGRATION_CONTRIBUTION } from "../persistence/migrations/index.ts";
import * as SharedMemoryExtractor from "./SharedMemoryExtractor.ts";
import * as SharedMemory from "./SharedMemoryService.ts";
import { recordParticipation } from "./threadEligibility.ts";

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

type Generate = NonNullable<
  TextGeneration.TextGeneration["Service"]["generateSharedMemoryExtract"]
>;

/** The real migrations, over the orchestration columns shared memory reads. */
const database = (through: number) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE orchestration_v2_projection_threads (
      thread_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, archived_at TEXT, deleted_at TEXT,
      payload_json TEXT NOT NULL)`;
      yield* sql`CREATE TABLE orchestration_v2_projection_runs (
      run_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, ordinal INTEGER NOT NULL,
      status TEXT NOT NULL, requested_at TEXT NOT NULL, completed_at TEXT,
      provider_instance_id TEXT, payload_json TEXT NOT NULL)`;
      yield* sql`CREATE TABLE orchestration_v2_projection_messages (
      message_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, run_id TEXT NOT NULL,
      role TEXT NOT NULL, streaming INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL,
      payload_json TEXT NOT NULL)`;
      yield* runExperimentalFeatureMigrations([
        {
          ...TASK_MIGRATION_CONTRIBUTION,
          migrations: TASK_MIGRATION_CONTRIBUTION.migrations.filter(
            (item) => item.version <= through,
          ),
        },
      ]);
    }),
  );

export const sharedMemoryLayer = (
  extract: Generate = () => Effect.succeed({ operations: [] }),
  through = Number.POSITIVE_INFINITY,
) =>
  SharedMemoryExtractor.layer.pipe(
    Layer.provideMerge(SharedMemory.layer),
    Layer.provideMerge(database(through)),
    Layer.provideMerge(
      Layer.mergeAll(
        NodeSqliteClient.layer({ filename: ":memory:" }),
        SecureRandom.layerWebCrypto,
        Layer.succeed(TextGeneration.TextGeneration, {
          generateSharedMemoryExtract: extract,
        } as TextGeneration.TextGeneration["Service"]),
        Layer.succeed(ProjectStoreV2, {
          getShell: (id: ProjectId) => Effect.succeedSome({ id, workspaceRoot: "/project" }),
        } as never),
      ),
    ),
  );

/** One fact, as the model reports it. */
export const learned = (subjectKey: string, value = `About ${subjectKey}`) => ({
  type: "upsert" as const,
  evidenceIndex: 0,
  slot: "design_taste" as const,
  subjectKey,
  scope: "global" as const,
  value,
  choseOver: null,
  reason: null,
});

export const insertThread = Effect.fn("test.insertThread")(function* (
  id: string,
  payload: object = {},
  archivedAt: string | null = null,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO orchestration_v2_projection_threads
    (thread_id, project_id, archived_at, payload_json) VALUES (${id}, 'project', ${archivedAt},
      ${encodeJson({
        modelSelection: { instanceId: ProviderInstanceId.make("claudeAgent"), model: "opus" },
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
        ...payload,
      })})`;
  return ThreadId.make(id);
});

export const insertBot = Effect.fn("test.insertBot")(function* (
  id: string,
  threadId: string,
  memoryMode = "upcomputer",
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO task_agents (id, name, enabled, start_statuses_json, start_tags_json,
    config_json, created_at, updated_at) VALUES (${id}, ${id}, 1, '[]', '[]', '{}', 'now', 'now')`;
  yield* sql`INSERT INTO bots (agent_id, thread_id, project_id, allowed_projects_json, memory_mode)
    VALUES (${id}, ${threadId}, 'project', '[]', ${memoryMode})`;
  yield* recordParticipation(sql);
});

export const insertGroup = Effect.fn("test.insertGroup")(function* (
  id: string,
  members: ReadonlyArray<string>,
) {
  const sql = yield* SqlClient.SqlClient;
  const threadId = yield* insertThread(`bot-group:${id}`);
  yield* sql`INSERT INTO bot_groups
    (id, project_id, name, description, created_at, updated_at, chat_thread_id)
    VALUES (${id}, 'project', ${id}, '', 'now', 'now', ${threadId})`;
  for (const [position, member] of members.entries())
    yield* sql`INSERT INTO bot_group_members VALUES
      (${id}, ${member}, ${position}, ${position === 0 ? 1 : 0})`;
  yield* recordParticipation(sql);
  return threadId;
});

/** One more message in a turn, such as one steered into it. */
export const insertMessage = Effect.fn("test.insertMessage")(function* (
  threadId: string,
  ordinal: number,
  id: string,
  at: string,
  payload: object,
) {
  const sql = yield* SqlClient.SqlClient;
  const run = `${threadId}/${ordinal}`;
  yield* sql`INSERT INTO orchestration_v2_projection_messages VALUES
    (${`${run}/${id}`}, ${threadId}, ${run}, 'user', 0, ${at},
      ${encodeJson({ createdBy: "user", ...payload })})`;
});

/** A completed turn with the person's message and a reply, by the account the chat uses now. */
export const insertTurn = Effect.fn("test.insertTurn")(function* (
  threadId: string,
  ordinal: number,
  at: string,
  text = `Message ${ordinal}`,
  message: object = {},
) {
  const sql = yield* SqlClient.SqlClient;
  const run = `${threadId}/${ordinal}`;
  yield* sql`INSERT INTO orchestration_v2_projection_runs
    SELECT ${run}, thread_id, ${ordinal}, 'completed', ${at}, ${at},
      json_extract(payload_json, '$.modelSelection.instanceId'),
      json_object('userMessageId', ${`${run}/user`},
        'modelSelection', json_extract(payload_json, '$.modelSelection'))
    FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId}`;
  yield* insertMessage(threadId, ordinal, "user", at, { text, ...message });
  yield* sql`INSERT INTO orchestration_v2_projection_messages VALUES
    (${`${run}/zreply`}, ${threadId}, ${run}, 'assistant', 0, ${at}, '{"text":"Understood."}')`;
});

/** Moves a chat to another account, as starting a turn on one does. */
export const selectAccount = Effect.fn("test.selectAccount")(function* (
  threadId: string,
  instanceId: string,
  model: string,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json = json_set(payload_json,
    '$.modelSelection', json_object('instanceId', ${instanceId}, 'model', ${model}))
    WHERE thread_id = ${threadId}`;
});
