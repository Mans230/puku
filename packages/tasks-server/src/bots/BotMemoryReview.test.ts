import { assert, it } from "@effect/vitest";
import { ProjectId, ProviderInstanceId, TextGenerationError, ThreadId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { type BotMemoryMode, TaskAgentId } from "@t3tools/tasks-contracts/v1";
import * as DateTime from "effect/DateTime";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import {
  ManagedProjectFolders,
  ProjectStoreV2,
  runExperimentalFeatureMigrations,
  TextGeneration,
  ThreadManagementService,
  ThreadWorkspaceService,
} from "../../../../apps/server/src/extensionApi.ts";
import { TaskAgentService } from "../agents/TaskAgentService.ts";
import { TASK_MIGRATION_CONTRIBUTION } from "../persistence/migrations/index.ts";
import { TaskRepository } from "../persistence/TaskRepository.ts";
import { TaskRepositoryLive } from "../persistence/TaskRepositoryLive.ts";
import * as Review from "./BotMemoryReview.ts";
import * as Bots from "./BotService.ts";

const agentId = TaskAgentId.make("bot:review");
const modelSelection = { instanceId: ProviderInstanceId.make("private-claude"), model: "sonnet" };
const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));

const services = Bots.layer.pipe(
  Layer.provideMerge(TaskRepositoryLive),
  Layer.provideMerge(
    Layer.effectDiscard(runExperimentalFeatureMigrations([TASK_MIGRATION_CONTRIBUTION])).pipe(
      Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
    ),
  ),
  Layer.provideMerge(
    Layer.succeed(ProjectStoreV2, {
      getShell: () => Effect.succeedSome({ workspaceRoot: "/project" }),
    } as never),
  ),
  Layer.provide([
    Layer.succeed(ThreadManagementService, {
      hasReceipt: () => Effect.succeed(true),
      dispatch: () => Effect.succeed({}),
      getThreadRecords: () =>
        Effect.succeed({
          thread: { projectId: "project", title: "Review", modelSelection, worktreePath: null },
          runs: [],
          runtimeRequests: [],
        }),
    } as never),
    Layer.succeed(ManagedProjectFolders, {} as ManagedProjectFolders["Service"]),
    Layer.succeed(ThreadWorkspaceService, {} as ThreadWorkspaceService["Service"]),
    Layer.succeed(TaskAgentService, {} as TaskAgentService["Service"]),
  ]),
  Layer.provide(FileSystem.layerNoop({})),
  Layer.provide(
    Layer.succeed(
      SecureRandom.SecureRandom,
      SecureRandom.make((size) => new Uint8Array(size)),
    ),
  ),
);

const setup = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const bots = yield* Bots.BotService;
  const repository = yield* TaskRepository;
  yield* repository.upsertAgent({
    id: agentId,
    name: "Review",
    projectId: null,
    enabled: true,
    archivedAt: null,
    startStatuses: ["To Do"],
    startTags: [],
    startRunStatuses: [],
    config: { role: "Assistant", instructions: "Help.", modelSelection },
    createdAt: yield* now,
    updatedAt: yield* now,
  });
  yield* sql`INSERT INTO bots (agent_id, thread_id, project_id, allowed_projects_json, memory_review)
    VALUES (${agentId}, 'chat', 'project', '["project"]', 'on')`;
  yield* sql`CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, payload_json TEXT)`;
  yield* sql`INSERT INTO orchestration_v2_projection_threads VALUES ('chat', '{}')`;
  yield* sql`CREATE TABLE orchestration_v2_projection_runs (
    run_id TEXT PRIMARY KEY, thread_id TEXT, ordinal INTEGER, requested_at TEXT, completed_at TEXT,
    status TEXT, payload_json TEXT, provider_instance_id TEXT)`;
  yield* sql`CREATE TABLE orchestration_v2_projection_messages (
    message_id TEXT PRIMARY KEY, thread_id TEXT, run_id TEXT, role TEXT, streaming INTEGER,
    created_at TEXT, payload_json TEXT)`;
  let ordinal = 0;
  const turns = Effect.fn("test.turns")(function* (
    count: number,
    options?: {
      prefix?: string;
      createdBy?: string;
      scheduledTaskId?: string;
      status?: string;
      text?: string;
      context?: object;
      instanceId?: string;
      requestedAt?: string;
    },
  ) {
    const at = yield* now;
    for (let i = 0; i < count; i++) {
      const runId = `run-${++ordinal}`;
      const userMessageId = `${options?.prefix ?? "person:"}${ordinal}`;
      yield* sql`INSERT INTO orchestration_v2_projection_runs VALUES (
        ${runId}, 'chat', ${ordinal}, ${options?.requestedAt ?? at}, ${at}, ${options?.status ?? "completed"},
        ${JSON.stringify({ userMessageId, startedAt: at })}, ${options?.instanceId ?? modelSelection.instanceId})`;
      yield* sql`INSERT INTO orchestration_v2_projection_messages VALUES
        (${userMessageId}, 'chat', ${runId}, 'user', 0, ${at},
        ${JSON.stringify({ createdBy: options?.createdBy ?? "user", scheduledTaskId: options?.scheduledTaskId, context: options?.context, text: options?.text ?? userMessageId })}),
        (${"reply:" + ordinal}, 'chat', ${runId}, 'assistant', 0, ${at}, '{"text":"Understood."}'),
        (${"system:" + ordinal}, 'chat', ${runId}, 'system', 0, ${at}, '{"text":"unrelated"}')`;
    }
  });
  const calls: TextGeneration.BotMemoryReviewInput[] = [];
  let respond: Effect.Effect<TextGeneration.BotMemoryReviewResult | null, TextGenerationError> =
    Effect.succeed({ operations: [] });
  const restart = Effect.service(Review.BotMemoryReview).pipe(
    Effect.provide(
      Review.layer.pipe(
        Layer.provide(
          Layer.succeed(TextGeneration.TextGeneration, {
            generateBotMemoryReview: (input) => {
              calls.push(input);
              return respond;
            },
          } as TextGeneration.TextGeneration["Service"]),
        ),
      ),
    ),
  );
  const write = (id: string, text: string, author: "bot" | "user") =>
    bots.remember(
      { agentId, id, text, projectId: null, source: author === "user" ? "user" : "chat:chat" },
      author,
    );
  return {
    sql,
    bots,
    turns,
    calls,
    restart,
    write,
    respondWith: (response: typeof respond) => {
      respond = response;
    },
    ...(yield* restart),
  };
});

it.effect("reviews only completed personal turns and persists the end of the captured window", () =>
  Effect.gen(function* () {
    const { turns, calls, sweep, restart, respondWith } = yield* setup;
    yield* turns(19);
    yield* turns(1, { prefix: "bot-welcome:" });
    yield* turns(1, { prefix: "bot-peer:" });
    yield* turns(1, { scheduledTaskId: "scheduled" });
    yield* turns(1, { createdBy: "agent" });
    yield* turns(1, { status: "failed" });
    yield* sweep;
    assert.equal(calls.length, 0);
    yield* turns(1);
    const started = yield* Deferred.make<void>();
    const finish = yield* Deferred.make<void>();
    respondWith(
      Deferred.succeed(started, undefined).pipe(
        Effect.andThen(Deferred.await(finish)),
        Effect.as({
          operations: [{ type: "save", id: "food", text: "Likes mangoes", inclusion: null }],
        } as const),
      ),
    );
    const running = yield* sweep.pipe(Effect.forkChild);
    yield* Deferred.await(started);
    yield* turns(2);
    yield* Deferred.succeed(finish, undefined);
    yield* Fiber.join(running);
    assert.deepEqual(calls[0]?.modelSelection, modelSelection);
    assert.equal(calls[0]?.messages.length, 40);
    assert.isTrue(
      calls[0]?.messages.every(
        (row) => row.text.startsWith("person:") || row.text === "Understood.",
      ),
    );
    const restored = yield* restart;
    yield* TestClock.adjust("15 minutes");
    yield* restored.sweep;
    assert.equal(calls[1]?.messages.length, 4);
    // Even a single turn is reviewed once the chat goes quiet.
    yield* turns(1);
    yield* TestClock.adjust("14 minutes");
    yield* restored.sweep;
    assert.equal(calls.length, 2);
    yield* TestClock.adjust("1 minute");
    yield* restored.sweep;
    assert.equal(calls[2]?.messages.length, 2);
    yield* restored.sweep;
    assert.equal(calls.length, 3);
  }).pipe(Effect.provide(services)),
);

it.effect(
  "resets on a bot save and skips disabled, archived, opted-out and agent-managed bots",
  () =>
    Effect.gen(function* () {
      const { sql, turns, calls, sweep, write } = yield* setup;
      yield* turns(20);
      yield* write("saved", "Already remembered.", "bot");
      yield* TestClock.adjust("1 minute");
      yield* turns(2);
      yield* sweep;
      yield* turns(18);
      yield* sql`UPDATE bots SET memory_review = 'off'`;
      yield* sweep;
      yield* sql`UPDATE bots SET memory_review = 'on', memory_mode = 'agent'`;
      yield* sweep;
      yield* sql`UPDATE bots SET memory_mode = 'upcomputer'`;
      yield* sql`UPDATE task_agents SET enabled = 0`;
      yield* sweep;
      yield* sql`UPDATE task_agents SET enabled = 1, archived_at = ${yield* now}`;
      yield* sweep;
      assert.equal(calls.length, 0);
      yield* sql`UPDATE task_agents SET archived_at = NULL`;
      yield* sweep;
      assert.equal(calls.length, 1);
    }).pipe(Effect.provide(services)),
);

it.effect("private reviews never read an agent fork adopted before the eligibility check", () =>
  Effect.gen(function* () {
    const { sql, turns, calls, sweep } = yield* setup;
    yield* turns(20);
    yield* sql`UPDATE orchestration_v2_projection_threads
      SET payload_json = '{"createdBy":"agent","lineage":{"relationshipToParent":"fork"}}'`;
    yield* sql`UPDATE bots SET adopted = 1`;
    yield* sweep;
    assert.lengthOf(calls, 0);
  }).pipe(Effect.provide(services)),
);

it.effect("private reviews send only turns answered by the bot's selected account", () =>
  Effect.gen(function* () {
    const { bots, turns, calls, sweep, restart } = yield* setup;
    yield* turns(1, { text: "private to A" });
    const accountB = { ...modelSelection, instanceId: ProviderInstanceId.make("account-b") };
    yield* bots.saveFallback(yield* bots.get(agentId), accountB);
    yield* turns(1, { instanceId: accountB.instanceId, text: "for B" });
    yield* TestClock.adjust("15 minutes");
    yield* sweep;
    assert.lengthOf(calls, 1);
    assert.deepEqual(calls[0]?.modelSelection, accountB);
    assert.deepEqual(calls[0]?.messages, [
      { role: "user", text: "for B" },
      { role: "assistant", text: "Understood." },
    ]);
    // Reviewing B must not move A past its unread turn, even after a restart.
    yield* bots.saveFallback(yield* bots.get(agentId), modelSelection);
    yield* (yield* restart).sweep;
    assert.lengthOf(calls, 2);
    assert.deepEqual(calls[1]?.modelSelection, modelSelection);
    assert.deepEqual(calls[1]?.messages, [
      { role: "user", text: "private to A" },
      { role: "assistant", text: "Understood." },
    ]);
    yield* bots.saveFallback(yield* bots.get(agentId), accountB);
    yield* sweep;
    assert.lengthOf(calls, 2);
  }).pipe(Effect.provide(services)),
);

it.effect("each account starts at the last review completed before account cursors", () =>
  Effect.gen(function* () {
    const { bots, turns, calls, sweep, sql } = yield* setup;
    const accountB = { ...modelSelection, instanceId: ProviderInstanceId.make("account-b") };
    yield* turns(1, { text: "already seen A" });
    yield* turns(1, { instanceId: accountB.instanceId, text: "already seen B" });
    yield* sql`UPDATE bots SET reviewed_through = ${yield* now}, reviewed_ordinal = 2`;
    yield* turns(1, { text: "new A" });
    yield* turns(1, { instanceId: accountB.instanceId, text: "new B" });
    yield* TestClock.adjust("15 minutes");
    yield* sweep;
    yield* bots.saveFallback(yield* bots.get(agentId), accountB);
    yield* sweep;
    assert.deepEqual(
      calls.map((call) => call.messages.map((message) => message.text)),
      [
        ["new A", "Understood."],
        ["new B", "Understood."],
      ],
    );
  }).pipe(Effect.provide(services)),
);

it.effect("a bot that starts to use Puku's memory is reviewed from then on", () =>
  Effect.gen(function* () {
    const { bots, turns, calls, sweep } = yield* setup;
    const mode = (memoryMode: BotMemoryMode) =>
      bots.save({
        id: agentId,
        name: "Review",
        projectId: ProjectId.make("project"),
        allowedProjectIds: [ProjectId.make("project")],
        config: { role: "Assistant", instructions: "Help.", modelSelection },
        memoryMode,
      });
    yield* mode("agent");
    yield* turns(20, { text: "private to its agent" });
    const requestedAt = yield* now;
    yield* TestClock.adjust("1 minute");
    yield* mode("upcomputer");
    yield* TestClock.adjust("1 minute");
    yield* turns(1, { requestedAt, text: "queued while private" });
    yield* TestClock.adjust("15 minutes");
    yield* sweep;
    assert.lengthOf(calls, 0);
    yield* turns(20, { text: "for Puku" });
    yield* sweep;
    assert.lengthOf(calls, 1);
    assert.notInclude(JSON.stringify(calls), "private to its agent");
  }).pipe(Effect.provide(services)),
);

it.effect("works through a backlog oldest first, including messages steered into a turn", () =>
  Effect.gen(function* () {
    const { sql, turns, calls, sweep } = yield* setup;
    yield* turns(20);
    yield* turns(20);
    yield* turns(5);
    const steer = (id: string, payload: object) =>
      sql`INSERT INTO orchestration_v2_projection_messages VALUES
        (${id}, 'chat', 'run-2', 'user', 0, '1970-01-01T00:00:00.001Z', ${JSON.stringify(payload)})`;
    yield* steer("steer", { createdBy: "user", text: "steer" });
    yield* steer("bot-peer:steer", { createdBy: "user", text: "peer" });
    yield* steer("agent-steer", { createdBy: "agent", text: "agent" });
    yield* steer("task-steer", { createdBy: "user", scheduledTaskId: "s", text: "scheduled" });
    const people = (index: number) =>
      calls[index]!.messages.filter((row) => row.role === "user").map((row) => row.text);
    const range = (from: number, to: number) =>
      Array.from({ length: to - from + 1 }, (_, index) => `person:${from + index}`);
    yield* sweep;
    assert.sameMembers(people(0), [...range(1, 20), "steer"]);
    yield* sweep;
    assert.deepEqual(people(1), range(21, 40));
    yield* sweep;
    assert.equal(calls.length, 2);
    yield* TestClock.adjust("15 minutes");
    yield* sweep;
    assert.deepEqual(people(2), range(41, 45));
    assert.deepEqual(
      yield* sql`SELECT reviewed_ordinal AS ordinal FROM bot_memory_review_cursors`,
      [{ ordinal: 45 }],
    );
  }).pipe(Effect.provide(services)),
);

it.effect("long turns are reviewed in order, and none is passed before the model saw it", () =>
  Effect.gen(function* () {
    const { sql, turns, calls, sweep, respondWith, bots } = yield* setup;
    for (let i = 1; i <= 20; i++) yield* turns(1, { text: `#${i} ${"x".repeat(1_990)}` });
    const reviewed = sql<{ ordinal: number; failures: number }>`SELECT
      reviewed_ordinal AS ordinal, review_failures AS failures FROM bot_memory_review_cursors`;
    const people = () =>
      calls
        .at(-1)!
        .messages.flatMap((row) =>
          row.role === "user" ? [Number(/^#(\d+)/u.exec(row.text)![1])] : [],
        );
    respondWith(
      Effect.succeed({
        operations: [{ type: "save", id: "food", text: "Likes mangoes", inclusion: null }],
      }),
    );
    yield* sql`CREATE TRIGGER broken BEFORE INSERT ON bot_memories
      BEGIN SELECT RAISE(ABORT, 'disk full'); END`;
    yield* sweep;
    const first = people();
    assert.deepEqual(yield* reviewed, [{ ordinal: 0, failures: 1 }]);
    yield* sql`DROP TRIGGER broken`;
    yield* TestClock.adjust("15 minutes");
    yield* sweep;
    assert.deepEqual(people(), first);
    assert.lengthOf(yield* bots.memory(agentId), 1);
    assert.deepEqual(yield* reviewed, [{ ordinal: first.at(-1)!, failures: 0 }]);
    assert.isBelow(first.at(-1)!, 20);
    respondWith(Effect.succeed({ operations: [] }));
    const read = [...first];
    while (read.length < 20) {
      yield* sweep;
      assert.isAbove(people().length, 0);
      read.push(...people());
    }
    assert.deepEqual(
      read,
      Array.from({ length: 20 }, (_, index) => index + 1),
    );
  }).pipe(Effect.provide(services)),
);

it.effect("a full memory keeps the window until there is room for the fact", () =>
  Effect.gen(function* () {
    const { sql, bots, turns, calls, sweep, write, respondWith } = yield* setup;
    yield* write("kept", "Always in the prompt, so it is never archived for another fact.", "bot");
    yield* sql`UPDATE bot_memories SET inclusion = 'essential'`;
    yield* sql`WITH RECURSIVE entry(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM entry WHERE n < 199)
      INSERT INTO bot_memories (agent_id, id, text, source, created_at, updated_at, owner)
      SELECT ${agentId}, 'user-' || n, 'Fact ' || n, 'user', ${yield* now}, ${yield* now}, 'user'
      FROM entry`;
    assert.lengthOf(yield* bots.memory(agentId), 200);
    yield* TestClock.adjust("1 minute");
    yield* turns(20);
    const reviewed = sql`SELECT reviewed_ordinal AS ordinal, review_failures AS failures FROM bot_memory_review_cursors`;
    const learned = (id: string) =>
      respondWith(
        Effect.succeed({
          operations: [{ type: "save", id, text: `Likes ${id}`, inclusion: null }],
        }),
      );
    learned("mangoes");
    yield* sweep;
    assert.lengthOf(calls, 1);
    assert.lengthOf(yield* bots.memory(agentId), 200);
    assert.deepEqual(yield* reviewed, [{ ordinal: 0, failures: 1 }]);

    yield* bots.forget(agentId, "kept", "user");
    yield* TestClock.adjust("15 minutes");
    yield* sweep;
    assert.deepEqual(calls[1]?.messages, calls[0]?.messages);
    assert.include(
      (yield* bots.memory(agentId)).map((entry) => entry.id),
      "mangoes",
    );
    assert.deepEqual(yield* reviewed, [{ ordinal: 20, failures: 0 }]);

    // Full again, and now with a fact of the bot's own that may make room.
    yield* TestClock.adjust("1 minute");
    yield* turns(20);
    learned("papayas");
    yield* sweep;
    const ids = (yield* bots.memory(agentId)).map((entry) => entry.id);
    assert.lengthOf(ids, 200);
    assert.include(ids, "papayas");
    assert.notInclude(ids, "mangoes");
    assert.deepEqual(yield* reviewed, [{ ordinal: 40, failures: 0 }]);
  }).pipe(Effect.provide(services)),
);

it.effect("reviews a single turn longer than the budget in order, without losing a message", () =>
  Effect.gen(function* () {
    const { sql, turns, calls, sweep } = yield* setup;
    const text = (index: number) => `#${index} `.padEnd(260, "x");
    yield* turns(1, { text: text(0) });
    for (let i = 1; i < 70; i++) {
      const at = DateTime.formatIso(DateTime.addDuration(yield* DateTime.now, `${i} millis`));
      yield* sql`INSERT INTO orchestration_v2_projection_messages VALUES (${`steer-${i}`}, 'chat',
        'run-1', 'user', 0, ${at}, ${JSON.stringify({ createdBy: "user", text: text(i) })})`;
    }
    yield* turns(1, { text: "the turn after it" });
    const reviewed = sql<{
      ordinal: number;
    }>`SELECT reviewed_ordinal AS ordinal FROM bot_memory_review_cursors`;
    yield* TestClock.adjust("15 minutes");
    yield* sweep;
    // The turn is not read to its end, so it does not count as reviewed.
    assert.deepEqual(yield* reviewed, [{ ordinal: 0 }]);
    yield* sweep;
    yield* sweep;
    assert.deepEqual(
      calls.flatMap(({ messages }) =>
        messages.filter((row) => row.role === "user").map((row) => row.text),
      ),
      [...Array.from({ length: 70 }, (_, index) => text(index)), "the turn after it"],
    );
    for (const { messages } of calls) assert.isAtMost(JSON.stringify(messages).length, 16_000);
    assert.deepEqual(yield* reviewed, [{ ordinal: 2 }]);
  }).pipe(Effect.provide(services)),
);

it.effect("never takes a guest's words for the person's, sent on or steered in", () =>
  Effect.gen(function* () {
    const { sql, turns, calls, sweep } = yield* setup;
    const guest = { version: 1, records: [], guest: { name: "Sam" } };
    yield* turns(1, { text: "sent on for the guest", context: guest });
    yield* turns(1, { text: "from the person" });
    yield* sql`INSERT INTO orchestration_v2_projection_messages VALUES ('steer', 'chat', 'run-2',
      'user', 0, ${yield* now}, ${JSON.stringify({ createdBy: "user", text: "steered by the guest", context: guest })})`;
    yield* TestClock.adjust("15 minutes");
    yield* sweep;
    assert.deepEqual(
      calls.map(({ messages }) => messages),
      [
        [
          { role: "user", text: "from the person" },
          { role: "assistant", text: "Understood." },
        ],
      ],
    );
  }).pipe(Effect.provide(services)),
);

it.effect("backs off without consuming the window while the bot's project is missing", () =>
  Effect.gen(function* () {
    const { sql, turns, calls, sweep, restart } = yield* setup;
    yield* turns(20);
    const orphaned = yield* restart.pipe(
      Effect.provideService(ProjectStoreV2, { getShell: () => Effect.succeedNone } as never),
    );
    yield* orphaned.sweep;
    assert.deepEqual(
      yield* sql`SELECT reviewed_ordinal AS ordinal, review_failures AS failures FROM bot_memory_review_cursors`,
      [{ ordinal: 0, failures: 1 }],
    );
    yield* sweep;
    assert.equal(calls.length, 0);
    yield* TestClock.adjust("15 minutes");
    yield* sweep;
    assert.equal(calls.length, 1);
  }).pipe(Effect.provide(services)),
);

it.effect("protects user facts and concurrent edits and rejects credentials", () =>
  Effect.gen(function* () {
    const { turns, calls, sweep, write, respondWith, bots } = yield* setup;
    yield* write("locked", "Personal fact", "user");
    yield* write("edited", "Old fact", "bot");
    yield* write("obsolete", "Stale fact", "bot");
    yield* TestClock.adjust("1 minute");
    yield* turns(19, { text: "A".repeat(4_000) });
    yield* turns(1, { text: "Bearer abc-123.abc" });
    const finish = yield* Deferred.make<void>();
    const started = yield* Deferred.make<void>();
    respondWith(
      Deferred.succeed(started, undefined).pipe(
        Effect.andThen(Deferred.await(finish)),
        Effect.as({
          operations: [
            { type: "forget", id: "locked" },
            { type: "forget", id: "obsolete" },
            { type: "update", id: "edited", text: "Stale edit", inclusion: null },
            {
              type: "save",
              id: "secret",
              text: "sk-proj-0123456789abcdef",
              inclusion: "essential",
            },
            { type: "save", id: "food", text: "Likes mangoes", inclusion: null },
          ],
        } as const),
      ),
    );
    const running = yield* sweep.pipe(Effect.forkChild);
    yield* Deferred.await(started);
    yield* write("edited", "Changed during review", "user");
    yield* Deferred.succeed(finish, undefined);
    yield* Fiber.join(running);
    const input = JSON.stringify(calls[0]?.messages);
    assert.isAtMost(input.length, 16_000);
    assert.notInclude(input, "Bearer");
    const facts = yield* bots.memory(agentId);
    assert.deepEqual(facts.map((fact) => fact.text).toSorted(), [
      "Changed during review",
      "Likes mangoes",
      "Personal fact",
    ]);
    assert.equal(facts.find((fact) => fact.id === "food")?.inclusion, "searchable");
  }).pipe(Effect.provide(services)),
);

it.effect("interrupting a review leaves the window available and releases the sweep lock", () =>
  Effect.gen(function* () {
    const { turns, calls, sweep, respondWith } = yield* setup;
    yield* turns(20);
    const started = yield* Deferred.make<void>();
    respondWith(Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)));
    const running = yield* sweep.pipe(Effect.forkChild);
    yield* Deferred.await(started);
    yield* Fiber.interrupt(running);
    respondWith(Effect.succeed({ operations: [] }));
    yield* sweep;
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0], calls[1]);
  }).pipe(Effect.provide(services)),
);

it.effect("never sends a previous bot's chat to its replacement or delays the new chat", () =>
  Effect.gen(function* () {
    const { bots, sql, turns, calls, sweep, restart, respondWith } = yield* setup;
    yield* turns(20);
    // The sweep already selected the old thread when the agent id was reused.
    const replaced = yield* restart.pipe(
      Effect.provideService(Bots.BotService, {
        ...bots,
        get: (id) =>
          bots
            .get(id)
            .pipe(Effect.map((bot) => ({ ...bot, threadId: ThreadId.make("replacement") }))),
      }),
    );
    yield* replaced.sweep;
    assert.lengthOf(calls, 0);
    // A provider can also finish after the replacement. Its retry belongs to the old chat.
    respondWith(
      sql`UPDATE bots SET thread_id = 'replacement' WHERE agent_id = ${agentId}`.pipe(
        Effect.orDie,
        Effect.as(null),
      ),
    );
    yield* sweep;
    assert.lengthOf(calls, 1);
    assert.deepEqual(yield* sql`SELECT review_retry_at FROM bot_memory_review_cursors`, []);
  }).pipe(Effect.provide(services)),
);

it.effect("discards a review if its bot is replaced while waiting for the memory lock", () =>
  Effect.gen(function* () {
    const { bots, sql, turns, calls, restart, respondWith } = yield* setup;
    yield* turns(20);
    respondWith(
      Effect.succeed({
        operations: [{ type: "save", id: "food", text: "Likes mangoes", inclusion: null }],
      }),
    );
    const delayed = yield* restart.pipe(
      Effect.provideService(Bots.BotService, {
        ...bots,
        remember: (...args) =>
          sql`UPDATE bots SET thread_id = 'replacement' WHERE agent_id = ${agentId}`.pipe(
            Effect.orDie,
            Effect.andThen(bots.remember(...args)),
          ),
      }),
    );
    yield* delayed.sweep;
    assert.lengthOf(calls, 1);
    assert.deepEqual(yield* bots.memory(agentId), []);
    assert.deepEqual(yield* sql`SELECT review_retry_at FROM bot_memory_review_cursors`, []);
  }).pipe(Effect.provide(services)),
);

it.effect("backs off a failed review across restarts without consuming the window", () =>
  Effect.gen(function* () {
    const { turns, calls, sweep, restart, respondWith } = yield* setup;
    yield* turns(20);
    respondWith(
      Effect.fail(
        new TextGenerationError({ operation: "generateBotMemoryReview", detail: "Offline" }),
      ),
    );
    yield* sweep;
    const restored = yield* restart;
    yield* TestClock.adjust("14 minutes");
    yield* restored.sweep;
    assert.equal(calls.length, 1);
    yield* TestClock.adjust("1 minute");
    yield* restored.sweep;
    assert.equal(calls.length, 2);
    // Each failure doubles the wait.
    respondWith(Effect.succeed({ operations: [] }));
    yield* TestClock.adjust("29 minutes");
    yield* restored.sweep;
    assert.equal(calls.length, 2);
    yield* TestClock.adjust("1 minute");
    yield* restored.sweep;
    yield* restored.sweep;
    assert.equal(calls.length, 3);
    assert.deepEqual(calls[2], calls[0]);
  }).pipe(Effect.provide(services)),
);

it.effect("passes routine turns once and never reviews what a person told it and deleted", () =>
  Effect.gen(function* () {
    const { sql, bots, turns, calls, sweep, write } = yield* setup;
    yield* turns(3, { scheduledTaskId: "scheduled" });
    yield* sweep;
    assert.deepEqual(
      yield* sql`SELECT reviewed_ordinal AS ordinal FROM bot_memory_review_cursors`,
      [{ ordinal: 3 }],
    );
    yield* TestClock.adjust("1 minute");
    yield* turns(20, { text: "Remember: my address is 1 Main Street" });
    yield* write("address", "Lives at 1 Main Street", "user");
    yield* TestClock.adjust("1 minute");
    yield* bots.forget(agentId, "address", "user");
    yield* TestClock.adjust("15 minutes");
    yield* sweep;
    assert.equal(calls.length, 0);
  }).pipe(Effect.provide(services)),
);
