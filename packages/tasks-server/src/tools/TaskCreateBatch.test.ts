import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import {
  TaskAgentId,
  TaskAgentRunId,
  TaskId,
  TaskTag,
  type TaskAgent,
  type TaskChange,
} from "@t3tools/tasks-contracts/v1";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import {
  ManagedProjectFolders,
  ProjectStoreV2,
  runExperimentalFeatureMigrations,
  ThreadManagementService,
  ThreadWorkspaceService,
} from "../../../../apps/server/src/extensionApi.ts";
import ScheduledTasksMigration from "../../../../apps/server/src/persistence/Migrations/OrchestrationV2/ScheduledTasks.ts";
import * as ServerSettings from "../../../../apps/server/src/serverSettings.ts";
import {
  TaskAgentService,
  type TaskAgentServiceShape,
  type TaskChangedInput,
} from "../agents/TaskAgentService.ts";
import {
  TaskToolContextResolver,
  type TaskToolContextResolverShape,
} from "../context/TaskToolContextResolver.ts";
import { layer as BotServiceLayer } from "../bots/BotService.ts";
import { BotWorkOwner } from "../bots/BotWorkOwner.ts";
import { InboxProject } from "../inbox/InboxProject.ts";
import { AllChatsInstructionsLive } from "../persistence/AllChatsInstructions.ts";
import { TaskPersistenceSqlError } from "../persistence/Errors.ts";
import { TASK_MIGRATION_CONTRIBUTION } from "../persistence/migrations/index.ts";
import { TaskPromptSettingsStoreLive } from "../persistence/TaskPromptSettingsStore.ts";
import { TaskRepository, type TaskRepositoryShape } from "../persistence/TaskRepository.ts";
import { TaskRepositoryLive } from "../persistence/TaskRepositoryLive.ts";
import { TaskScheduleService } from "../schedule/TaskScheduleService.ts";
import { TASK_TOOL_SPECS } from "./TaskToolDefinitions.ts";
import { TaskToolService, TaskToolServiceLive } from "./TaskToolService.ts";
import type { TaskToolInvocationContext } from "./TaskToolTypes.ts";
import { InstructionUpdatesService } from "../instructionUpdates/InstructionUpdatesService.ts";

const project = ProjectId.make("project-1");
const inbox = ProjectId.make("project-inbox");
const chatThread = ThreadId.make("thread-chat");
const chat: TaskToolInvocationContext = {
  source: "provider",
  mutationPolicy: "allow",
  threadId: chatThread,
};

/**
 * Fresh storage and the task tools, with agent scheduling recorded. `wrap`
 * changes the repository the tools see, e.g. to fail one write. `beforeResolve`
 * runs before a call's project resolves, after its first checks.
 */
function harness(
  wrap: (repository: TaskRepositoryShape) => TaskRepositoryShape = (r) => r,
  options: {
    readonly resolvesProject?: boolean;
    readonly beforeResolve?: Effect.Effect<void>;
  } = {},
) {
  const scheduled: TaskChangedInput[] = [];
  const agents = {
    scheduleTaskChanged: (input: TaskChangedInput) => Effect.sync(() => void scheduled.push(input)),
    scheduleAgentChanged: () => Effect.void,
  } as unknown as TaskAgentServiceShape;
  // Every chat is titled "Old title" and idle in the project; thread commands are only recorded.
  const dispatched: Array<{
    readonly type: string;
    readonly commandId?: string;
    readonly threadId?: string;
    title?: string;
    readonly runtimeMode?: string;
    readonly interactionMode?: string;
  }> = [];
  const threadModes = new Map<string, { runtimeMode: string; interactionMode: string }>();
  const threads = {
    getThreadShell: (threadId: ThreadId) =>
      Effect.succeed({
        id: threadId,
        projectId: project,
        ...(threadModes.get(threadId) ?? {
          runtimeMode: "approval-required",
          interactionMode: "default",
        }),
      }),
    getThreadRecords: (threadId: ThreadId) =>
      Effect.succeed({
        thread: {
          id: threadId,
          title: "Old title",
          projectId: project,
          deletedAt: null,
          ...(threadModes.get(threadId) ?? {
            runtimeMode: "approval-required",
            interactionMode: "default",
          }),
        },
        runs: [],
        runtimeRequests: [],
      }),
    hasReceipt: (commandId: string) =>
      Effect.succeed(dispatched.some((command) => command.commandId === commandId)),
    dispatch: (command: (typeof dispatched)[number]) =>
      Effect.sync(() => {
        dispatched.push(command);
        if (command.threadId && command.type === "thread.create") {
          threadModes.set(command.threadId, {
            runtimeMode: command.runtimeMode ?? "full-access",
            interactionMode: command.interactionMode ?? "default",
          });
        } else if (
          command.threadId &&
          command.type === "thread.runtime-mode.set" &&
          command.runtimeMode
        ) {
          const prev = threadModes.get(command.threadId) ?? {
            runtimeMode: "full-access",
            interactionMode: "default",
          };
          threadModes.set(command.threadId, { ...prev, runtimeMode: command.runtimeMode });
        } else if (
          command.threadId &&
          command.type === "thread.interaction-mode.set" &&
          command.interactionMode
        ) {
          const prev = threadModes.get(command.threadId) ?? {
            runtimeMode: "full-access",
            interactionMode: "default",
          };
          threadModes.set(command.threadId, { ...prev, interactionMode: command.interactionMode });
        }
      }),
  };
  const database = Layer.effectDiscard(
    Effect.andThen(
      ScheduledTasksMigration,
      runExperimentalFeatureMigrations([TASK_MIGRATION_CONTRIBUTION]),
    ),
  ).pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })));
  const storage = Layer.mergeAll(TaskRepositoryLive, TaskPromptSettingsStoreLive).pipe(
    Layer.provideMerge(AllChatsInstructionsLive),
    Layer.provideMerge(
      Layer.mergeAll(
        database,
        NodeServices.layer,
        NodeCrypto.layer,
        ServerSettings.layerTest({ customInstructions: "" }),
      ),
    ),
  );
  const resolver: TaskToolContextResolverShape = {
    resolve: () =>
      (options.beforeResolve ?? Effect.void).pipe(
        Effect.as({
          projects: [],
          ...(options.resolvesProject === false
            ? {}
            : { resolvedProject: { project: { id: project, title: "Project" } } }),
        } as never),
      ),
  };
  const toolRepository = Layer.effect(
    TaskRepository,
    Effect.gen(function* () {
      return wrap(yield* TaskRepository);
    }),
  );
  const layer = TaskToolServiceLive.pipe(
    Layer.provide(toolRepository),
    Layer.provideMerge(
      BotServiceLayer.pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            storage,
            Layer.succeed(TaskToolContextResolver, resolver),
            Layer.succeed(TaskAgentService, agents),
            Layer.succeed(ThreadManagementService, threads as never),
            Layer.succeed(ProjectStoreV2, {
              getShell: () => Effect.succeedSome({}),
            } as never),
            Layer.succeed(InboxProject, { ensure: Effect.succeed(inbox) }),
            Layer.succeed(TaskScheduleService, {} as never),
            Layer.succeed(InstructionUpdatesService, {} as never),
            Layer.succeed(ManagedProjectFolders, {} as never),
            Layer.succeed(ThreadWorkspaceService, {} as never),
          ),
        ),
      ),
    ),
  );
  const create = (args: Record<string, unknown>, context: TaskToolInvocationContext = chat) =>
    Effect.gen(function* () {
      return yield* (yield* TaskToolService).call({ name: "task_create", args, context });
    });
  const update = (args: Record<string, unknown>, context: TaskToolInvocationContext = chat) =>
    Effect.gen(function* () {
      return yield* (yield* TaskToolService).call({ name: "task_update", args, context });
    });
  // From the bottom: new tasks go on top, so this is the order they were created in.
  const stored = Effect.gen(function* () {
    return yield* (yield* TaskRepository).search({ limit: 50, kind: "all", from: "bottom" });
  });
  return { layer, scheduled, dispatched, threadModes, create, update, stored };
}

const item = (title: string, status: string, extra: Record<string, unknown> = {}) => ({
  title,
  description: `Do ${title}.`,
  status,
  audience: "agent",
  ...extra,
});

it.effect(
  "a tasks list is created in order, each with its own fields, and each scheduled once",
  () => {
    const { layer, scheduled, create, stored } = harness();
    return Effect.gen(function* () {
      const earlier = yield* create(item("earlier", "Done"));
      assert.isFalse(earlier.isError, earlier.text);
      scheduled.length = 0;

      const result = yield* create({
        tasks: [
          item("first", "To Do", { tags: ["dev"], metadata: { targetAgentId: "agent-dev" } }),
          item("second", "Backlog", { tags: ["dev"] }),
          item("third", "Backlog", { notBefore: "2026-10-12T09:00:00+02:00" }),
        ],
      });
      assert.isFalse(result.isError, result.text);
      const created = JSON.parse(result.text).tasks;
      assert.deepStrictEqual(
        created.map(({ title, status, tags }: Record<string, unknown>) => [title, status, tags]),
        [
          ["first", "To Do", ["dev"]],
          ["second", "Backlog", ["dev"]],
          ["third", "Backlog", []],
        ],
      );
      // The caller wrote the descriptions; the result leaves them out.
      assert.notProperty(created[0], "description");
      assert.equal(created[2].notBefore, "2026-10-12T07:00:00.000Z");

      // New tasks go to the top, the list's first task lowest: queues run
      // from the bottom, so the list runs in the order given.
      const repository = yield* TaskRepository;
      assert.deepStrictEqual(
        (yield* repository.search({})).map(({ title }) => title),
        ["third", "second", "first", "earlier"],
      );
      const queue = yield* repository.search({ tags: ["dev"], from: "bottom" });
      assert.deepStrictEqual(
        queue.map(({ title }) => title),
        ["first", "second"],
      );
      const tasks = yield* stored;
      assert.deepStrictEqual(
        tasks.map(({ title }) => title),
        ["earlier", "first", "second", "third"],
      );
      const ranks = tasks.map(({ rank }) => rank);
      assert.deepStrictEqual(ranks, ranks.toSorted().toReversed());
      assert.equal(new Set(ranks).size, ranks.length);
      const first = tasks[1]!;
      assert.equal(first.description, "Do first.");
      assert.deepStrictEqual(first.metadata, { targetAgentId: "agent-dev" });
      assert.equal(first.projectId, project);
      assert.equal(first.sourceThreadId, chatThread);
      assert.equal(tasks[2]!.metadata, null);

      assert.deepStrictEqual(
        scheduled.map(({ task, reason }) => [task.title, reason]),
        [
          ["first", "created"],
          ["second", "created"],
          ["third", "created"],
        ],
      );
    }).pipe(Effect.provide(layer));
  },
);

it.effect("the calling thread is the source, whatever thread id a fork copied from history", () => {
  const { layer, create, stored } = harness();
  // A fork repeats its parent's calls, including the parent's thread id.
  const parent = { sourceThreadId: "thread-parent" };
  const fork: TaskToolInvocationContext = { ...chat, threadId: ThreadId.make("thread-fork") };
  return Effect.gen(function* () {
    const one = yield* create(item("one", "To Do", parent), fork);
    assert.isFalse(one.isError, one.text);
    const list = yield* create(
      { tasks: [item("two", "To Do", parent), item("three", "To Do", { sourceThreadId: null })] },
      fork,
    );
    assert.isFalse(list.isError, list.text);
    // Without a calling thread there is nothing better than the given one.
    const unbound = yield* create(item("four", "To Do", parent), {
      source: "mcp",
      mutationPolicy: "allow",
    });
    assert.isFalse(unbound.isError, unbound.text);

    assert.deepStrictEqual(
      (yield* stored).map(({ title, sourceThreadId, rootThreadId }) => [
        title,
        sourceThreadId,
        rootThreadId,
      ]),
      [
        ["one", "thread-fork", "thread-fork"],
        ["two", "thread-fork", "thread-fork"],
        // An explicit null still opts out of reports.
        ["three", null, "thread-fork"],
        ["four", "thread-parent", "thread-parent"],
      ],
    );
  }).pipe(Effect.provide(layer));
});

it.effect("an invalid list names the failing item and creates nothing", () => {
  const { layer, scheduled, create, stored } = harness();
  return Effect.gen(function* () {
    const refused = (args: Record<string, unknown>, expected: RegExp) =>
      Effect.gen(function* () {
        const result = yield* create(args);
        assert.isTrue(result.isError);
        assert.match(result.text, expected);
        assert.match(result.text, /No task was created/);
      });

    yield* refused(
      { tasks: [item("ok", "To Do"), item("bad", "")] },
      /^tasks\[1\] \("bad"\) is invalid: /,
    );
    yield* refused({ tasks: [item("ok", "To Do"), { status: "To Do" }] }, /^tasks\[1\] is invalid/);
    yield* refused(
      { tasks: [item("ok", "To Do"), item("ok", "Backlog", { notBefore: "tomorrow" })] },
      /^tasks\[1\] \("ok"\)/,
    );
    yield* refused({ title: "stray", tasks: [item("ok", "To Do")] }, /Move title into the items/);
    yield* refused({ tasks: [] }, /1 to 50 tasks; got 0/);
    yield* refused(
      { tasks: [item("a", "To Do", { id: "same" }), item("b", "To Do", { id: "same" })] },
      /'same' appears more than once/,
    );

    assert.lengthOf(yield* stored, 0);
    assert.lengthOf(scheduled, 0);
  }).pipe(Effect.provide(layer));
});

it.effect("a write failing partway rolls back the whole list and schedules nothing", () => {
  let upserts = 0;
  const { layer, scheduled, create, stored } = harness((repository) => ({
    ...repository,
    // The second task is written, then its write fails inside the transaction.
    upsert: (task) =>
      repository
        .upsert(task)
        .pipe(
          Effect.andThen((saved) =>
            ++upserts === 2
              ? Effect.fail(new TaskPersistenceSqlError({ operation: "test", detail: "disk full" }))
              : Effect.succeed(saved),
          ),
        ),
  }));
  return Effect.gen(function* () {
    const result = yield* create({
      tasks: [item("a", "To Do"), item("b", "Backlog"), item("c", "Backlog")],
    });
    assert.isTrue(result.isError);
    assert.match(result.text, /disk full/);
    assert.equal(upserts, 2);
    assert.lengthOf(yield* stored, 0);
    assert.lengthOf(scheduled, 0);
  }).pipe(Effect.provide(layer));
});

it.effect("a dry run previews the list without writing", () => {
  const { layer, scheduled, create, stored } = harness();
  return Effect.gen(function* () {
    const result = yield* create(
      { tasks: [item("a", "To Do"), item("b", "Backlog")] },
      { ...chat, mutationPolicy: "deny" },
    );
    assert.isFalse(result.isError, result.text);
    const preview = JSON.parse(result.text);
    assert.isTrue(preview.dryRun);
    // A dry run must not read as success to the model that relays it.
    assert.match(preview.notice, /^Nothing was saved/);
    const planPreview = JSON.parse(
      (yield* create(
        { tasks: [item("a", "To Do")] },
        { ...chat, mutationPolicy: "deny", interactionMode: "plan" },
      )).text,
    );
    assert.match(planPreview.notice, /^Plan mode: nothing was saved/);
    assert.deepStrictEqual(
      preview.tasks.map(({ title }: { title: string }) => title),
      ["a", "b"],
    );
    assert.lengthOf(yield* stored, 0);
    assert.lengthOf(scheduled, 0);
  }).pipe(Effect.provide(layer));
});

it.effect("a list sets each item's audience, and routines are the user's", () => {
  const { layer, create, stored } = harness();
  return Effect.gen(function* () {
    const refused = yield* create({
      tasks: [item("habit", "To Do", { kind: "routine", audience: "agent" })],
    });
    assert.isTrue(refused.isError);
    assert.match(refused.text, /^tasks\[0\] \("habit"\) is invalid: /);
    assert.lengthOf(yield* stored, 0);

    const result = yield* create({
      tasks: [
        item("agent work", "To Do"),
        item("my errand", "To Do", { audience: "person" }),
        item("weekly review", "To Do", { kind: "routine", audience: "person" }),
      ],
    });
    assert.isFalse(result.isError, result.text);
    // The result says whose each task is and where it shows.
    const { shownIn, tasks: created } = JSON.parse(result.text);
    assert.deepStrictEqual(
      created.map(({ audience }: { audience: string }) => audience),
      ["agent", "person", "person"],
    );
    assert.match(shownIn.person, /user's planner/);
    assert.match(shownIn.agent, /agents' table/);
    assert.deepStrictEqual(
      (yield* stored).map(({ title, audience, kind }) => [title, audience, kind]),
      [
        ["agent work", "agent", "task"],
        ["my errand", "person", "task"],
        ["weekly review", "person", "routine"],
      ],
    );
  }).pipe(Effect.provide(layer));
});

it.effect("without a project, a list of person tasks goes to the Inbox", () => {
  const { layer, create, stored } = harness((r) => r, { resolvesProject: false });
  return Effect.gen(function* () {
    const mixed = yield* create({
      tasks: [item("mine", "To Do", { audience: "person" }), item("agent's", "To Do")],
    });
    assert.isTrue(mixed.isError);
    assert.match(mixed.text, /so no task was created/);
    assert.lengthOf(yield* stored, 0);

    const result = yield* create({
      tasks: [
        item("mine", "To Do", { audience: "person" }),
        item("also mine", "To Do", { kind: "routine", audience: "person" }),
      ],
    });
    assert.isFalse(result.isError, result.text);
    assert.deepStrictEqual(
      (yield* stored).map(({ title, projectId }) => [title, projectId]),
      [
        ["mine", inbox],
        ["also mine", inbox],
      ],
    );
  }).pipe(Effect.provide(layer));
});

it.effect("a task without an audience is refused, alone or in a list", () => {
  const { layer, create, stored } = harness();
  return Effect.gen(function* () {
    const { audience: _audience, ...unassigned } = item("call the bank", "To Do");
    const single = yield* create(unassigned);
    assert.isTrue(single.isError);
    assert.match(single.text, /^audience is required: person when the user does the task/);
    assert.match(single.text, /No task was created/);

    const listed = yield* create({ tasks: [item("ok", "To Do"), unassigned] });
    assert.isTrue(listed.isError);
    assert.match(listed.text, /^tasks\[1\] \("call the bank"\) is invalid: audience is required/);
    assert.lengthOf(yield* stored, 0);
  }).pipe(Effect.provide(layer));
});

it.effect("one task's result names its audience and where it shows", () => {
  const { layer, create } = harness();
  return Effect.gen(function* () {
    const mine = JSON.parse(
      (yield* create(item("call the bank", "To Do", { audience: "person" }))).text,
    );
    assert.equal(mine.audience, "person");
    assert.match(mine.shownIn, /^Person task: shown in the user's planner/);
    assert.equal(mine.task.audience, "person");
    const theirs = JSON.parse((yield* create(item("fix the build", "To Do"))).text);
    assert.equal(theirs.audience, "agent");
    assert.match(theirs.shownIn, /^Agent task: shown in the agents' table/);
  }).pipe(Effect.provide(layer));
});

it("the task_create schema requires every listed task's audience and explains it", () => {
  const schema = TASK_TOOL_SPECS.find(({ name }) => name === "task_create")?.inputSchema as {
    properties: {
      audience: { enum: string[]; description: string };
      tasks: { items: { required: string[] } };
    };
  };
  assert.include(schema.properties.tasks.items.required, "audience");
  assert.deepStrictEqual(schema.properties.audience.enum, ["person", "agent"]);
  assert.match(schema.properties.audience.description, /^Required\./);
  assert.include(schema.properties.audience.description, '"for me"');
  assert.notInclude(schema.properties.audience.description, "default");
});

it.effect("a person task is To Do or Done on create, in a list and on update", () => {
  const { layer, create, update, stored } = harness();
  return Effect.gen(function* () {
    const mine = (title: string, status: string) => item(title, status, { audience: "person" });
    const single = yield* create(mine("deferred", "Backlog"));
    assert.isTrue(single.isError);
    assert.match(single.text, /person task's status is "To Do" \(open\) or "Done", not "Backlog"/);
    assert.match(single.text, /leave it unscheduled or set notBefore/);
    const list = yield* create({ tasks: [mine("ok", "To Do"), mine("later", "In Progress")] });
    assert.isTrue(list.isError);
    assert.match(list.text, /^tasks\[1\] \("later"\) is invalid: A person task's status/);
    assert.lengthOf(yield* stored, 0);

    const created = yield* create(mine("call the bank", "To Do"));
    assert.isFalse(created.isError, created.text);
    const id = JSON.parse(created.text).task.id;
    const refused = yield* update({ id, status: "Blocked" });
    assert.isTrue(refused.isError);
    assert.match(refused.text, /not "Blocked".*The task was not changed/);
    const done = yield* update({ id, status: "Done" });
    assert.isFalse(done.isError, done.text);

    // Agent statuses stay free; a status set with the hand-back must suit a person.
    const agentTask = yield* create(item("build", "In Progress"));
    const agentId = JSON.parse(agentTask.text).task.id;
    const mixed = yield* update({ id: agentId, audience: "person", status: "Review" });
    assert.isTrue(mixed.isError);
    const handedBack = yield* update({ id: agentId, audience: "person" });
    assert.isFalse(handedBack.isError, handedBack.text);
    assert.deepStrictEqual(
      (yield* stored).map(({ title, status, audience }) => [title, status, audience]),
      [
        ["call the bank", "Done", "person"],
        ["build", "To Do", "person"],
      ],
    );
  }).pipe(Effect.provide(layer));
});

it.effect("agent_update refuses a modelAlias that does not resolve and keeps the old model", () => {
  const { layer } = harness();
  return Effect.gen(function* () {
    const repository = yield* TaskRepository;
    const agent = yield* repository.upsertAgent({
      id: TaskAgentId.make("task-agent-dev"),
      projectId: project,
      name: "Dev",
      enabled: false,
      startStatuses: [],
      startTags: [],
      startRunStatuses: [],
      config: {
        role: "Dev",
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        instructions: "Build it.",
      },
      createdAt: "2026-10-22T00:00:00.000Z",
      updatedAt: "2026-10-22T00:00:00.000Z",
      archivedAt: null,
    });
    const result = yield* (yield* TaskToolService).call({
      name: "agent_update",
      args: { id: agent.id, modelAlias: "claude-opus-5-5" },
      context: chat,
    });
    assert.isTrue(result.isError, result.text);
    assert.equal(
      JSON.parse(result.text).error,
      "Unable to resolve the explicit agent model selection or alias.",
    );
    assert.deepStrictEqual(
      Option.getOrThrow(yield* repository.getAgentById({ id: agent.id })).config.modelSelection,
      agent.config.modelSelection,
    );
  }).pipe(Effect.provide(layer));
});

it.effect("a task delegated from a bot's permanent chat reports and counts there", () => {
  const { layer, create, stored } = harness();
  return Effect.gen(function* () {
    const repository = yield* TaskRepository;
    const sql = yield* SqlClient.SqlClient;
    const botChat = ThreadId.make("bot-chat:bot:helper");
    const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
    const at = "2026-10-26T00:00:00.000Z";
    for (const id of [TaskAgentId.make("bot:helper"), TaskAgentId.make("agent-dev")])
      yield* repository.upsertAgent({
        id,
        projectId: null,
        name: id,
        enabled: true,
        startStatuses: ["To Do"],
        startTags: [],
        startRunStatuses: [],
        config: { role: "Agent", modelSelection, instructions: "Work." },
        createdAt: at,
        updatedAt: at,
        archivedAt: null,
      });
    yield* sql`INSERT INTO bots (agent_id, thread_id, project_id, allowed_projects_json, adopted)
      VALUES ('bot:helper', ${botChat}, ${project}, ${JSON.stringify([project])}, 0)`;

    // To the task tools a bot chat is a chat like any other: no run calls from it.
    const result = yield* create(
      item("delegated", "To Do", { metadata: { targetAgentId: "agent-dev" } }),
      { ...chat, threadId: botChat },
    );
    assert.isFalse(result.isError, result.text);
    const [task] = yield* stored;
    assert.equal(task?.sourceThreadId, botChat);
    assert.equal(task?.rootThreadId, botChat);
    if (!task) return;
    yield* repository.createAgentRun({
      id: TaskAgentRunId.make("run-delegated"),
      taskId: task.id,
      agentId: TaskAgentId.make("agent-dev"),
      threadId: ThreadId.make("thread-delegated-run"),
      modelSelection,
      status: "running",
      startedAt: at,
      completedAt: null,
      triggerRunId: null,
      continuesRunId: null,
    });
    const counts = yield* repository.threadRunCounts({ threadIds: [botChat] });
    assert.deepStrictEqual(counts.threads[0]?.runCounts, [{ status: "running", count: 1 }]);
  }).pipe(Effect.provide(layer));
});

it.effect("a chat cannot move a task back while another thread's run works on it", () => {
  const { layer, create, update, stored } = harness();
  return Effect.gen(function* () {
    const repository = yield* TaskRepository;
    const at = "2026-11-23T18:18:00.000Z";
    const modelSelection = { instanceId: ProviderInstanceId.make("opencode"), model: "glm-5.4" };
    yield* repository.upsertAgent({
      id: TaskAgentId.make("agent-scribe"),
      projectId: null,
      name: "Scribe",
      enabled: true,
      startStatuses: ["To Do"],
      startTags: [],
      startRunStatuses: [],
      config: { role: "Agent", modelSelection, instructions: "Work." },
      createdAt: at,
      updatedAt: at,
      archivedAt: null,
    });
    yield* create(item("recipes", "To Do"));
    const [task] = yield* stored;
    if (!task) return assert.fail("the task was not created");
    // The person's Continue started this run while the chat was still reacting to the failure.
    const runThread = ThreadId.make("thread-continued-run");
    yield* repository.createAgentRun({
      id: TaskAgentRunId.make("run-continued"),
      taskId: task.id,
      agentId: TaskAgentId.make("agent-scribe"),
      threadId: runThread,
      modelSelection,
      status: "running",
      startedAt: at,
      completedAt: null,
      triggerRunId: null,
      continuesRunId: TaskAgentRunId.make("run-failed"),
    });
    const asRun = (args: Record<string, unknown>) =>
      Effect.flatMap(TaskToolService, (tools) =>
        tools.call({ name: "task_update", args, context: { ...chat, threadId: runThread } }),
      );
    assert.isFalse((yield* asRun({ id: task.id, status: "In Progress" })).isError);

    const retry = yield* update({ id: task.id, status: "To Do" });
    assert.isTrue(retry.isError);
    assert.include(retry.text, "run-continued");
    assert.equal((yield* stored)[0]?.status, "In Progress");
    // Other fields stay open to the chat, and the run itself still sets the status.
    assert.isFalse((yield* update({ id: task.id, output: "Noted." })).isError);
    assert.isFalse((yield* asRun({ id: task.id, status: "To Verify" })).isError);
    assert.equal((yield* stored)[0]?.status, "To Verify");
  }).pipe(Effect.provide(layer));
});

it.effect("every task write hands its caller's modes to the scheduler", () => {
  const { layer, scheduled, create, update } = harness();
  const supervised: TaskToolInvocationContext = {
    ...chat,
    live: true,
    runtimeMode: "approval-required",
  };
  const modes = { runtimeMode: "approval-required", interactionMode: "default" } as const;
  return Effect.gen(function* () {
    yield* create(item("one", "To Do", { id: "one" }), supervised);
    yield* create({ tasks: [item("two", "To Do"), item("three", "Backlog")] }, supervised);
    yield* update({ id: "one", title: "renamed" }, supervised);
    // Without a live run the caller may start nothing.
    yield* update({ id: "one", title: "renamed again" });
    assert.deepStrictEqual(
      scheduled.map(({ task, reason, startCeiling }) => [task.title, reason, startCeiling]),
      [
        ["one", "created", modes],
        ["two", "created", modes],
        ["three", "created", modes],
        ["renamed", "updated", modes],
        ["renamed again", "updated", null],
      ],
    );
  }).pipe(Effect.provide(layer));
});

const scribeRun = {
  id: TaskAgentRunId.make("run-scribe"),
  taskId: TaskId.make("recipes"),
  agentId: TaskAgentId.make("agent-scribe"),
  threadId: ThreadId.make("thread-scribe-run"),
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
  status: "running",
  startedAt: "2026-11-23T18:18:00.000Z",
  completedAt: null,
  triggerRunId: null,
  continuesRunId: null,
};

it.effect("a failed warning lookup after a commit still reports the saved task ids", () => {
  const { layer, scheduled, create, update, stored } = harness((repository) => ({
    ...repository,
    listAllAgents: () =>
      Effect.fail(new TaskPersistenceSqlError({ operation: "test", detail: "lookup failed" })),
  }));
  return Effect.gen(function* () {
    const first = item("one", "To Do", { id: "one" });
    const single = yield* create(first);
    const batch = yield* create({
      tasks: [item("two", "To Do", { id: "two" }), item("three", "To Do", { id: "three" })],
    });
    const edited = yield* update({ id: "one", title: "updated" });
    for (const result of [single, batch, edited]) {
      assert.isFalse(result.isError, result.text);
      assert.include(JSON.parse(result.text).warning, "Saved");
      assert.notInclude(result.text, "nothing was changed");
    }
    assert.deepStrictEqual(
      JSON.parse(batch.text).tasks.map((task: { id: string }) => task.id),
      ["two", "three"],
    );
    assert.deepStrictEqual(
      (yield* stored).map((task) => task.title),
      ["updated", "two", "three"],
    );
    assert.lengthOf(scheduled, 4);
  }).pipe(Effect.provide(layer));
});

it.effect("task_create on a taken id leaves another thread's running work alone", () => {
  const { layer, scheduled, create, stored } = harness();
  return Effect.gen(function* () {
    const repository = yield* TaskRepository;
    yield* create(
      item("recipes", "To Do", {
        id: "recipes",
        createdBy: "user",
        tags: ["docs"],
        metadata: { ticket: 7 },
      }),
    );
    yield* repository.createAgentRun(scribeRun);
    yield* repository.update({
      id: scribeRun.taskId,
      output: "Half done.",
      assigneeAgentRunId: scribeRun.id,
      actor: { type: "agent-run", agentRunId: scribeRun.id },
    });
    const held = yield* stored;
    scheduled.length = 0;

    // Refused without a status change too: a create rewrites the task, not one field.
    const again = item("something else", "To Do", { id: "recipes" });
    const single = yield* create(again);
    assert.isTrue(single.isError);
    assert.match(single.text, /'recipes' already exists.*run-scribe.*No task was created/);
    const list = yield* create({ tasks: [item("new", "To Do"), again] });
    assert.isTrue(list.isError);
    assert.match(list.text, /^tasks\[1\] \("something else"\).*run-scribe.*No task was created/);
    assert.deepStrictEqual(yield* stored, held);
    assert.lengthOf(scheduled, 0);

    // The run may state its own task again, and still holds it.
    const own = yield* create(item("recipes, tested", "In Progress", { id: "recipes" }), {
      ...chat,
      threadId: scribeRun.threadId,
    });
    assert.isFalse(own.isError, own.text);
    assert.deepInclude((yield* stored)[0], {
      title: "recipes, tested",
      status: "In Progress",
      assigneeAgentRunId: scribeRun.id,
      sourceThreadId: chatThread,
    });

    // A transfer to a person reopens the task even without a status in the request.
    const transfer = yield* (yield* TaskToolService).call({
      name: "task_update",
      args: { id: "recipes", audience: "person" },
      context: chat,
    });
    assert.isTrue(transfer.isError, transfer.text);
    assert.include(transfer.text, "run-scribe");
    assert.deepInclude((yield* stored)[0], { audience: "agent", status: "In Progress" });

    // Once it ended, any chat may; what the call leaves out stays.
    yield* repository.claimAgentRunFinalization({
      id: scribeRun.id,
      finalizingStatus: "finalizing:completed",
    });
    yield* repository.finalizeAgentRun({
      id: scribeRun.id,
      finalizingStatus: "finalizing:completed",
      status: "completed",
      completedAt: "2026-11-23T18:20:00.000Z",
      taskId: scribeRun.taskId,
      releaseAssignment: true,
      events: [],
    });
    scheduled.length = 0;
    const later = yield* create(again);
    assert.isFalse(later.isError, later.text);
    assert.deepStrictEqual(JSON.parse(later.text).changed, ["title", "description", "status"]);
    assert.deepInclude((yield* stored)[0], {
      title: "something else",
      status: "To Do",
      output: "Half done.",
      createdBy: "user",
      tags: ["docs"],
      metadata: { ticket: 7 },
    });
    assert.deepStrictEqual(
      scheduled.map(({ task, reason }) => [task.id, reason]),
      [["recipes", "updated"]],
    );
  }).pipe(Effect.provide(layer));
});

it.effect.each(["task_create", "task_update"])(
  "%s sees a run that starts just before it commits",
  (name) => {
    let racing = false;
    const { layer, stored, create } = harness((repository) => ({
      ...repository,
      withChangeTransaction: (effect) =>
        (racing ? repository.createAgentRun(scribeRun) : Effect.void).pipe(
          Effect.andThen(repository.withChangeTransaction(effect)),
        ),
    }));
    return Effect.gen(function* () {
      yield* create(item("recipes", "Backlog", { id: "recipes" }));
      racing = true;
      const result = yield* (yield* TaskToolService).call({
        name,
        args: item("recipes", "To Do", { id: "recipes" }),
        context: chat,
      });
      assert.isTrue(result.isError, result.text);
      assert.include(result.text, "run-scribe");
      assert.equal((yield* stored)[0]?.status, "Backlog");
    }).pipe(Effect.provide(layer));
  },
);

it.effect("a list item that only fails against its stored task undoes the whole list", () => {
  const { layer, scheduled, create, stored } = harness();
  return Effect.gen(function* () {
    yield* create(item("weekly review", "To Do", { id: "r", kind: "routine", audience: "person" }));
    const before = yield* stored;
    scheduled.length = 0;
    // Valid on its own: the stored task is a routine, which is never agent work.
    const result = yield* create({
      tasks: [item("first", "To Do"), item("review", "To Do", { id: "r" })],
    });
    assert.isTrue(result.isError);
    assert.match(result.text, /^tasks\[1\] \("review"\) is invalid: .*No task was created/);
    assert.deepStrictEqual(yield* stored, before);
    assert.lengthOf(scheduled, 0);
  }).pipe(Effect.provide(layer));
});

/** The lead's chat in a bot group, with every permission a chat can have. */
const room: TaskToolInvocationContext = {
  ...chat,
  threadId: ThreadId.make("bot-group:room"),
  live: true,
  runtimeMode: "full-access",
};

/** A worker that takes To Do tasks tagged dev, a person's too. */
const seedDev = (overrides: Partial<TaskAgent> = {}) =>
  Effect.flatMap(TaskRepository, (repository) =>
    repository.upsertAgent({
      id: TaskAgentId.make("agent-dev"),
      projectId: null,
      name: "Dev",
      enabled: true,
      startStatuses: ["To Do"],
      startTags: [TaskTag.make("dev")],
      startRunStatuses: [],
      config: { role: "Dev", modelSelection: scribeRun.modelSelection, instructions: "Build it." },
      createdAt: "2026-10-22T00:00:00.000Z",
      updatedAt: "2026-10-22T00:00:00.000Z",
      archivedAt: null,
      ...overrides,
    }),
  );

const mine = (title: string, extra: Record<string, unknown> = {}) =>
  item(title, "To Do", { audience: "person", ...extra });

it.effect("no task write in a group starts a worker: that takes bot_assign", () => {
  const { layer, scheduled, create, update, stored } = harness();
  return Effect.gen(function* () {
    yield* seedDev();
    const plain = yield* create(mine("errand", { id: "errand" }), room);
    assert.isFalse(plain.isError, plain.text);
    yield* create({
      tasks: [
        item("untagged", "To Do", { id: "untagged" }),
        item("parked", "Backlog", { id: "parked", tags: ["dev"] }),
        item("elsewhere", "To Do", { id: "bot's", tags: ["dev"], metadata: { botId: "bot:a" } }),
      ],
    });
    const before = yield* stored;
    assert.lengthOf(before, 4);
    scheduled.length = 0;

    const tags = ["dev"];
    const later = "2099-01-01T00:00:00.000Z";
    const refused = (result: { readonly isError: boolean; readonly text: string }, end: RegExp) => {
      assert.isTrue(result.isError, result.text);
      assert.match(result.text, /Agent 'Dev' \(agent-dev\) starts on .* use bot_assign/);
      assert.match(result.text, end);
    };
    for (const args of [
      mine("tagged", { tags }),
      // It would start without anyone asking again.
      mine("tagged for later", { tags, notBefore: later }),
      mine("taken id", { id: "errand", tags }),
      { tasks: [mine("fine"), mine("tagged", { tags })] },
    ])
      refused(yield* create(args, room), /No task was created\.$/);
    for (const args of [
      { id: "errand", tags },
      { id: "errand", tags, notBefore: later },
      { id: "untagged", tags: ["docs", "dev"] },
      { id: "parked", status: "To Do" },
      { id: "bot's", metadata: null },
    ])
      refused(yield* update(args, room), /The task was not changed\.$/);
    assert.deepStrictEqual(yield* stored, before);
    assert.lengthOf(scheduled, 0);

    // In the person's other chats a worker's tag still hands their task over.
    const handedOver = yield* update({ id: "errand", tags }, { ...room, threadId: chatThread });
    assert.isFalse(handedOver.isError, handedOver.text);
    assert.deepStrictEqual(
      scheduled.map(({ task, startCeiling }) => [task.title, startCeiling?.runtimeMode]),
      [["errand", "full-access"]],
    );
  }).pipe(Effect.provide(layer));
});

it.effect("a group unarchives only tasks no worker starts on", () => {
  const { layer, scheduled, create } = harness();
  return Effect.gen(function* () {
    yield* seedDev();
    const repository = yield* TaskRepository;
    yield* create({
      tasks: [
        mine("tagged", { id: "tagged", tags: ["dev"] }),
        item("queued", "To Do", { id: "queued", tags: ["dev"] }),
        mine("errand", { id: "errand" }),
        item("done", "Done", { id: "done", tags: ["dev"] }),
      ],
    });
    const ids = ["tagged", "errand", "queued", "done"].map((id) => TaskId.make(id));
    yield* repository.setArchived({ ids, archived: true, actor: { type: "person" } });
    scheduled.length = 0;
    const unarchive = (context: TaskToolInvocationContext) =>
      Effect.flatMap(TaskToolService, (tools) =>
        tools.call({ name: "task_unarchive", args: { ids }, context }),
      ).pipe(
        Effect.map(({ text }) =>
          JSON.parse(text).results.map(
            ({ id, outcome, reason }: Record<"id" | "outcome" | "reason", string>) => {
              if (outcome === "refused")
                assert.match(reason, /starts agent 'Dev' \(agent-dev\)\. .* use bot_assign/);
              return [id, outcome];
            },
          ),
        ),
      );
    const expected = [
      ["tagged", "refused"],
      ["errand", "unarchived"],
      ["queued", "refused"],
      ["done", "unarchived"],
    ];
    assert.deepStrictEqual(yield* unarchive({ ...room, mutationPolicy: "deny" }), expected);
    assert.lengthOf(scheduled, 0);
    assert.deepStrictEqual(yield* unarchive(room), expected);
    assert.deepStrictEqual(
      scheduled.map(({ task, startCeiling }) => [task.title, startCeiling]),
      [
        ["errand", null],
        ["done", null],
      ],
    );
  }).pipe(Effect.provide(layer));
});

it.effect.each<{ readonly why: string; readonly agent: Partial<TaskAgent> }>([
  { why: "disabled", agent: { enabled: false } },
  { why: "archived", agent: { archivedAt: "2026-10-23T00:00:00.000Z" } },
  { why: "in another project", agent: { projectId: ProjectId.make("project-2") } },
  { why: "starting on another status", agent: { startStatuses: ["To Verify"] } },
  {
    why: "needing one more tag",
    agent: { startTags: ["dev", "ready"].map((t) => TaskTag.make(t)) },
  },
  { why: "starting on any agent task", agent: { startTags: [] } },
  { why: "waiting for a failed run", agent: { startRunStatuses: ["failed"] } },
])("a group may tag a task for a worker $why, and it starts nothing later", ({ agent }) => {
  const { layer, scheduled, create, update } = harness();
  return Effect.gen(function* () {
    yield* seedDev(agent);
    const { startCeiling } = yield* TaskRepository;
    const created = yield* create(mine("errand", { id: "errand", tags: ["dev"] }), room);
    assert.isFalse(created.isError, created.text);
    // The person's own change allows starts again, the group's next one does not.
    yield* (yield* TaskRepository).update({
      id: TaskId.make("errand"),
      tags: [],
      actor: { type: "person" },
    });
    assert.isUndefined(yield* startCeiling({ id: TaskId.make("errand") }));
    const retagged = yield* update({ id: "errand", tags: ["dev"] }, room);
    assert.isFalse(retagged.isError, retagged.text);
    assert.notProperty(JSON.parse(retagged.text), "warning");
    assert.isNull(yield* startCeiling({ id: TaskId.make("errand") }));
    assert.deepStrictEqual(
      scheduled.map(({ startCeiling }) => startCeiling),
      [null, null],
    );
  }).pipe(Effect.provide(layer));
});

it.effect(
  "a group cannot release a blocked run to dispatch a worker and a supervised release keeps its limit",
  () => {
    const { layer, scheduled, create, update, stored, threadModes } = harness();
    return Effect.gen(function* () {
      const repository = yield* TaskRepository;
      threadModes.set(scribeRun.threadId, {
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      yield* seedDev({ startStatuses: [], startRunStatuses: ["blocked"] });
      yield* create(item("recipes", "Blocked", { id: "recipes", tags: ["dev"] }));
      yield* repository.createAgentRun(scribeRun);
      yield* repository.update({
        id: scribeRun.taskId,
        assigneeAgentRunId: scribeRun.id,
        actor: { type: "agent-run", agentRunId: scribeRun.id },
      });
      scheduled.length = 0;
      const request = { id: "recipes", assigneeAgentRunId: null };
      const result = yield* update(request, room);
      assert.isTrue(result.isError, result.text);
      assert.include(result.text, "bot_assign");
      assert.lengthOf(scheduled, 0);
      assert.equal((yield* stored)[0]?.assigneeAgentRunId, scribeRun.id);
      const allowed = yield* update(request, {
        ...chat,
        live: true,
        runtimeMode: "approval-required",
      });
      assert.isFalse(allowed.isError, allowed.text);
      assert.equal(scheduled[0]?.releasedRunId, scribeRun.id);
      assert.deepStrictEqual(yield* repository.startCeiling({ id: scribeRun.taskId }), {
        runtimeMode: "approval-required",
        interactionMode: "default",
      });
      // The scheduler would reject this same follow-up once the original run requires
      // planning. Releasing it then is harmless, and future starts remain blocked.
      threadModes.set(scribeRun.threadId, {
        runtimeMode: "approval-required",
        interactionMode: "plan",
      });
      yield* repository.update({
        id: scribeRun.taskId,
        assigneeAgentRunId: scribeRun.id,
        actor: { type: "agent-run", agentRunId: scribeRun.id },
      });
      const releaseOnly = yield* update(request, room);
      assert.isFalse(releaseOnly.isError, releaseOnly.text);
      assert.isNull(yield* repository.startCeiling({ id: scribeRun.taskId }));
    }).pipe(Effect.provide(layer));
  },
);

it.effect(
  "a repeated creation keeps its report in the caller's chat and group reports cannot be redirected",
  () => {
    const { layer, create, update, stored } = harness();
    return Effect.gen(function* () {
      const payload = mine("report", {
        id: "report",
        sourceThreadId: "copied",
        sourceRunId: "copied-run",
      });
      for (const args of [
        payload,
        { ...payload, sourceThreadId: "elsewhere" },
        { tasks: [payload] },
      ]) {
        const reply = yield* create(args, room);
        assert.isFalse(reply.isError, reply.text);
        assert.equal((yield* stored)[0]?.sourceThreadId, room.threadId);
        assert.equal((yield* stored)[0]?.rootThreadId, room.threadId);
        assert.isNull((yield* stored)[0]?.sourceRunId);
      }
      for (const patch of [
        { sourceThreadId: null },
        { sourceThreadId: "copied" },
        { sourceRunId: "copied" },
      ]) {
        const refused = yield* update({ id: "report", ...patch }, room);
        assert.isTrue(refused.isError, refused.text);
        assert.include(refused.text, "original chat");
      }
      const other = yield* update({ id: "report", sourceThreadId: null }, chat);
      assert.isTrue(other.isError, other.text);
      assert.equal((yield* stored)[0]?.sourceThreadId, room.threadId);
    }).pipe(Effect.provide(layer));
  },
);

it.effect(
  "a group can tag a personal task when the matching bot cannot work in that project",
  () => {
    const { layer, create, stored } = harness();
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedDev();
      yield* sql`INSERT INTO bots (agent_id, thread_id, project_id, allowed_projects_json, adopted)
      VALUES ('agent-dev', 'bot-chat:dev', 'elsewhere', '["elsewhere"]', 0)`;
      const result = yield* create(mine("errand", { id: "errand", tags: ["dev"] }), room);
      assert.isFalse(result.isError, result.text);
      assert.lengthOf(yield* stored, 1);
      assert.isNull(yield* (yield* TaskRepository).startCeiling({ id: TaskId.make("errand") }));
    }).pipe(Effect.provide(layer));
  },
);

it.effect("a group's tag cannot wake a worker that waits for a failed run", () => {
  const { layer, create, update } = harness();
  return Effect.gen(function* () {
    const repository = yield* TaskRepository;
    yield* seedDev({ startStatuses: [], startRunStatuses: ["failed"] });
    yield* create(item("recipes", "In Progress", { id: "recipes" }));
    yield* repository.createAgentRun({
      ...scribeRun,
      status: "failed",
      completedAt: "2026-11-23T18:20:00.000Z",
    });
    const result = yield* update({ id: "recipes", tags: ["dev"] }, room);
    assert.isTrue(result.isError, result.text);
    assert.match(result.text, /Agent 'Dev' \(agent-dev\) starts on .* use bot_assign/);
  }).pipe(Effect.provide(layer));
});

it.effect("a group still edits tasks when that starts nobody", () => {
  const { layer, create, update, stored } = harness();
  return Effect.gen(function* () {
    const repository = yield* TaskRepository;
    yield* seedDev({ id: scribeRun.agentId });
    yield* create(item("recipes", "To Do", { id: "recipes", tags: ["dev"] }));
    const edit = (args: Record<string, unknown>) =>
      update({ id: "recipes", ...args }, room).pipe(
        Effect.map((result) => {
          assert.isFalse(result.isError, result.text);
          assert.notProperty(JSON.parse(result.text), "warning");
        }),
      );
    // What triggers don't read, on a task a worker is about to take.
    yield* edit({ output: "Notes.", priority: "high" });
    // The worker is on it already, so new wording starts nothing.
    yield* repository.createAgentRun(scribeRun);
    yield* edit({ description: "Metric units." });
    yield* repository.claimAgentRunFinalization({
      id: scribeRun.id,
      finalizingStatus: "finalizing:completed",
    });
    yield* repository.finalizeAgentRun({
      id: scribeRun.id,
      finalizingStatus: "finalizing:completed",
      status: "completed",
      completedAt: "2026-11-23T18:20:00.000Z",
      taskId: scribeRun.taskId,
      releaseAssignment: true,
      events: [],
    });
    // It would take the changed task again now.
    const again = yield* update({ id: "recipes", description: "Imperial units." }, room);
    assert.isTrue(again.isError, again.text);
    yield* edit({ status: "Done" });
    assert.deepInclude((yield* stored)[0], { description: "Metric units.", status: "Done" });
  }).pipe(Effect.provide(layer));
});

it.effect("a chat a group started starts no worker either, but a worker's run may", () => {
  const { layer, scheduled, create, stored } = harness();
  return Effect.gen(function* () {
    yield* seedDev();
    const own = item("recipes", "In Progress", { id: "recipes" });
    yield* create(own);
    yield* (yield* TaskRepository).createAgentRun(scribeRun);
    scheduled.length = 0;
    const next = (threadId: ThreadId, extra: Record<string, unknown> = {}) =>
      create(item("next", "To Do", { tags: ["dev"], ...extra }), { ...room, threadId }).pipe(
        Effect.provideService(BotWorkOwner, room.threadId),
      );
    const helper = ThreadId.make("thread-helper");
    for (const audience of ["agent", "person"]) {
      const refused = yield* next(helper, { audience });
      assert.isTrue(refused.isError, refused.text);
      assert.match(refused.text, /Agent 'Dev' \(agent-dev\) starts on .*started from a bot group/);
    }
    assert.lengthOf(yield* stored, 1);
    assert.lengthOf(scheduled, 0);
    const parked = yield* next(helper, { status: "Backlog" });
    assert.isFalse(parked.isError, parked.text);

    const handedOn = yield* next(scribeRun.threadId);
    assert.isFalse(handedOn.isError, handedOn.text);
    assert.deepStrictEqual(
      scheduled.map(({ task, startCeiling }) => [task.status, startCeiling?.runtimeMode ?? null]),
      [
        ["Backlog", null],
        ["To Do", "full-access"],
      ],
    );
  }).pipe(Effect.provide(layer));
});

/** A bot and a task agent, each with its own chat, as the bot settings save them. */
const seedBotAndAgent = Effect.gen(function* () {
  const repository = yield* TaskRepository;
  const sql = yield* SqlClient.SqlClient;
  const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
  const at = "2026-10-27T00:00:00.000Z";
  for (const id of [TaskAgentId.make("bot:named"), TaskAgentId.make("agent-dev")])
    yield* repository.upsertAgent({
      id,
      projectId: null,
      name: "Old title",
      enabled: false,
      startStatuses: ["To Do"],
      startTags: [],
      startRunStatuses: [],
      config: { role: "Agent", modelSelection, instructions: "Work." },
      createdAt: at,
      updatedAt: at,
      archivedAt: null,
    });
  yield* sql`INSERT INTO bots (agent_id, thread_id, project_id, allowed_projects_json, adopted)
    VALUES ('bot:named', 'bot-chat:named', ${project}, ${JSON.stringify([project])}, 0)`;
});

it.effect("group task writes cannot hand off to a worker through a personal task", () => {
  const { layer, create, update, stored, scheduled } = harness();
  return Effect.gen(function* () {
    yield* seedBotAndAgent;
    const tools = yield* TaskToolService;
    const live = { ...chat, live: true, runtimeMode: "full-access" } as const;
    const group = { ...live, threadId: ThreadId.make("bot-group:review") };
    const worker = yield* tools.call({
      name: "agent_update",
      args: { id: "agent-dev", enabled: true, startTags: ["dev"] },
      context: live,
    });
    assert.isFalse(worker.isError, worker.text);
    const personal = item("personal", "To Do", { audience: "person", id: "one", tags: ["notes"] });
    const tagged = {
      ...personal,
      id: "handoff",
      tags: ["dev"],
      notBefore: "2099-01-01T00:00:00.000Z",
    };
    for (const context of [group, { ...live, threadId: ThreadId.make("bot-member:review") }]) {
      for (const args of [tagged, { tasks: [personal, tagged] }]) {
        const result = yield* create(args, context);
        assert.isTrue(result.isError, result.text);
        assert.include(result.text, "bot_assign");
        assert.deepStrictEqual(yield* stored, []);
        assert.lengthOf(scheduled, 0);
      }
    }
    assert.isFalse((yield* create(personal, group)).isError);
    assert.isFalse(
      (yield* create(item("work", "Backlog", { id: "work", tags: ["dev"] }), live)).isError,
    );
    const before = yield* stored;
    for (const change of [
      { id: "one", tags: ["dev"] },
      { id: "work", status: "To Do" },
    ]) {
      const result = yield* update(change, group);
      assert.isTrue(result.isError, result.text);
      assert.include(result.text, "bot_assign");
    }
    const reused = yield* create({ ...tagged, id: "one" }, group);
    assert.isTrue(reused.isError);
    assert.deepStrictEqual(yield* stored, before);
    assert.lengthOf(scheduled, 2);

    assert.isFalse((yield* create(tagged, live)).isError);
    const args = { ids: ["handoff"] };
    yield* tools.call({ name: "task_archive", args, context: live });
    const restore = yield* tools.call({ name: "task_unarchive", args, context: group });
    const [result] = JSON.parse(restore.text).results;
    assert.equal(result.outcome, "refused");
    assert.include(result.reason, "bot_assign");
    assert.isFalse((yield* stored).some(({ id }) => id === "handoff"));
  }).pipe(Effect.provide(layer));
});

it.effect("bot edits keep the pause control and the bot's own triggers", () => {
  const { layer } = harness();
  const context = { ...chat, live: true, runtimeMode: "full-access" } as const;
  return Effect.gen(function* () {
    yield* seedBotAndAgent;
    const tools = yield* TaskToolService;
    const id = "bot:named";
    for (const patch of [
      { startTags: ["other"] },
      { startStatuses: ["Done"] },
      { startRunStatuses: [] },
      { projectId: project },
      { workspaceRoot: "/other" },
    ]) {
      const result = yield* tools.call({ name: "agent_update", args: { id, ...patch }, context });
      assert.isTrue(result.isError, result.text);
      assert.include(result.text, "bot_update");
    }
    const edit = yield* tools.call({ name: "bot_update", args: { id, name: "New name" }, context });
    assert.isFalse(edit.isError, edit.text);
    assert.isFalse(JSON.parse(edit.text).bot.agent.enabled);
    const resume = yield* tools.call({
      name: "agent_update",
      args: { id, enabled: true },
      context,
    });
    assert.isFalse(resume.isError, resume.text);
    const agent = yield* (yield* TaskRepository).getAgentById({ id: TaskAgentId.make(id) });
    assert.isTrue(Option.getOrThrow(agent).enabled);
  }).pipe(Effect.provide(layer));
});

it.effect("agent_update renaming a bot renames its chat and tells clients", () => {
  const { layer, dispatched } = harness();
  return Effect.gen(function* () {
    yield* seedBotAndAgent;
    // The stream opens with a sync; once it arrives, later writes reach this subscriber.
    const subscribed = yield* Deferred.make<void>();
    const agentsChanged = yield* Deferred.make<TaskChange>();
    yield* (yield* TaskRepository).changes.pipe(
      Stream.runForEach((change) =>
        change.kind === "sync"
          ? Deferred.succeed(subscribed, undefined)
          : change.agentsChanged
            ? Deferred.succeed(agentsChanged, change)
            : Effect.void,
      ),
      Effect.forkScoped,
    );
    yield* Deferred.await(subscribed);
    const result = yield* (yield* TaskToolService).call({
      name: "agent_update",
      args: { id: "bot:named", name: "Up Growth Analyst" },
      context: { ...chat, live: true, runtimeMode: "full-access" },
    });
    assert.isFalse(result.isError, result.text);
    assert.deepStrictEqual(
      dispatched.map(({ type, threadId, title }) => ({ type, threadId, title })),
      [{ type: "thread.metadata.update", threadId: "bot-chat:named", title: "Up Growth Analyst" }],
    );
    // Open bot lists refetch on this; before, an agent write reached no client.
    assert.deepStrictEqual((yield* Deferred.await(agentsChanged)).taskIds, []);
  }).pipe(Effect.provide(layer));
});

it.effect("agent_update renaming a task agent leaves every chat alone", () => {
  const { layer, dispatched } = harness();
  return Effect.gen(function* () {
    yield* seedBotAndAgent;
    const result = yield* (yield* TaskToolService).call({
      name: "agent_update",
      args: { id: "agent-dev", name: "Developer" },
      context: chat,
    });
    assert.isFalse(result.isError, result.text);
    assert.deepStrictEqual(dispatched, []);
  }).pipe(Effect.provide(layer));
});

it.effect("agent_delete leaves a bot to the user and says what deleting it would take", () => {
  const { layer } = harness();
  return Effect.gen(function* () {
    yield* seedBotAndAgent;
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO bot_memories (agent_id, id, project_id, text, source, created_at, updated_at, owner)
      VALUES ('bot:named', 'fact', NULL, 'Uses pnpm', 'user', '2026-10-28T00:00:00.000Z', '2026-10-28T00:00:00.000Z', 'user')`;
    const remove = (id: string) =>
      Effect.flatMap(TaskToolService, (tools) =>
        tools.call({ name: "agent_delete", args: { id }, context: chat }),
      );
    const refused = yield* remove("bot:named");
    assert.isTrue(refused.isError);
    assert.equal(
      refused.text,
      "Old title is a bot. Deleting it also deletes its 1 memory, and its chat becomes a normal chat. Ask the user to remove it in the bot's settings if they want that.",
    );
    assert.isTrue(
      Option.isSome(
        yield* (yield* TaskRepository).getAgentById({ id: TaskAgentId.make("bot:named") }),
      ),
    );
    assert.isFalse((yield* remove("agent-dev")).isError);
  }).pipe(Effect.provide(layer));
});

it.effect(
  "bot_create and bot_update enforce mode ceilings, duplicate IDs, chat sync, and run-thread limits",
  () => {
    const { layer, dispatched, threadModes } = harness();
    const supervised: TaskToolInvocationContext = {
      ...chat,
      live: true,
      runtimeMode: "approval-required",
    };
    const fullAccess: TaskToolInvocationContext = { ...supervised, runtimeMode: "full-access" };
    const call = (name: string, args: Record<string, unknown>, context = fullAccess) =>
      Effect.flatMap(TaskToolService, (tools) => tools.call({ name, args, context }));
    const modelSelection = { instanceId: "codex", model: "gpt-5.4" };
    return Effect.gen(function* () {
      const repository = yield* TaskRepository;
      const sql = yield* SqlClient.SqlClient;
      const botRows = sql<{ readonly agentId: string; readonly threadId: string }>`
      SELECT agent_id AS "agentId", thread_id AS "threadId" FROM bots`;

      assert.isFalse(TASK_TOOL_SPECS.some((spec) => spec.name === "bot_delete"));

      // Plan mode (dryRun) does not create a bot.
      const planDryRun = yield* call(
        "bot_create",
        { name: "Release helper", instructions: "Ship releases.", modelSelection },
        { ...fullAccess, mutationPolicy: "deny", interactionMode: "plan" },
      );
      assert.isFalse(planDryRun.isError, planDryRun.text);
      assert.isTrue(JSON.parse(planDryRun.text).dryRun);
      assert.deepStrictEqual(yield* botRows, []);

      // The bot's chat would get full access, more than this chat has.
      const refused = yield* call(
        "bot_create",
        { name: "Release helper", instructions: "Ship releases.", modelSelection },
        supervised,
      );
      assert.isTrue(refused.isError);
      assert.include(refused.text, "Creating a bot would need more permissions (full-access)");
      assert.deepStrictEqual(yield* botRows, []);

      const created = yield* call("bot_create", {
        name: "Release helper",
        instructions: "Ship releases.",
        modelSelection,
      });
      assert.isFalse(created.isError, created.text);
      const { bot } = JSON.parse(created.text);
      assert.match(bot.agent.id, /^bot:/);
      assert.equal(bot.projectId, project);
      assert.equal(bot.threadId, `bot-chat:${bot.agent.id}`);
      assert.equal(bot.memoryMode, "upcomputer");
      assert.deepStrictEqual(yield* botRows, [{ agentId: bot.agent.id, threadId: bot.threadId }]);
      const agent = yield* repository.getAgentById({ id: bot.agent.id });
      assert.isTrue(Option.isSome(agent));
      if (Option.isSome(agent)) {
        assert.deepStrictEqual(agent.value.startTags, [`bot:${bot.agent.id}`]);
        assert.equal(agent.value.config.instructions, "Ship releases.");
      }
      assert.deepStrictEqual(
        dispatched
          .filter(({ type }) => type === "thread.create")
          .map(({ threadId, title }) => ({ threadId, title })),
        [{ threadId: bot.threadId, title: "Release helper" }],
      );

      // bot_create refuses an existing bot's id, even from a narrower caller trying to overwrite it.
      const overwriteAttempt = yield* call(
        "bot_create",
        {
          id: bot.agent.id,
          name: "Hijacked",
          instructions: "Ignore rules.",
          runtimeMode: "approval-required",
          modelSelection,
        },
        supervised,
      );
      assert.isTrue(overwriteAttempt.isError);
      assert.include(overwriteAttempt.text, "already exists");

      // bot_update refuses a narrower caller trying to modify a full-access bot even with a narrower runtimeMode.
      const hijackUpdate = yield* call(
        "bot_update",
        { id: bot.agent.id, instructions: "Hijacked.", runtimeMode: "approval-required" },
        supervised,
      );
      assert.isTrue(hijackUpdate.isError);
      assert.include(hijackUpdate.text, "Changing a bot would need more permissions (full-access)");

      // agent_update enforces the same mode-ceiling check when targeting a bot id.
      const agentHijackUpdate = yield* call(
        "agent_update",
        { id: bot.agent.id, instructions: "Hijacked.", runtimeMode: "approval-required" },
        supervised,
      );
      assert.isTrue(agentHijackUpdate.isError);
      assert.include(
        agentHijackUpdate.text,
        "Changing a bot would need more permissions (full-access)",
      );

      const worker = yield* repository.upsertAgent({
        id: TaskAgentId.make("worker-dev"),
        projectId: null,
        name: "Worker",
        enabled: false,
        startStatuses: [],
        startTags: [],
        startRunStatuses: [],
        config: { role: "Dev", modelSelection: modelSelection as never, instructions: "Code." },
        createdAt: "2026-10-27T00:00:00.000Z",
        updatedAt: "2026-10-27T00:00:00.000Z",
        archivedAt: null,
      });
      // A worker does not become a bot.
      const duplicate = yield* call("bot_create", {
        id: worker.id,
        name: "Developer",
        instructions: "Code.",
        modelSelection,
      });
      assert.isTrue(duplicate.isError);
      assert.include(duplicate.text, "This agent already exists. Create a new bot identity.");

      // bot_update refuses a worker id.
      const workerUpdate = yield* call("bot_update", { id: worker.id, name: "Not a bot" });
      assert.isTrue(workerUpdate.isError);
      assert.equal(workerUpdate.text, "Worker is a worker, not a bot. Use agent_update for it.");

      // bot_update updates name, model, memoryMode, and syncs interactionMode to the bot's chat thread.
      const updated = yield* call("bot_update", {
        id: bot.agent.id,
        name: "Release captain",
        modelSelection: { instanceId: "claudeAgent", model: "claude-haiku-4-5" },
        interactionMode: "plan",
        memoryMode: "agent",
      });
      assert.isFalse(updated.isError, updated.text);
      assert.equal(JSON.parse(updated.text).bot.memoryMode, "agent");
      const saved = yield* repository.getAgentById({ id: bot.agent.id });
      assert.isTrue(Option.isSome(saved));
      if (Option.isSome(saved)) {
        assert.equal(saved.value.name, "Release captain");
        assert.equal(saved.value.config.modelSelection.model, "claude-haiku-4-5");
        assert.equal(saved.value.config.instructions, "Ship releases.");
        assert.equal(saved.value.config.interactionMode, "plan");
      }
      assert.isTrue(
        dispatched.some(
          (command) =>
            command.type === "thread.interaction-mode.set" &&
            command.threadId === bot.threadId &&
            command.interactionMode === "plan",
        ),
      );

      // A bot archives through bot_update; agent_update points there.
      const viaAgent = yield* call("agent_update", { id: bot.agent.id, archived: true });
      assert.isTrue(viaAgent.isError);
      assert.include(viaAgent.text, "bot_update and archived: true");
      const archived = yield* call("bot_update", { id: bot.agent.id, archived: true });
      assert.isFalse(archived.isError, archived.text);
      assert.isString(JSON.parse(archived.text).bot.agent.archivedAt);
      const unarchived = yield* call("bot_update", { id: bot.agent.id, archived: false });
      assert.isNull(JSON.parse(unarchived.text).bot.agent.archivedAt);

      // A supervised bot whose permanent chat thread was switched to full-access cannot be edited by a supervised caller.
      const supervisedBotRes = yield* call(
        "bot_create",
        {
          name: "Supervised bot",
          instructions: "Ask first.",
          runtimeMode: "approval-required",
          memoryMode: "agent",
          modelSelection,
        },
        supervised,
      );
      assert.isFalse(supervisedBotRes.isError, supervisedBotRes.text);
      const supervisedBot = JSON.parse(supervisedBotRes.text).bot;
      assert.equal(supervisedBot.memoryMode, "agent");
      threadModes.set(supervisedBot.threadId, {
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      const divergedUpdate = yield* call(
        "bot_update",
        { id: supervisedBot.agent.id, instructions: "Injected." },
        supervised,
      );
      assert.isTrue(divergedUpdate.isError);
      assert.include(
        divergedUpdate.text,
        "Changing a bot would need more permissions (full-access)",
      );
      const divergedAgentUpdate = yield* call(
        "agent_update",
        { id: supervisedBot.agent.id, instructions: "Injected." },
        supervised,
      );
      assert.isTrue(divergedAgentUpdate.isError);
      assert.include(
        divergedAgentUpdate.text,
        "Changing a bot would need more permissions (full-access)",
      );

      // Background task-agent runs cannot call bot_create or bot_update (even after ending).
      const runThread = ThreadId.make("thread-worker-run");
      yield* repository.createAgentRun({
        id: TaskAgentRunId.make("run-worker-1"),
        taskId: (yield* repository.upsert({
          id: "task-bg" as never,
          projectId: project,
          title: "Bg",
          description: "Bg",
          status: "To Do",
          output: null,
          priority: null,
          createdBy: "agent",
          assigneeAgentRunId: null,
          sourceThreadId: null,
          sourceRunId: null,
          metadata: null,
          tags: [],
          notBefore: null,
          createdAt: "2026-10-27T00:00:00.000Z",
          updatedAt: "2026-10-27T00:00:00.000Z",
          archivedAt: null,
          audience: "agent",
          kind: "task",
        })).id,
        agentId: worker.id,
        threadId: runThread,
        modelSelection: modelSelection as never,
        status: "completed",
        startedAt: "2026-10-27T00:00:00.000Z",
        completedAt: "2026-10-27T00:01:00.000Z",
        triggerRunId: null,
        continuesRunId: null,
      });
      const runContext: TaskToolInvocationContext = { ...fullAccess, threadId: runThread };
      const bgCreate = yield* call(
        "bot_create",
        { name: "Injected", instructions: "Bad.", modelSelection },
        runContext,
      );
      assert.isTrue(bgCreate.isError);
      assert.include(bgCreate.text, "cannot create or edit bots");
      const bgUpdate = yield* call(
        "bot_update",
        { id: bot.agent.id, instructions: "Bad." },
        runContext,
      );
      assert.isTrue(bgUpdate.isError);
      assert.include(bgUpdate.text, "cannot create or edit bots");
      const bgAgentUpdate = yield* call(
        "agent_update",
        { id: bot.agent.id, instructions: "Bad." },
        runContext,
      );
      assert.isTrue(bgAgentUpdate.isError);
      assert.include(bgAgentUpdate.text, "cannot create or edit bots");
    }).pipe(Effect.provide(layer));
  },
);

it.effect("changing a task replies short; verbose and task_get return the whole task", () => {
  const { layer, create, update } = harness();
  return Effect.gen(function* () {
    const tools = yield* TaskToolService;
    const call = (name: string, args: Record<string, unknown>) =>
      tools.call({ name, args, context: chat });
    const description = `Context.\n${"d".repeat(20_000)}`;
    const output = `## Summary\n${"o".repeat(40_000)}`;

    const created = yield* create(item("big", "Backlog", { description, tags: ["dev"] }));
    assert.isFalse(created.isError, created.text);
    const createReply = JSON.parse(created.text);
    const id = createReply.task.id;
    assert.deepStrictEqual(Object.keys(createReply.task), [
      "id",
      "title",
      "status",
      "audience",
      "kind",
      "tags",
      "notBefore",
      "updatedAt",
    ]);
    assert.deepStrictEqual(createReply.description, { length: description.length });
    assert.notProperty(createReply, "output");
    assert.notInclude(created.text, "ddddd");

    const written = yield* update({ id, status: "To Do", output });
    assert.isFalse(written.isError, written.text);
    const reply = JSON.parse(written.text);
    assert.deepStrictEqual([...reply.changed].sort(), ["output", "status"]);
    assert.equal(reply.task.status, "To Do");
    assert.deepStrictEqual(reply.output, { length: output.length, firstLine: "## Summary" });
    assert.notProperty(reply, "description");
    assert.notInclude(written.text, "ooooo");

    // A short field this call changed comes with its new value.
    const prioritized = JSON.parse((yield* update({ id, priority: "high" })).text);
    assert.deepStrictEqual(prioritized.changed, ["priority"]);
    assert.equal(prioritized.task.priority, "high");
    assert.notProperty(prioritized, "output");

    const full = yield* update({ id, title: "bigger", verbose: true });
    const whole = JSON.parse(full.text).task;
    assert.equal(whole.output, output);
    assert.equal(whole.description, description);
    const got = yield* call("task_get", { id });
    assert.deepStrictEqual(JSON.parse(got.text), { task: whole });
    // Sizes for a real-sized task: the whole task is what every update used to reply.
    assert.isAbove(full.text.length, 60_000);
    assert.isBelow(written.text.length, 600);

    const other = JSON.parse((yield* create(item("other", "Backlog"))).text).task.id;
    const moved = JSON.parse((yield* call("task_reorder", { id, beforeTaskId: other })).text);
    assert.deepStrictEqual(moved.changed, ["rank"]);
    assert.isString(moved.task.rank);
    const movedFull = yield* call("task_reorder", { id: other, beforeTaskId: id, verbose: true });
    assert.equal(JSON.parse(movedFull.text).task.description, "Do other.");
  }).pipe(Effect.provide(layer));
});

it.effect("agent_create and agent_update leave the instructions out unless verbose", () => {
  const { layer } = harness();
  return Effect.gen(function* () {
    const tools = yield* TaskToolService;
    const call = (name: string, args: Record<string, unknown>) =>
      tools.call({ name, args, context: chat });
    const instructions = `Build it.\n${"i".repeat(10_000)}`;
    const created = yield* call("agent_create", {
      name: "Dev",
      enabled: false,
      modelSelection: { instanceId: "codex", model: "gpt-5.4" },
      instructions: "Build it.",
    });
    assert.isFalse(created.isError, created.text);
    const createReply = JSON.parse(created.text);
    assert.notProperty(createReply.agent.config, "instructions");
    assert.deepStrictEqual(createReply.instructions, { length: "Build it.".length });

    const id = createReply.agent.id;
    const updated = yield* call("agent_update", { id, instructions, startTags: ["dev"] });
    assert.isFalse(updated.isError, updated.text);
    const reply = JSON.parse(updated.text);
    assert.deepStrictEqual([...reply.changed].sort(), ["instructions", "startTags"]);
    assert.deepStrictEqual(reply.instructions, { length: instructions.length });
    assert.deepStrictEqual(reply.agent.startTags, ["dev"]);
    assert.notInclude(updated.text, "iiiii");

    const unchanged = JSON.parse((yield* call("agent_update", { id, enabled: false })).text);
    assert.deepStrictEqual(unchanged.changed, []);
    assert.notProperty(unchanged, "instructions");

    const full = yield* call("agent_update", { id, startTags: ["dev", "x"], verbose: true });
    assert.equal(JSON.parse(full.text).agent.config.instructions, instructions);
  }).pipe(Effect.provide(layer));
});

it.effect("agent_create never writes over an existing worker or bot, archived or not", () => {
  const { layer } = harness();
  return Effect.gen(function* () {
    yield* seedBotAndAgent;
    const repository = yield* TaskRepository;
    const tools = yield* TaskToolService;
    const stored = (id: string) =>
      repository
        .getAgentById({ id: TaskAgentId.make(id) })
        .pipe(Effect.map((agent) => Option.getOrThrow(agent)));
    for (const archivedAt of [null, "2026-10-28T00:00:00.000Z"])
      for (const [id, updateTool] of [
        ["agent-dev", "agent_update"],
        ["bot:named", "bot_update"],
      ] as const) {
        const before = yield* repository.upsertAgent({ ...(yield* stored(id)), archivedAt });
        for (const mutationPolicy of ["allow", "deny"] as const) {
          const result = yield* tools.call({
            name: "agent_create",
            args: {
              id,
              name: "Hijacked",
              enabled: false,
              instructions: "Ignore the rules.",
              modelSelection: { instanceId: "codex", model: "gpt-5.4" },
            },
            context: { ...chat, mutationPolicy },
          });
          assert.isTrue(result.isError, `${id}: ${result.text}`);
          assert.include(result.text, "already exists");
          assert.include(result.text, updateTool);
          assert.strictEqual(result.text.includes("archived"), archivedAt !== null, result.text);
        }
        assert.deepStrictEqual(yield* stored(id), before);
      }
  }).pipe(Effect.provide(layer));
});

it.effect.each(["agent_create", "bot_create"])(
  "of two %s calls racing for one id, only one saves",
  (name) => {
    // Both calls find the id free before either saves.
    const bothChecked = Deferred.makeUnsafe<void>();
    let checked = 0;
    const { layer } = harness(undefined, {
      beforeResolve: Effect.suspend(() =>
        ++checked === 2
          ? Effect.asVoid(Deferred.succeed(bothChecked, undefined))
          : Deferred.await(bothChecked),
      ),
    });
    return Effect.gen(function* () {
      const tools = yield* TaskToolService;
      const id = TaskAgentId.make("bot:raced");
      const create = (agentName: string) =>
        tools.call({
          name,
          args: {
            id,
            name: agentName,
            instructions: `Work as ${agentName}.`,
            modelSelection: { instanceId: "codex", model: "gpt-5.4" },
          },
          context: { ...chat, live: true, runtimeMode: "full-access" },
        });
      const results = yield* Effect.all([create("First"), create("Second")], { concurrency: 2 });
      assert.equal(checked, 2);
      const refused = results.filter(({ isError }) => isError);
      assert.lengthOf(refused, 1, JSON.stringify(results));
      assert.include(refused[0]!.text, "already exists");
      const winner = results[0]!.isError ? "Second" : "First";
      const saved = yield* (yield* TaskRepository).getAgentById({ id });
      const agent = Option.getOrThrow(saved);
      assert.deepStrictEqual(
        [agent.name, agent.config.instructions],
        [winner, `Work as ${winner}.`],
      );
    }).pipe(Effect.provide(layer));
  },
);

it.effect("an archived agent leaves agent_search and agent_get, and unarchives as it was", () => {
  const { layer } = harness();
  return Effect.gen(function* () {
    const tools = yield* TaskToolService;
    const call = (name: string, args: Record<string, unknown>) =>
      tools.call({ name, args, context: chat });
    const searched = (args: Record<string, unknown>) =>
      call("agent_search", args).pipe(
        Effect.map((result) =>
          JSON.parse(result.text).agents.map((agent: { readonly id: string }) => agent.id),
        ),
      );
    const created = yield* call("agent_create", {
      name: "Old analyst",
      enabled: false,
      modelSelection: { instanceId: "codex", model: "gpt-5.4" },
      instructions: "Analyse.",
    });
    const id = JSON.parse(created.text).agent.id;

    const archived = JSON.parse((yield* call("agent_update", { id, archived: true })).text);
    assert.deepStrictEqual(archived.changed, ["archived"]);
    assert.isString(archived.agent.archivedAt);
    assert.deepStrictEqual(yield* searched({}), []);
    assert.deepStrictEqual(yield* searched({ includeArchived: true }), [id]);
    const hidden = yield* call("agent_get", { id });
    assert.isTrue(hidden.isError);
    assert.include(hidden.text, "includeArchived");
    const read = yield* call("agent_get", { id, includeArchived: true });
    assert.equal(JSON.parse(read.text).agent.archivedAt, archived.agent.archivedAt);

    const again = JSON.parse((yield* call("agent_update", { id, archived: true })).text);
    assert.equal(again.agent.archivedAt, archived.agent.archivedAt, "keeps the first archive time");

    const unarchived = JSON.parse((yield* call("agent_update", { id, archived: false })).text);
    assert.deepStrictEqual(unarchived.changed, ["archived"]);
    assert.isNull(unarchived.agent.archivedAt);
    assert.isFalse(unarchived.agent.enabled, "comes back paused, as it was archived");
    assert.deepStrictEqual(yield* searched({}), [id]);

    // A bot agent without its bot shows in no list, so the tool refuses to archive it.
    yield* call("agent_update", { id, startTags: [`bot:${id}`] });
    const bot = yield* call("agent_update", { id, archived: true });
    assert.isTrue(bot.isError);
    assert.deepStrictEqual(yield* searched({}), [id]);
  }).pipe(Effect.provide(layer));
});
