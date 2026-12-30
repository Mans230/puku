import { assert, it } from "@effect/vitest";
import {
  type OrchestrationV2DomainEvent,
  ProjectId,
  ProviderInstanceId,
  TextGenerationError,
  ThreadId,
} from "@t3tools/contracts";
import { TaskAgentId, type BotMemoryMode } from "@t3tools/tasks-contracts/v1";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import {
  ManagedProjectFolders,
  runExperimentalFeatureMigrations,
  type TextGeneration,
  ThreadManagementService,
  ThreadWorkspaceService,
} from "../../../../apps/server/src/extensionApi.ts";
import { TaskAgentService } from "../agents/TaskAgentService.ts";
import { makeBotGroups } from "../bots/BotGroups.ts";
import * as Bots from "../bots/BotService.ts";
import { TASK_MIGRATION_CONTRIBUTION } from "../persistence/migrations/index.ts";
import { TaskRepository } from "../persistence/TaskRepository.ts";
import { TaskRepositoryLive } from "../persistence/TaskRepositoryLive.ts";
import { SharedMemoryExtractor } from "./SharedMemoryExtractor.ts";
import { SharedMemoryService } from "./SharedMemoryService.ts";
import {
  insertBot,
  insertGroup,
  insertMessage,
  insertThread,
  insertTurn,
  learned,
  selectAccount,
  sharedMemoryLayer,
} from "./sharedMemoryTestkit.ts";
import { recordParticipation } from "./threadEligibility.ts";

type Input = TextGeneration.SharedMemoryExtractInput;

const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));
/** Advance beyond the retry delay. */
const settle = TestClock.adjust("6 minutes");
/** The settings row, and with it the moment learning starts from. */
const start = Effect.gen(function* () {
  const memory = yield* SharedMemoryService;
  const extractor = yield* SharedMemoryExtractor;
  yield* memory.status;
  yield* TestClock.adjust("1 minute");
  return { memory, extractor, sql: yield* SqlClient.SqlClient };
});
const keys = Effect.gen(function* () {
  const memory = yield* SharedMemoryService;
  return (yield* memory.list({ allProjects: true })).items
    .map((item) => item.current.subjectKey)
    .toSorted();
});
const cursor = (threadId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const [row] = yield* sql<{ ordinal: number; failures: number; retry: number }>`SELECT
      last_ordinal AS ordinal, failures, next_attempt_at AS retry
      FROM shared_memory_cursors WHERE thread_id = ${threadId}`;
    return row;
  });
/** What the person said, without the replies. */
const said = (input: Input) =>
  input.messages.flatMap((message) => (message.role === "user" ? [message.text] : []));

it.effect(
  "learns from bots, chats and Puku-managed groups, never from work an agent started",
  () => {
    const read: Array<string> = [];
    return Effect.gen(function* () {
      const { extractor, sql } = yield* start;
      const at = yield* now;
      const lineage = (relationshipToParent: string | null, extra: object = {}) => ({
        lineage: { parentThreadId: "chat", relationshipToParent, rootThreadId: "chat", ...extra },
      });
      yield* insertThread("chat");
      yield* insertThread("fork", { createdBy: "user", ...lineage("fork") });
      yield* insertThread("agent-fork", { createdBy: "agent", ...lineage("fork") });
      yield* insertThread("bot");
      yield* insertBot("bot", "bot");
      yield* insertThread("isolated");
      yield* insertBot("isolated", "isolated", "agent");
      yield* insertThread("child", lineage(null));
      yield* insertThread("legacy-child", { parentThreadId: "chat" });
      yield* insertThread("subagent", lineage("subagent"));
      yield* insertThread("side-chat", lineage("fork", { sideChat: true }));
      yield* insertThread("workflow", lineage(null, { workflowStep: true }));
      yield* insertThread("workflow-run", { workflowRun: { workflow: "ship", step: "test" } });
      yield* insertThread("bot-member:one");
      yield* insertThread("hidden", { sidebarHidden: true });
      yield* insertThread("task-run");
      yield* sql`INSERT INTO task_agent_runs
      (id, task_id, agent_id, thread_id, model_selection_json, status, started_at, completed_at)
      VALUES ('run', 'task', 'bot', 'task-run', '{}', 'completed', ${at}, ${at})`;
      yield* insertGroup("managed", ["bot"]);
      yield* insertGroup("mixed", ["bot", "isolated"]);
      const threads = yield* sql<{ id: string }>`SELECT thread_id AS id
      FROM orchestration_v2_projection_threads`;
      for (const { id } of threads) yield* insertTurn(id, 1, at, id);
      yield* settle;
      yield* extractor.sweep;
      yield* extractor.sweep;
      assert.deepEqual(read.toSorted(), ["bot", "bot-group:managed", "chat", "fork"]);
      // Asking for one by name is no way around it.
      for (const id of [
        "child",
        "agent-fork",
        "subagent",
        "task-run",
        "workflow",
        "isolated",
        "bot-group:mixed",
      ])
        yield* extractor.extractNow({ threadId: ThreadId.make(id) });
      assert.equal(read.length, 4);

      // The same answer decides what a turn is told and which tools it has.
      const memory = yield* SharedMemoryService;
      for (const { id } of threads) {
        const { eligible } = yield* memory.isThreadEligibleForSharedMemory(ThreadId.make(id));
        assert.equal(eligible, read.includes(id), id);
      }
    }).pipe(
      Effect.provide(
        sharedMemoryLayer((input) => {
          read.push(input.messages[0]!.text);
          return Effect.succeed({ operations: [] });
        }),
      ),
    );
  },
);

it.effect("reads only what was sent after learning was turned on, unless the person asks", () => {
  const read: Array<string> = [];
  return Effect.gen(function* () {
    const { memory, extractor } = yield* start;
    yield* insertThread("chat");
    yield* insertThread("archived", {}, yield* now);
    yield* insertTurn("chat", 1, yield* now, "before");
    yield* insertTurn("archived", 1, yield* now, "archived");
    yield* TestClock.adjust("1 minute");
    yield* memory.updateSettings({ autoLearn: false });
    yield* memory.updateSettings({ autoLearn: true });
    yield* settle;
    yield* extractor.sweep;
    assert.deepEqual(read, []);
    yield* extractor.extractNow();
    assert.deepEqual(read, ["before"]);
    yield* insertTurn("chat", 2, yield* now, "after");
    yield* settle;
    yield* extractor.sweep;
    assert.deepEqual(read, ["before", "after"]);
  }).pipe(
    Effect.provide(
      sharedMemoryLayer((input) => {
        read.push(...said(input));
        return Effect.succeed({ operations: [] });
      }),
    ),
  );
});

it.effect.each([
  ["shared memory off", { enabled: false }],
  ["ordinary chats off", { includeOrdinaryChats: false }],
  ["automatic learning off", { autoLearn: false }],
] as const)("%s while a chat is read discards the result and ends the sweep", ([, patch]) =>
  Effect.gen(function* () {
    const calls: Array<Input> = [];
    const reading = yield* Deferred.make<void>();
    const finish = yield* Deferred.make<void>();
    yield* Effect.gen(function* () {
      const { memory, extractor } = yield* start;
      for (const id of ["one", "two"]) {
        yield* insertThread(id);
        yield* insertTurn(id, 1, yield* now);
      }
      yield* settle;
      const sweep = yield* extractor.sweep.pipe(Effect.forkChild);
      yield* Deferred.await(reading);
      yield* memory.updateSettings(patch);
      yield* Deferred.succeed(finish, undefined);
      const result = yield* Fiber.join(sweep);
      assert.equal(result.changesApplied, 0);
      assert.equal(calls.length, 1);
      assert.deepEqual(yield* keys, []);
      assert.isUndefined(yield* cursor("one"));
    }).pipe(
      Effect.provide(
        sharedMemoryLayer((input) => {
          calls.push(input);
          return Deferred.succeed(reading, undefined).pipe(
            Effect.andThen(Deferred.await(finish)),
            Effect.as({ operations: [learned("density")] }),
          );
        }),
      ),
    );
  }),
);

it.effect("moving a chat cannot send its new project's profile to the old account", () => {
  const calls: Array<Input> = [];
  return Effect.gen(function* () {
    const { memory, extractor, sql } = yield* start;
    const threadId = yield* insertThread("moving");
    const projectId = ProjectId.make("destination");
    yield* memory.save({ ...learned("private", "Destination only"), projectId });
    yield* selectAccount(threadId, "account-a", "model-a");
    yield* insertTurn(threadId, 1, yield* now, "old evidence");
    yield* sql`UPDATE orchestration_v2_projection_threads SET project_id = ${projectId}
      WHERE thread_id = ${threadId}`;
    yield* selectAccount(threadId, "account-b", "model-b");
    yield* extractor.extractNow({ threadId });
    assert.lengthOf(calls, 0);
    yield* insertTurn(threadId, 2, yield* now, "new evidence");
    yield* settle;
    yield* extractor.sweep;
    assert.lengthOf(calls, 1);
    assert.equal(calls[0]!.modelSelection.instanceId, "account-b");
    assert.equal(calls[0]!.projectId, projectId);
    assert.deepEqual(said(calls[0]!), ["new evidence"]);
    assert.include(JSON.stringify(calls[0]!.currentProfile), "Destination only");
    assert.deepEqual(yield* keys, ["new-evidence", "private"]);
  }).pipe(
    Effect.provide(
      sharedMemoryLayer((input) => {
        calls.push(input);
        return Effect.succeed({
          operations: said(input).map((text) => ({ ...learned(text), scope: "project" as const })),
        });
      }),
    ),
  );
});

it.effect("an upgrade honors earlier accepted project moves, but ignores rejected ones", () => {
  const read: string[] = [];
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const threadId = yield* insertThread("moved");
    yield* insertTurn(threadId, 1, yield* now, "old project");
    yield* sql`CREATE TABLE orchestration_command_receipts (
      aggregate_kind TEXT, aggregate_id TEXT, command_type TEXT, status TEXT, accepted_at TEXT)`;
    yield* sql`INSERT INTO orchestration_command_receipts VALUES
      ('thread', ${threadId}, 'thread.workspace.move', 'accepted', ${yield* now})`;
    yield* TestClock.adjust("1 minute");
    yield* insertTurn(threadId, 2, yield* now, "current project");
    yield* sql`INSERT INTO orchestration_command_receipts VALUES
      ('thread', ${threadId}, 'thread.project.move', 'rejected', ${yield* now})`;
    yield* runExperimentalFeatureMigrations([TASK_MIGRATION_CONTRIBUTION]);
    yield* (yield* SharedMemoryExtractor).extractNow({ threadId });
    assert.deepEqual(read, ["current project"]);
  }).pipe(
    Effect.provide(
      sharedMemoryLayer((input) => {
        read.push(...said(input));
        return Effect.succeed({ operations: [] });
      }, 64),
    ),
  );
});

it.effect("063 keeps completion order for queued and tied turns across accounts", () => {
  const read: string[] = [];
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const threadId = yield* insertThread("queued");
    const at = yield* now;
    yield* insertTurn(threadId, 1, at, "already read");
    yield* insertTurn(threadId, 2, at, "queued");
    yield* selectAccount(threadId, "account-b", "model-b");
    yield* insertTurn(threadId, 3, at, "cursor");
    yield* insertTurn(threadId, 4, at, "same time, later ordinal");
    yield* TestClock.adjust("1 minute");
    const through = yield* now;
    yield* sql`UPDATE orchestration_v2_projection_runs SET completed_at = ${through}`;
    yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'queued', completed_at = NULL
      WHERE ordinal = 2`;
    yield* sql`INSERT INTO shared_memory_cursors (thread_id, last_ordinal, last_completed_at, updated_at)
      VALUES (${threadId}, 3, ${through}, ${through})`;
    yield* runExperimentalFeatureMigrations([TASK_MIGRATION_CONTRIBUTION]);
    yield* TestClock.adjust("1 minute");
    yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'completed', completed_at = ${yield* now}
      WHERE ordinal = 2`;
    const extractor = yield* SharedMemoryExtractor;
    yield* extractor.extractNow({ threadId });
    yield* extractor.extractNow({ threadId });
    assert.sameMembers(read, ["queued", "same time, later ordinal"]);
  }).pipe(
    Effect.provide(
      sharedMemoryLayer((input) => {
        read.push(...said(input));
        return Effect.succeed({ operations: [] });
      }, 62),
    ),
  );
});

it.effect("drops what it read when the chat moved to another provider meanwhile", () =>
  Effect.gen(function* () {
    const reading = yield* Deferred.make<void>();
    const finish = yield* Deferred.make<void>();
    yield* Effect.gen(function* () {
      const { extractor } = yield* start;
      yield* insertThread("chat");
      yield* insertTurn("chat", 1, yield* now);
      const running = yield* extractor.extractNow().pipe(Effect.forkChild);
      yield* Deferred.await(reading);
      yield* selectAccount("chat", "codex", "gpt");
      yield* Deferred.succeed(finish, undefined);
      assert.equal((yield* Fiber.join(running)).processedThreads, 0);
      assert.deepEqual(yield* keys, []);
    }).pipe(
      Effect.provide(
        sharedMemoryLayer(() =>
          Deferred.succeed(reading, undefined).pipe(
            Effect.andThen(Deferred.await(finish)),
            Effect.as({ operations: [learned("density")] }),
          ),
        ),
      ),
    );
  }),
);

it.effect.each(["sweep", "extractNow"] as const)(
  "%s reaches an eligible bot behind excluded and unavailable chats at once",
  (kind) =>
    Effect.gen(function* () {
      const { memory, extractor } = yield* start;
      yield* memory.updateSettings({ includeOrdinaryChats: false });
      yield* TestClock.adjust("1 minute");
      const unavailable = { modelSelection: { instanceId: "away", model: "m" } };
      const unsupported = { modelSelection: { instanceId: "opencode", model: "m" } };
      for (let i = 1; i <= 4; i++) {
        yield* insertThread(`chat-${i}`);
        yield* insertTurn(`chat-${i}`, 1, yield* now);
      }
      for (let i = 1; i <= 30; i++) {
        yield* insertThread(`away-${i}`, i % 2 ? unavailable : unsupported);
        yield* insertBot(`away-${i}`, `away-${i}`);
        yield* insertTurn(`away-${i}`, 1, yield* now);
      }
      yield* TestClock.adjust("1 minute");
      yield* insertThread("bot");
      yield* insertBot("bot", "bot");
      yield* insertTurn("bot", 1, yield* now);
      yield* settle;
      const result = yield* kind === "sweep" ? extractor.sweep : extractor.extractNow();
      assert.deepInclude(result, {
        processedThreads: 1,
        changesApplied: 1,
        unavailableThreads: 15,
        unsupportedThreads: 15,
      });
      assert.deepEqual(yield* keys, ["density"]);
      // A chat that cannot be read waits its turn instead of being asked again every sweep.
      assert.isAbove((yield* cursor("away-1"))!.retry, 0);
      assert.equal((yield* extractor.sweep).unavailableThreads, 0);
      assert.isUndefined(yield* cursor("chat-1"));
    }).pipe(
      Effect.provide(
        sharedMemoryLayer(({ modelSelection }) =>
          Effect.succeed(
            modelSelection.instanceId === "away"
              ? null
              : modelSelection.instanceId === "opencode"
                ? "unsupported"
                : { operations: [learned("density")] },
          ),
        ),
      ),
    ),
);

it.effect("reads long turns oldest first and leaves what did not fit for the next sweep", () => {
  const calls: Array<Input> = [];
  return Effect.gen(function* () {
    const { extractor } = yield* start;
    yield* insertThread("chat");
    for (let i = 1; i <= 16; i++)
      yield* insertTurn("chat", i, yield* now, `#${i} ${"x".repeat(4_000)}`);
    const people = (index: number) =>
      calls[index]!.messages.flatMap((row) =>
        row.role === "user" ? [Number(/^#(\d+)/u.exec(row.text)![1])] : [],
      );
    yield* settle;
    const read: Array<number> = [];
    while (read.length < 16) {
      yield* extractor.sweep;
      const turns = people(calls.length - 1);
      assert.isAbove(turns.length, 0);
      read.push(...turns);
      assert.equal((yield* cursor("chat"))?.ordinal, turns.at(-1));
      assert.isAtMost(JSON.stringify(calls.at(-1)!.messages).length, 14_000);
    }
    assert.isAbove(calls.length, 1);
    assert.deepEqual(
      read,
      Array.from({ length: 16 }, (_, index) => index + 1),
    );
  }).pipe(
    Effect.provide(
      sharedMemoryLayer((input) => {
        calls.push(input);
        return Effect.succeed({ operations: [] });
      }),
    ),
  );
});

it.effect("keeps its place when saving fails, and skips only what can never be saved", () =>
  Effect.gen(function* () {
    const { memory, extractor, sql } = yield* start;
    yield* insertThread("chat");
    yield* insertTurn("chat", 1, yield* now);
    yield* sql`CREATE TRIGGER broken BEFORE INSERT ON shared_memory_versions
      WHEN NEW.subject_key = 'second' BEGIN SELECT RAISE(ABORT, 'disk full'); END`;
    yield* settle;
    yield* extractor.sweep;
    // None of the batch is kept, so the next attempt starts clean.
    assert.deepEqual(yield* keys, []);
    assert.deepInclude(yield* cursor("chat"), { ordinal: 0, failures: 1 });
    assert.isNotNull((yield* memory.status).lastError);
    yield* sql`DROP TRIGGER broken`;
    yield* extractor.sweep;
    assert.deepEqual(yield* keys, []);
    yield* settle;
    yield* extractor.sweep;
    assert.deepEqual(yield* keys, ["first", "second"]);
    assert.deepInclude(yield* cursor("chat"), { ordinal: 1, failures: 0 });
    assert.isNull((yield* memory.status).lastError);
  }).pipe(
    Effect.provide(
      sharedMemoryLayer(() =>
        Effect.succeed({
          operations: [
            learned("first"),
            learned("secret", "password: hunter2"),
            learned("!!!"),
            learned("second"),
          ],
        }),
      ),
    ),
  ),
);

it.effect("backs off a failing provider and says why", () =>
  Effect.gen(function* () {
    const { memory, extractor } = yield* start;
    yield* insertThread("chat");
    yield* insertTurn("chat", 1, yield* now);
    yield* settle;
    assert.equal((yield* extractor.sweep).failedThreads, 1);
    assert.include((yield* memory.status).lastError ?? "", "Offline");
    assert.equal((yield* extractor.sweep).failedThreads, 0);
    yield* settle;
    assert.equal((yield* extractor.sweep).failedThreads, 1);
    assert.deepInclude(yield* cursor("chat"), { ordinal: 0, failures: 2 });
  }).pipe(
    Effect.provide(
      sharedMemoryLayer(() =>
        Effect.fail(
          new TextGenerationError({ operation: "generateSharedMemoryExtract", detail: "Offline" }),
        ),
      ),
    ),
  ),
);

it.effect("a chat from before the person forgot a fact cannot bring it back", () =>
  Effect.gen(function* () {
    const reading = yield* Deferred.make<void>();
    const finish = yield* Deferred.make<void>();
    yield* Effect.gen(function* () {
      const { memory, extractor } = yield* start;
      const forget = Effect.gen(function* () {
        const { item } = yield* memory.save(learned("density", "Likes dense lists"));
        yield* memory.forget({ id: item.current.id });
      });
      yield* insertThread("in-flight");
      yield* insertTurn("in-flight", 1, yield* now);
      const running = yield* extractor.extractNow().pipe(Effect.forkChild);
      yield* Deferred.await(reading);
      // Not read yet when the person forgets the fact.
      yield* insertThread("pending");
      yield* insertTurn("pending", 1, yield* now);
      yield* TestClock.adjust("1 minute");
      yield* forget;
      yield* Deferred.succeed(finish, undefined);
      assert.equal((yield* Fiber.join(running)).changesApplied, 0);
      yield* TestClock.adjust("1 minute");
      assert.equal((yield* extractor.extractNow()).changesApplied, 0);
      assert.deepEqual(yield* keys, []);
      // What the person says afterwards counts again.
      yield* insertTurn("pending", 2, yield* now);
      assert.equal((yield* extractor.extractNow()).changesApplied, 1);
      assert.deepEqual(yield* keys, ["density"]);
    }).pipe(
      Effect.provide(
        sharedMemoryLayer(() =>
          Deferred.succeed(reading, undefined).pipe(
            Effect.andThen(Deferred.await(finish)),
            Effect.as({ operations: [learned("density")] }),
          ),
        ),
      ),
    );
  }),
);

it.effect.each(["sweep", "extractNow"] as const)(
  "%s reads a chat's turns only through the account that answered them",
  (kind) => {
    const calls: Array<Input> = [];
    let available = false;
    return Effect.gen(function* () {
      const { extractor } = yield* start;
      yield* insertThread("chat");
      yield* selectAccount("chat", "account-a", "model-a");
      yield* insertTurn("chat", 1, yield* now, "said to A");
      yield* selectAccount("chat", "account-b", "model-b");
      const read = Effect.gen(function* () {
        yield* settle;
        yield* kind === "sweep" ? extractor.sweep : extractor.extractNow();
        const latest = calls
          .splice(0)
          .map((input) => ({ ...input.modelSelection, said: said(input) }));
        return latest.map(({ instanceId, model, said }) => ({ instanceId, model, said }));
      });
      const toA = { instanceId: "account-a", model: "model-a", said: ["said to A"] };
      assert.deepEqual(yield* read, [toA]);

      // The new account has its own place, so the one that cannot answer loses nothing.
      yield* insertTurn("chat", 2, yield* now, "said to B");
      const toB = { instanceId: "account-b", model: "model-b", said: ["said to B"] };
      yield* TestClock.adjust("15 minutes");
      assert.deepEqual(yield* read, [toA, toB]);
      available = true;
      yield* TestClock.adjust("15 minutes");
      assert.deepEqual(yield* read, [toA]);
      yield* TestClock.adjust("15 minutes");
      assert.deepEqual(yield* read, []);
    }).pipe(
      Effect.provide(
        sharedMemoryLayer((input) => {
          calls.push(input);
          const away = input.modelSelection.instanceId === "account-a" && !available;
          return Effect.succeed(away ? null : { operations: [] });
        }),
      ),
    );
  },
);

it.effect("reads a single turn longer than the budget in order, without losing a message", () => {
  const calls: Array<Input> = [];
  return Effect.gen(function* () {
    const { extractor } = yield* start;
    const text = (index: number) => `#${index} `.padEnd(260, "x");
    yield* insertThread("chat");
    yield* insertTurn("chat", 1, yield* now, text(0));
    for (let i = 1; i < 70; i++) {
      const at = DateTime.formatIso(DateTime.addDuration(yield* DateTime.now, `${i} millis`));
      yield* insertMessage("chat", 1, `steer-${i}`, at, { text: text(i) });
    }
    yield* insertTurn("chat", 2, yield* now, "the turn after it");
    yield* settle;
    yield* extractor.sweep;
    // The turn is not read to its end, so it does not count as read.
    assert.equal((yield* cursor("chat"))?.ordinal, 0);
    yield* extractor.sweep;
    yield* extractor.sweep;
    assert.deepEqual(calls.flatMap(said), [
      ...Array.from({ length: 70 }, (_, index) => text(index)),
      "the turn after it",
    ]);
    for (const { messages } of calls) assert.isAtMost(JSON.stringify(messages).length, 14_000);
    assert.equal((yield* cursor("chat"))?.ordinal, 2);
  }).pipe(
    Effect.provide(
      sharedMemoryLayer((input) => {
        calls.push(input);
        return Effect.succeed({ operations: [] });
      }),
    ),
  );
});

it.effect("never takes a guest's words for the person's, sent on or steered in", () => {
  const read: Array<string> = [];
  return Effect.gen(function* () {
    const { extractor } = yield* start;
    const guest = { context: { guest: { name: "Sam" } } };
    yield* insertThread("chat");
    yield* insertTurn("chat", 1, yield* now, "from the guest", guest);
    yield* insertTurn("chat", 2, yield* now, "from the person");
    yield* insertMessage("chat", 2, "steer", yield* now, {
      text: "steered by the guest",
      ...guest,
    });
    yield* settle;
    yield* extractor.sweep;
    yield* extractor.extractNow();
    assert.deepEqual(read, ["from the person"]);
  }).pipe(
    Effect.provide(
      sharedMemoryLayer((input) => {
        read.push(...said(input));
        return Effect.succeed({ operations: [] });
      }),
    ),
  );
});

it.effect("shows a chat's error until that chat is read, whatever happens to the others", () => {
  let broken = true;
  return Effect.gen(function* () {
    const { memory, extractor, sql } = yield* start;
    const error = Effect.map(memory.status, (status) => status.lastError);
    yield* insertThread("a");
    yield* insertTurn("a", 1, yield* now, "a");
    yield* settle;
    yield* extractor.sweep;
    assert.equal(yield* error, "Offline");

    yield* insertThread("b");
    yield* insertTurn("b", 1, yield* now, "b");
    yield* TestClock.adjust("5 minutes");
    yield* sql`UPDATE shared_memory_cursors SET next_attempt_at = 9e15 WHERE thread_id = 'a'`;
    assert.deepInclude(yield* extractor.sweep, { processedThreads: 1, failedThreads: 0 });
    assert.equal(yield* error, "Offline");
    // An archived chat is not read, and one that comes back still has to be.
    yield* sql`UPDATE orchestration_v2_projection_threads SET archived_at = 'now' WHERE thread_id = 'a'`;
    assert.isNull(yield* error);
    yield* sql`UPDATE orchestration_v2_projection_threads SET archived_at = NULL`;
    assert.equal(yield* error, "Offline");

    broken = false;
    assert.equal((yield* extractor.extractNow()).processedThreads, 1);
    assert.isNull(yield* error);
  }).pipe(
    Effect.provide(
      sharedMemoryLayer((input) =>
        broken && said(input)[0] === "a"
          ? Effect.fail(
              new TextGenerationError({
                operation: "generateSharedMemoryExtract",
                detail: "Offline",
              }),
            )
          : Effect.succeed({ operations: [] }),
      ),
    ),
  );
});

it.effect(
  "a bot or group left out until now is read from here on, and ordinary chats apart",
  () => {
    const read: Array<string> = [];
    return Effect.gen(function* () {
      const { memory, extractor, sql } = yield* start;
      const mode = (memoryMode: string) =>
        sql`UPDATE bots SET memory_mode = ${memoryMode} WHERE agent_id = 'isolated'`.pipe(
          Effect.andThen(recordParticipation(sql)),
        );
      yield* insertThread("bot");
      yield* insertBot("bot", "bot");
      yield* insertThread("isolated");
      yield* insertBot("isolated", "isolated", "agent");
      const group = yield* insertGroup("mixed", ["bot", "isolated"]);
      yield* insertTurn("isolated", 1, yield* now, "private to its agent");
      yield* insertTurn(group, 1, yield* now, "private to the group");
      yield* insertTurn("bot", 1, yield* now, "pending");
      yield* TestClock.adjust("1 minute");
      // Ordinary chats have their own switch. Using it leaves what the bot has pending alone.
      yield* memory.updateSettings({ includeOrdinaryChats: false });
      yield* memory.updateSettings({ includeOrdinaryChats: true });
      yield* mode("upcomputer");
      yield* settle;
      yield* extractor.sweep;
      yield* extractor.extractNow();
      assert.deepEqual(read, ["pending"]);

      yield* insertTurn("isolated", 2, yield* now, "shared");
      yield* insertTurn(group, 2, yield* now, "shared by the group");
      yield* settle;
      yield* extractor.sweep;
      assert.sameMembers(read, ["pending", "shared", "shared by the group"]);
    }).pipe(
      Effect.provide(
        sharedMemoryLayer((input) => {
          read.push(...said(input));
          return Effect.succeed({ operations: [] });
        }),
      ),
    );
  },
);

it.effect("saving a bot or a group never lets in what was said before", () => {
  const read: Array<string> = [];
  const projectId = ProjectId.make("project");
  const modelSelection = { instanceId: ProviderInstanceId.make("claudeAgent"), model: "opus" };
  const chat = {
    projectId,
    title: "Bot",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    worktreePath: null,
    deletedAt: null,
    archivedAt: null,
  };
  const layer = Bots.layer.pipe(
    Layer.provideMerge(TaskRepositoryLive),
    Layer.provideMerge(
      sharedMemoryLayer((input) => {
        read.push(...said(input));
        return Effect.succeed({ operations: [] });
      }),
    ),
    Layer.provide([
      Layer.succeed(ThreadManagementService, {
        hasReceipt: () => Effect.succeed(false),
        dispatch: () => Effect.succeed({}),
        getThreadRecords: () => Effect.succeed({ thread: chat, runs: [], runtimeRequests: [] }),
        getThreadShell: () => Effect.succeed(null),
        sendToThread: () => Effect.succeed({}),
      } as never),
      Layer.succeed(ManagedProjectFolders, {
        isScratchProject: () => Effect.succeed(false),
      } as never),
      Layer.succeed(ThreadWorkspaceService, {} as never),
      Layer.succeed(TaskAgentService, {} as never),
      FileSystem.layerNoop({}),
    ]),
  );
  return Effect.gen(function* () {
    const { extractor, sql } = yield* start;
    const bots = yield* Bots.BotService;
    const repository = yield* TaskRepository;
    const groups = makeBotGroups(sql, repository, {} as never, Effect.succeed("unused"));
    const save = (id: string, memoryMode: BotMemoryMode) =>
      bots.save({
        id: TaskAgentId.make(id),
        name: id,
        projectId,
        allowedProjectIds: [projectId],
        config: { role: "Assistant", instructions: "Help.", modelSelection },
        memoryMode,
      });
    const saveGroup = (memberIds: ReadonlyArray<string>, expectedUpdatedAt: string | null) =>
      groups.saveGroup({
        id: "team",
        projectId,
        name: "Team",
        description: "",
        memberIds: memberIds.map((id) => TaskAgentId.make(id)),
        presidentId: null,
        expectedUpdatedAt,
      });
    const chats = ["bot-chat:own", "bot-chat:managed", "bot-group:team"];
    for (const id of chats) yield* insertThread(id);
    let turn = 0;
    const talk = (what: string) =>
      Effect.gen(function* () {
        turn += 1;
        for (const id of chats) yield* insertTurn(id, turn, yield* now, `${what} in ${id}`);
        yield* TestClock.adjust("1 minute");
      });
    const learn = Effect.gen(function* () {
      yield* settle;
      yield* extractor.sweep;
      yield* extractor.extractNow();
      return read.splice(0).toSorted();
    });

    yield* save("own", "agent");
    yield* save("managed", "upcomputer");
    const team = yield* saveGroup(["own", "managed"], null);
    yield* groups.attachChat(team, ThreadId.make("bot-group:team"));
    yield* talk("before");
    assert.deepEqual(yield* learn, ["before in bot-chat:managed"]);

    // The group is let in by who is in it, and the bot by its own setting.
    const reduced = yield* saveGroup(["managed"], team.updatedAt);
    yield* save("own", "upcomputer");
    assert.deepEqual(yield* learn, []);
    yield* talk("after");
    assert.deepEqual(yield* learn, chats.map((id) => `after in ${id}`).toSorted());

    // A paused bot takes part in nothing until it is resumed, and neither does its group.
    const pause = (enabled: boolean) =>
      bots
        .get(TaskAgentId.make("managed"))
        .pipe(Effect.flatMap(({ agent }) => repository.upsertAgent({ ...agent, enabled })));
    yield* pause(false);
    yield* talk("paused");
    yield* pause(true);
    assert.deepEqual(yield* learn, ["paused in bot-chat:own"]);

    // Deleting a left-out bot lets its group in and leaves an ordinary chat, from that moment.
    yield* save("own", "agent");
    yield* saveGroup(["own", "managed"], reduced.updatedAt);
    yield* talk("with it");
    yield* repository.deleteAgent({ id: TaskAgentId.make("own") });
    yield* TestClock.adjust("1 second");
    yield* talk("without it");
    assert.deepEqual(
      yield* learn,
      [...chats.map((id) => `without it in ${id}`), "with it in bot-chat:managed"].toSorted(),
    );
  }).pipe(Effect.provide(layer));
});

it.effect("drops what it read when the bot left and rejoined shared memory meanwhile", () =>
  Effect.gen(function* () {
    const reading = yield* Deferred.make<void>();
    const finish = yield* Deferred.make<void>();
    yield* Effect.gen(function* () {
      const { extractor, sql } = yield* start;
      yield* insertThread("bot");
      yield* insertBot("bot", "bot");
      yield* insertTurn("bot", 1, yield* now);
      yield* TestClock.adjust("1 minute");
      const running = yield* extractor.extractNow().pipe(Effect.forkChild);
      yield* Deferred.await(reading);
      for (const memoryMode of ["agent", "upcomputer"]) {
        yield* sql`UPDATE bots SET memory_mode = ${memoryMode}`;
        yield* recordParticipation(sql);
      }
      yield* Deferred.succeed(finish, undefined);
      assert.equal((yield* Fiber.join(running)).processedThreads, 0);
      assert.deepEqual(yield* keys, []);
      assert.equal((yield* extractor.extractNow()).processedThreads, 0);
    }).pipe(
      Effect.provide(
        sharedMemoryLayer(() =>
          Deferred.succeed(reading, undefined).pipe(
            Effect.andThen(Deferred.await(finish)),
            Effect.as({ operations: [learned("density")] }),
          ),
        ),
      ),
    );
  }),
);

it.effect("debounces completed human turns without waiting for the recovery sweep", () =>
  Effect.gen(function* () {
    const { extractor } = yield* start;
    const queue = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
    yield* extractor.run(Stream.fromQueue(queue)).pipe(Effect.forkChild);
    yield* TestClock.adjust("1 second");
    const threadId = yield* insertThread("new-chat");
    for (const ordinal of [1, 2]) {
      yield* insertTurn(threadId, ordinal, yield* now);
      yield* Queue.offer(queue, {
        type: "run.updated",
        threadId,
        payload: { threadId, status: "completed", userMessageId: `${threadId}/${ordinal}/user` },
      } as OrchestrationV2DomainEvent);
      yield* TestClock.adjust("6 seconds");
    }
    assert.deepEqual(yield* keys, []);
    yield* TestClock.adjust("6 seconds");
    assert.deepEqual(yield* keys, ["cli"]);
    assert.equal((yield* cursor(threadId))?.ordinal, 2);
  }).pipe(
    Effect.provide(sharedMemoryLayer(() => Effect.succeed({ operations: [learned("cli")] }))),
  ),
);

it.effect("compares each operation's own evidence with forgets and newer saves", () =>
  Effect.gen(function* () {
    const { memory, extractor } = yield* start;
    const chat = yield* insertThread("mixed");
    yield* insertTurn(chat, 1, yield* now, "Old preference");
    yield* TestClock.adjust("1 minute");
    for (const key of ["old", "new"]) {
      const { item } = yield* memory.save(learned(key));
      yield* memory.forget({ id: item.current.id });
    }
    yield* memory.save(learned("explicit", "Newer"), { owner: "system" });
    yield* TestClock.adjust("1 minute");
    yield* insertTurn(chat, 2, yield* now, "New preference");
    assert.equal((yield* extractor.extractNow()).changesApplied, 1);
    assert.deepEqual(yield* keys, ["explicit", "new"]);
    assert.equal((yield* memory.search({ query: "explicit" }))[0]?.value, "Newer");
  }).pipe(
    Effect.provide(
      sharedMemoryLayer(() =>
        Effect.succeed({
          operations: [
            learned("old"),
            { ...learned("new"), evidenceIndex: 2 },
            learned("explicit", "Older"),
            { ...learned("explicit"), type: "retire" as const },
            { ...learned("assistant"), evidenceIndex: 1 },
          ],
        }),
      ),
    ),
  ),
);
