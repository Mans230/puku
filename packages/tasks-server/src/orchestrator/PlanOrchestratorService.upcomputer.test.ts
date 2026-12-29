import { assert, it } from "@effect/vitest";
import {
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { PLAN_APPROVAL_STALE, TaskError } from "@t3tools/tasks-contracts/v1";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import {
  ProviderRegistry,
  runExperimentalFeatureMigrations,
  ThreadManagementService,
  TurnContextRefusal,
  type DispatchModelInput,
  type TurnContextInput,
} from "../../../../apps/server/src/extensionApi.ts";
import { BotService } from "../bots/BotService.ts";
import { TASK_MIGRATION_CONTRIBUTION } from "../persistence/migrations/index.ts";
import { TaskRepository } from "../persistence/TaskRepository.ts";
import * as PlanOrchestrator from "./PlanOrchestratorService.ts";

const threadId = ThreadId.make("thread:orch-1");
const projectId = ProjectId.make("project:orch");
const isTurnContextRefusal = Schema.is(TurnContextRefusal);
const plannerModel = { instanceId: ProviderInstanceId.make("claude"), model: "claude-opus" };
const executorModel = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-fast" };

const makeRun = (
  id: string,
  userMessageId: string,
  status: OrchestrationV2Run["status"] = "completed",
  modelSelection = plannerModel,
): OrchestrationV2Run =>
  ({
    id: RunId.make(id),
    threadId,
    ordinal: 1,
    providerInstanceId: modelSelection.instanceId,
    providerThreadId: "pt:1" as never,
    modelSelection,
    userMessageId: MessageId.make(userMessageId),
    activeAttemptId: null,
    rootNodeId: null,
    contextHandoffId: null,
    status,
    requestedAt: DateTime.makeUnsafe(0),
    startedAt: DateTime.makeUnsafe(1),
    completedAt: status === "completed" || status === "failed" ? DateTime.makeUnsafe(2) : null,
    updatedAt: DateTime.makeUnsafe(2),
  }) as unknown as OrchestrationV2Run;

const makeHarness = (options?: {
  readonly isBot?: boolean;
  readonly isSubagent?: boolean;
  readonly hasAgentRun?: boolean;
  readonly turnItemsByRun?: Map<string, ReadonlyArray<OrchestrationV2TurnItem>>;
  readonly runs?: Array<OrchestrationV2Run>;
}) => {
  /** What a test changes while the service runs. */
  const live = {
    providers: [plannerModel.instanceId, executorModel.instanceId],
    beforeProviders: Effect.void,
    /** Providers the chat's project turned off. */
    prohibited: [] as Array<ProviderInstanceId>,
    isBot: options?.isBot === true,
    /** The messages the runtime stored, by id. */
    readLedger: Effect.succeed([]) as Effect.Effect<ReadonlyArray<string>, Error>,
    readShell: Effect.void as Effect.Effect<unknown, Error>,
    threadExists: true,
    send: (_command: OrchestrationV2ServerCommand): Effect.Effect<unknown, Error> => Effect.void,
    events: Stream.empty as Stream.Stream<unknown>,
    readEventsFrom: [] as Array<number>,
  };
  const dispatched: Array<OrchestrationV2ServerCommand> = [];
  const runs = options?.runs ?? [];
  const turnItemsByRun = options?.turnItemsByRun ?? new Map();
  let runSeq = 100;

  const threads = {
    latestEventSequence: Effect.succeed(41),
    getThreadShell: (id: ThreadId) =>
      Effect.as(
        Effect.suspend(() => live.readShell),
        !live.threadExists
          ? null
          : {
              id,
              projectId,
              deletedAt: null,
              archivedAt: null,
              lineage: {
                parentThreadId: null,
                relationshipToParent: options?.isSubagent ? ("subagent" as const) : null,
                rootThreadId: id,
              },
              workflowRun: null,
            },
      ),
    getThreadRecords: (
      id: ThreadId,
      _kinds: ReadonlyArray<string>,
      filter?: { readonly turnItemRunIds?: ReadonlyArray<string> },
    ) =>
      Effect.succeed({
        thread: {
          id,
          projectId,
          deletedAt: null,
          archivedAt: null,
          lineage: {
            parentThreadId: null,
            relationshipToParent: options?.isSubagent ? ("subagent" as const) : null,
            rootThreadId: id,
          },
          workflowRun: null,
        },
        runs,
        turnItems: (filter?.turnItemRunIds ?? []).flatMap(
          (runId) => turnItemsByRun.get(runId) ?? [],
        ),
      }),
    isProviderInstanceEnabledForProject: (input: { readonly instanceId: ProviderInstanceId }) =>
      Effect.sync(() => !live.prohibited.includes(input.instanceId)),
    getMessagesById: () =>
      Effect.map(
        Effect.suspend(() => live.readLedger),
        (ids) => new Map(ids.map((id) => [id, { id }])),
      ),
    dispatch: (command: OrchestrationV2ServerCommand) => {
      dispatched.push(command);
      return Effect.andThen(live.send(command), accept(command));
    },
    streamDomainEventsFrom: (sequence: number) => {
      live.readEventsFrom.push(sequence);
      return live.events;
    },
  };
  const accept = (command: OrchestrationV2ServerCommand) => {
    if (command.type === "message.dispatch") {
      const id = RunId.make(`run:auto-${runSeq++}`);
      return Effect.succeed({
        storedEvents: [
          {
            event: {
              type: "run.created",
              payload: { id, userMessageId: command.messageId },
            },
          },
        ],
      });
    }
    return Effect.succeed({ storedEvents: [] });
  };

  const layer = PlanOrchestrator.layer.pipe(
    Layer.provideMerge(
      Layer.effectDiscard(runExperimentalFeatureMigrations([TASK_MIGRATION_CONTRIBUTION])).pipe(
        Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
      ),
    ),
    Layer.provide([
      Layer.succeed(ThreadManagementService, threads as never),
      Layer.succeed(ProviderRegistry, {
        getProviders: Effect.suspend(() => live.beforeProviders).pipe(
          Effect.map(() => live.providers.map((instanceId) => ({ instanceId }))),
        ),
      } as never),
      Layer.succeed(BotService, {
        forThread: () => Effect.sync(() => (live.isBot ? { agent: { id: "bot:1" } } : null)),
      } as never),
      Layer.succeed(TaskRepository, {
        findLatestAgentRunByThreadId: () =>
          Effect.succeed(options?.hasAgentRun ? Option.some({ id: "ar:1" }) : Option.none()),
      } as never),
      SecureRandom.layerWebCrypto,
    ]),
  );

  return { live, dispatched, runs, turnItemsByRun, layer };
};

const userMessage = (messageId: MessageId, hasEarlierMessages: boolean): DispatchModelInput => ({
  threadId,
  thread: {
    id: threadId,
    projectId,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    forkedFrom: null,
  },
  createdBy: "user",
  creationSource: "web",
  messageId,
  isMaintenanceCommand: false,
  requestedModelSelection: undefined,
  hasEarlierMessages: Effect.succeed(hasEarlierMessages),
});

const turnInput = (
  run: OrchestrationV2Run,
  createdBy: "user" | "agent" = "user",
): TurnContextInput => ({
  run,
  threadId,
  projectId,
  messageId: run.userMessageId,
  text: "",
  createdBy,
});

it.effect("runs auto-execute plan, execution, review, and completion cycle", () => {
  const h = makeHarness();
  return Effect.gen(function* () {
    const svc = yield* PlanOrchestrator.PlanOrchestratorService;
    yield* svc.setThread({
      threadId,
      enabled: true,
      plannerModel,
      executorModel,
      approvalMode: "auto",
      reviewAfterExecution: true,
      maxCycles: 3,
    });

    const forced = yield* svc.resolveDispatchModel(userMessage(MessageId.make("user:1"), true));
    assert.deepStrictEqual(forced, plannerModel);

    const planRun = makeRun("run:plan-1", "user:1", "completed", plannerModel);
    h.runs.push(planRun);
    const planCtx = yield* svc.turnContext({
      run: planRun,
      threadId,
      projectId,
      messageId: MessageId.make("user:1"),
      text: "Fix the bug",
      createdBy: "user",
    });
    assert.equal(planCtx.interactionMode, "plan");
    assert.isTrue(planCtx.readOnly);
    assert.isNotNull(yield* svc.toolCallRefusal(threadId, "t3_thread_send"));
    assert.isNull(yield* svc.toolCallRefusal(threadId, "orchestrator_handoff_plan"));
    assert.isTrue(yield* svc.isToolVisible(threadId, "orchestrator_handoff_plan"));
    assert.isFalse(yield* svc.isToolVisible(threadId, "orchestrator_handback"));

    yield* svc.recordHandoffPlan(threadId, {
      plan: "# Fix plan\n1. Edit file",
      summary: "Fix bug",
    });
    yield* svc.onRunEnded(planRun);

    const afterPlan = yield* svc.getThread(threadId);
    assert.equal(afterPlan?.phase, "executing");
    assert.equal(afterPlan?.cycleCount, 1);
    const execCmd = h.dispatched.find((c) => c.type === "message.dispatch");
    assert.isDefined(execCmd);
    if (execCmd?.type === "message.dispatch") {
      assert.deepStrictEqual(execCmd.modelSelection, executorModel);
      assert.equal(execCmd.notification?.source.kind, "plan_orchestrator");
    }

    const execRun = makeRun(
      afterPlan!.activeRunId!,
      execCmd!.type === "message.dispatch" ? execCmd.messageId : "",
      "completed",
      executorModel,
    );
    h.runs.push(execRun);
    h.turnItemsByRun.set(execRun.id, [
      {
        type: "assistant_message",
        text: "Applied fix and ran tests.",
      } as unknown as OrchestrationV2TurnItem,
    ]);
    const execCtx = yield* svc.turnContext({
      run: execRun,
      threadId,
      projectId,
      messageId: execRun.userMessageId,
      text: "Execute",
      createdBy: "agent",
    });
    assert.equal(execCtx.interactionMode, "default");
    assert.isUndefined(execCtx.readOnly);
    assert.isNull(yield* svc.toolCallRefusal(threadId, "t3_thread_send"));
    assert.isTrue(yield* svc.isToolVisible(threadId, "orchestrator_handback"));

    yield* svc.recordHandback(threadId, { reason: "Tests passed", status: "completed" });
    yield* svc.onRunEnded(execRun);

    const afterExec = yield* svc.getThread(threadId);
    assert.equal(afterExec?.phase, "reviewing");
    const reviewCmd = h.dispatched.filter((c) => c.type === "message.dispatch").at(-1);
    assert.isDefined(reviewCmd);
    if (reviewCmd === undefined || reviewCmd.type !== "message.dispatch") {
      assert.fail("Expected review message.dispatch command");
    }
    assert.deepStrictEqual(reviewCmd.modelSelection, plannerModel);
    assert.include(reviewCmd.text, "[plan review]");

    const reviewRun = makeRun(
      afterExec!.activeRunId!,
      reviewCmd.messageId,
      "completed",
      plannerModel,
    );
    h.runs.push(reviewRun);
    yield* svc.onRunEnded(reviewRun);

    const finalState = yield* svc.getThread(threadId);
    assert.equal(finalState?.phase, "idle");
    assert.isNull(finalState?.activeRunId);
  }).pipe(Effect.provide(h.layer));
});

it.effect("falls back to proposed_plan item and settles direct answers to idle", () => {
  const h = makeHarness();
  return Effect.gen(function* () {
    const svc = yield* PlanOrchestrator.PlanOrchestratorService;
    yield* svc.setThread({ threadId, enabled: true, plannerModel, executorModel });

    const qRun = makeRun("run:q", "user:q", "completed");
    h.runs.push(qRun);
    yield* svc.turnContext({
      run: qRun,
      threadId,
      projectId,
      messageId: MessageId.make("user:q"),
      text: "What does this file do?",
      createdBy: "user",
    });
    yield* svc.onRunEnded(qRun);
    assert.equal((yield* svc.getThread(threadId))?.phase, "idle");
    assert.equal(h.dispatched.length, 0);

    const pRun = makeRun("run:p", "user:p", "completed");
    h.runs.push(pRun);
    h.turnItemsByRun.set(pRun.id, [
      {
        type: "proposed_plan",
        markdown: "## Proposed steps\n- Do X",
      } as unknown as OrchestrationV2TurnItem,
    ]);
    yield* svc.turnContext({
      run: pRun,
      threadId,
      projectId,
      messageId: MessageId.make("user:p"),
      text: "Refactor",
      createdBy: "user",
    });
    yield* svc.onRunEnded(pRun);
    assert.equal((yield* svc.getThread(threadId))?.phase, "executing");
  }).pipe(Effect.provide(h.layer));
});

it.effect("pauses in awaiting_approval under confirm mode, approves or dismisses", () => {
  const h = makeHarness();
  return Effect.gen(function* () {
    const svc = yield* PlanOrchestrator.PlanOrchestratorService;
    yield* svc.setThread({
      threadId,
      enabled: true,
      plannerModel,
      executorModel,
      approvalMode: "confirm",
    });
    const planRun = makeRun("run:c1", "user:c1", "completed");
    h.runs.push(planRun);
    yield* svc.turnContext({
      run: planRun,
      threadId,
      projectId,
      messageId: MessageId.make("user:c1"),
      text: "Change config",
      createdBy: "user",
    });
    yield* svc.recordHandoffPlan(threadId, {
      plan: "Update config file",
      summary: "Update config",
    });
    yield* svc.onRunEnded(planRun);

    const awaiting = yield* svc.getThread(threadId);
    assert.equal(awaiting?.phase, "awaiting_approval");
    assert.equal(awaiting?.pendingPlan, "Update config file");

    const approved = yield* svc.approvePlan({
      threadId,
      approvalId: awaiting!.pendingApprovalId!,
    });
    assert.equal(approved.phase, "executing");

    const planRun2 = makeRun("run:c2", "user:c2", "completed");
    h.runs.push(planRun2);
    yield* svc.turnContext({
      run: planRun2,
      threadId,
      projectId,
      messageId: MessageId.make("user:c2"),
      text: "Change again",
      createdBy: "user",
    });
    yield* svc.recordHandoffPlan(threadId, { plan: "Second plan", summary: "Second" });
    yield* svc.onRunEnded(planRun2);
    const { pendingApprovalId } = (yield* svc.getThread(threadId))!;
    const dismissed = yield* svc.dismissPlan({ threadId, approvalId: pendingApprovalId! });
    assert.equal(dismissed.phase, "idle");
    assert.isNull(dismissed.pendingPlan);
  }).pipe(Effect.provide(h.layer));
});

it.effect("respects reviewAfterExecution=false unless executor explicitly calls handback", () => {
  const h = makeHarness();
  return Effect.gen(function* () {
    const svc = yield* PlanOrchestrator.PlanOrchestratorService;
    yield* svc.setThread({
      threadId,
      enabled: true,
      plannerModel,
      executorModel,
      reviewAfterExecution: false,
    });
    const p1 = makeRun("run:r1", "user:r1", "completed");
    h.runs.push(p1);
    yield* svc.turnContext({
      run: p1,
      threadId,
      projectId,
      messageId: MessageId.make("user:r1"),
      text: "Run",
      createdBy: "user",
    });
    yield* svc.recordHandoffPlan(threadId, { plan: "Plan 1" });
    yield* svc.onRunEnded(p1);
    const exec1 = makeRun(
      (yield* svc.getThread(threadId))!.activeRunId!,
      "plan-orch:exec:run:r1:c1",
    );
    h.runs.push(exec1);
    yield* svc.onRunEnded(exec1);
    assert.equal((yield* svc.getThread(threadId))?.phase, "idle");

    const p2 = makeRun("run:r2", "user:r2", "completed");
    h.runs.push(p2);
    yield* svc.turnContext({
      run: p2,
      threadId,
      projectId,
      messageId: MessageId.make("user:r2"),
      text: "Run 2",
      createdBy: "user",
    });
    yield* svc.recordHandoffPlan(threadId, { plan: "Plan 2" });
    yield* svc.onRunEnded(p2);
    const exec2 = makeRun(
      (yield* svc.getThread(threadId))!.activeRunId!,
      "plan-orch:exec:run:r2:c1",
    );
    h.runs.push(exec2);
    yield* svc.recordHandback(threadId, { reason: "Needs decision", status: "needs_decision" });
    yield* svc.onRunEnded(exec2);
    assert.equal((yield* svc.getThread(threadId))?.phase, "reviewing");
  }).pipe(Effect.provide(h.layer));
});

it.effect("enforces maxCycles, resets on failure, and recovers in-flight runs", () => {
  const h = makeHarness();
  return Effect.gen(function* () {
    const svc = yield* PlanOrchestrator.PlanOrchestratorService;
    yield* svc.setThread({
      threadId,
      enabled: true,
      plannerModel,
      executorModel,
      maxCycles: 1,
    });
    const p1 = makeRun("run:m1", "user:m1", "completed");
    h.runs.push(p1);
    yield* svc.turnContext({
      run: p1,
      threadId,
      projectId,
      messageId: MessageId.make("user:m1"),
      text: "Go",
      createdBy: "user",
    });
    yield* svc.recordHandoffPlan(threadId, { plan: "Step 1" });
    yield* svc.onRunEnded(p1);
    const exec1 = makeRun(
      (yield* svc.getThread(threadId))!.activeRunId!,
      "plan-orch:exec:run:m1:c1",
    );
    h.runs.push(exec1);
    yield* svc.onRunEnded(exec1);
    const refused = yield* Effect.exit(svc.recordHandoffPlan(threadId, { plan: "Step 2" }));
    assert.equal(refused._tag, "Failure");

    const failedRun = makeRun(
      (yield* svc.getThread(threadId))!.activeRunId!,
      "plan-orch:review:1",
      "failed",
    );
    yield* svc.onRunEnded(failedRun);
    assert.equal((yield* svc.getThread(threadId))?.phase, "idle");

    const pRec = makeRun("run:rec", "user:rec", "completed");
    h.runs.push(pRec);
    yield* svc.turnContext({
      run: pRec,
      threadId,
      projectId,
      messageId: MessageId.make("user:rec"),
      text: "Recover me",
      createdBy: "user",
    });
    yield* svc.recordHandoffPlan(threadId, { plan: "Recover plan" });
    yield* svc.recover;
    assert.equal((yield* svc.getThread(threadId))?.phase, "executing");
  }).pipe(Effect.provide(h.layer));
});

it.effect("auto-enables ordinary chats when defaultEnabled is true and skips bots", () => {
  const botHarness = makeHarness({ isBot: true });
  const ordinaryHarness = makeHarness();
  return Effect.gen(function* () {
    yield* Effect.gen(function* () {
      const svc = yield* PlanOrchestrator.PlanOrchestratorService;
      yield* svc.updateDefaults({ plannerModel, executorModel, defaultEnabled: true });
      const skipped = yield* svc.resolveDispatchModel(
        userMessage(MessageId.make("bot:msg"), false),
      );
      assert.isUndefined(skipped);
      const refused = yield* Effect.exit(svc.setThread({ threadId, enabled: true }));
      assert.equal(refused._tag, "Failure");
    }).pipe(Effect.provide(botHarness.layer));

    yield* Effect.gen(function* () {
      const svc = yield* PlanOrchestrator.PlanOrchestratorService;
      yield* svc.updateDefaults({ plannerModel, executorModel, defaultEnabled: true });
      const send = (hasEarlierMessages: boolean) =>
        svc.resolveDispatchModel(userMessage(MessageId.make("ord:msg"), hasEarlierMessages));
      assert.isUndefined(yield* send(true), "a chat already under way keeps its own model");
      assert.isNull(yield* svc.getThread(threadId));
      const selected = yield* send(false);
      assert.deepStrictEqual(selected, plannerModel);
      assert.isTrue((yield* svc.getThread(threadId))?.enabled);
    }).pipe(Effect.provide(ordinaryHarness.layer));
  });
});

/** Plans `plan` in answer to a new message, up to the approval it waits for. */
const planForApproval = Effect.fnUntraced(function* (
  h: ReturnType<typeof makeHarness>,
  key: string,
  plan: string,
) {
  const svc = yield* PlanOrchestrator.PlanOrchestratorService;
  const run = makeRun(`run:${key}`, `user:${key}`);
  h.runs.push(run);
  yield* svc.turnContext({
    run,
    threadId,
    projectId,
    messageId: run.userMessageId,
    text: key,
    createdBy: "user",
  });
  yield* svc.recordHandoffPlan(threadId, { plan });
  yield* svc.onRunEnded(run);
  return (yield* svc.getThread(threadId))!.pendingApprovalId!;
});

const confirming = {
  threadId,
  enabled: true,
  plannerModel,
  executorModel,
  approvalMode: "confirm",
} as const;

const executions = (h: ReturnType<typeof makeHarness>) =>
  h.dispatched.flatMap((command) => (command.type === "message.dispatch" ? [command.text] : []));

it.effect("a card for a replaced plan neither runs nor dismisses the plan that replaced it", () => {
  const h = makeHarness();
  return Effect.gen(function* () {
    const svc = yield* PlanOrchestrator.PlanOrchestratorService;
    yield* svc.setThread(confirming);
    const first = yield* planForApproval(h, "a", "Plan A");
    const second = yield* planForApproval(h, "b", "Plan B");
    const cards = h.dispatched.flatMap((command) =>
      command.type === "thread.notification.record" &&
      command.notification.source.kind === "plan_orchestrator"
        ? [command.notification.source.approvalId]
        : [],
    );
    assert.deepStrictEqual(cards, [first, second]);
    for (const act of [svc.approvePlan, svc.dismissPlan]) {
      const error = yield* Effect.flip(act({ threadId, approvalId: first }));
      assert.equal(error.code, PLAN_APPROVAL_STALE);
    }
    assert.deepStrictEqual(executions(h), []);
    assert.equal((yield* svc.getThread(threadId))?.pendingApprovalId, second);

    // The approval also names the executor.
    yield* svc.setThread({ ...confirming, executorModel: plannerModel });
    const third = (yield* svc.getThread(threadId))!.pendingApprovalId!;
    assert.notEqual(third, second);
    const stale = yield* Effect.flip(svc.approvePlan({ threadId, approvalId: second }));
    assert.equal(stale.code, PLAN_APPROVAL_STALE);

    // A send that fails leaves the same plan waiting, and only one approval can take it.
    h.live.send = () => Effect.fail(new TaskError({ message: "offline" }));
    assert.equal(
      (yield* Effect.exit(svc.approvePlan({ threadId, approvalId: third })))._tag,
      "Failure",
    );
    assert.equal((yield* svc.getThread(threadId))?.pendingApprovalId, third);
    h.live.send = () => Effect.void;
    h.dispatched.length = 0;
    const both = yield* Effect.forEach(
      [1, 2],
      () => Effect.exit(svc.approvePlan({ threadId, approvalId: third })),
      { concurrency: "unbounded" },
    );
    assert.deepStrictEqual(both.map((exit) => exit._tag).toSorted(), ["Failure", "Success"]);
    assert.equal(executions(h).length, 1);
    assert.include(executions(h)[0], "Plan B");
  }).pipe(Effect.provide(h.layer));
});

it.effect("a message sent while a plan is handed off does not deadlock with it", () => {
  const h = makeHarness();
  return Effect.gen(function* () {
    const svc = yield* PlanOrchestrator.PlanOrchestratorService;
    // The runtime holds this lock through a dispatch, including while it asks for the model.
    const threadLock = yield* KeyedLock.make<ThreadId>();
    const messageHasLock = yield* Deferred.make<void>();
    const handoffSends = yield* Deferred.make<void>();
    h.live.send = (command) =>
      command.type === "message.dispatch"
        ? Deferred.succeed(handoffSends, undefined).pipe(
            Effect.andThen(threadLock.withLock(threadId, Effect.void)),
          )
        : Effect.void;
    yield* svc.setThread(confirming);
    const approvalId = yield* planForApproval(h, "a", "Plan A");
    const message = makeRun("run:next", "user:next");
    const sending = yield* threadLock
      .withLock(
        threadId,
        Effect.gen(function* () {
          yield* Deferred.succeed(messageHasLock, undefined);
          yield* Deferred.await(handoffSends);
          const model = yield* svc.resolveDispatchModel(userMessage(message.userMessageId, true));
          assert.deepStrictEqual(model, plannerModel);
          yield* svc.turnContext({
            run: message,
            threadId,
            projectId,
            messageId: message.userMessageId,
            text: "Next",
            createdBy: "user",
          });
        }),
      )
      .pipe(Effect.forkChild);
    yield* Deferred.await(messageHasLock);
    const approved = yield* svc.approvePlan({ threadId, approvalId });
    yield* Fiber.join(sending);
    // The newer turn owns the chat now, so the handoff leaves its state alone.
    assert.equal(approved.phase, "planning");
    assert.equal((yield* svc.getThread(threadId))?.activeRunId, message.id);
  }).pipe(Effect.provide(h.layer));
});

it.effect("recovery keeps a chat it cannot read now and forgets only a deleted one", () => {
  const h = makeHarness();
  return Effect.gen(function* () {
    const svc = yield* PlanOrchestrator.PlanOrchestratorService;
    yield* svc.setThread({ threadId, enabled: true, plannerModel, executorModel });
    const run = makeRun("run:cut", "user:cut");
    h.runs.push(run);
    yield* svc.turnContext({
      run,
      threadId,
      projectId,
      messageId: run.userMessageId,
      text: "Go",
      createdBy: "user",
    });
    yield* svc.recordHandoffPlan(threadId, { plan: "Plan" });
    h.live.readShell = Effect.fail(new TaskError({ message: "database is locked" }));
    yield* svc.recover;
    assert.equal((yield* svc.getThread(threadId))?.phase, "planning");
    h.live.readShell = Effect.void;
    yield* TestClock.adjust("1 second");
    assert.equal((yield* svc.getThread(threadId))?.phase, "executing");

    h.live.threadExists = false;
    yield* svc.recover;
    assert.isNull(yield* svc.getThread(threadId));
  }).pipe(Effect.provide(h.layer));
});

it.effect(
  "a run that ends during recovery is settled, and a failed review hands the chat back",
  () => {
    const h = makeHarness();
    return Effect.gen(function* () {
      const svc = yield* PlanOrchestrator.PlanOrchestratorService;
      yield* svc.setThread(confirming);
      const approvalId = yield* planForApproval(h, "a", "Plan A");
      yield* svc.approvePlan({ threadId, approvalId });
      const { activeRunId } = (yield* svc.getThread(threadId))!;
      const sent = h.dispatched.flatMap((c) =>
        c.type === "message.dispatch" ? [c.messageId] : [],
      );
      const execution = (status: OrchestrationV2Run["status"]) =>
        makeRun(activeRunId!, sent[0]!, status, executorModel);
      // Recovery still reads the run as running; its end is only among the replayed events.
      h.runs.push(execution("running"));
      h.live.events = Stream.make({
        type: "run.updated",
        threadId,
        payload: execution("completed"),
      });
      h.live.send = (command) =>
        command.type === "message.dispatch"
          ? Effect.fail(new TaskError({ message: "offline" }))
          : Effect.void;
      yield* svc.run;
      assert.deepStrictEqual(h.live.readEventsFrom, [41]);
      yield* TestClock.adjust("1 second");
      const settled = yield* svc.getThread(threadId);
      assert.equal(settled?.phase, "idle");
      assert.equal(settled?.lastPlan, "Plan A");
      const last = h.dispatched.at(-1);
      assert.equal(
        last?.type === "thread.notification.record" ? last.notification.summary : undefined,
        "Could not hand back to planner",
      );
    }).pipe(Effect.provide(h.layer));
  },
);

it.effect("a planning turn that a restart cut stays read-only in the run that continues it", () => {
  const h = makeHarness();
  return Effect.gen(function* () {
    const svc = yield* PlanOrchestrator.PlanOrchestratorService;
    yield* svc.setThread({ threadId, enabled: true, plannerModel, executorModel });
    const cut = makeRun("run:cut", "user:cut", "interrupted");
    const context = (run: OrchestrationV2Run, createdBy: "user" | "agent") =>
      svc.turnContext({
        run,
        threadId,
        projectId,
        messageId: run.userMessageId,
        text: "",
        createdBy,
      });
    yield* context(cut, "user");
    yield* svc.onRunEnded(cut);
    assert.equal((yield* svc.getThread(threadId))?.phase, "idle");
    const continuing = {
      ...makeRun("run:continuing", "restart:1", "running"),
      restartContinuationOfRunId: cut.id,
    };
    const continued = yield* context(continuing, "agent");
    assert.isTrue(continued.readOnly);
    assert.equal((yield* svc.getThread(threadId))?.phase, "planning");
    assert.isUndefined((yield* context(makeRun("run:other", "wake:1"), "agent")).readOnly);
  }).pipe(Effect.provide(h.layer));
});

it.effect("turns off a chat and the defaults after their provider was removed", () => {
  const h = makeHarness();
  return Effect.gen(function* () {
    const svc = yield* PlanOrchestrator.PlanOrchestratorService;
    yield* svc.updateDefaults({ plannerModel, executorModel, defaultEnabled: true });
    yield* svc.setThread({ threadId, enabled: true, plannerModel, executorModel });
    h.live.providers = [];
    const off = { plannerModel, executorModel };
    assert.isFalse((yield* svc.setThread({ threadId, enabled: false, ...off })).enabled);
    assert.isFalse((yield* svc.updateDefaults({ defaultEnabled: false, ...off })).defaultEnabled);
    assert.equal((yield* Effect.exit(svc.setThread({ threadId, enabled: true })))._tag, "Failure");
  }).pipe(Effect.provide(h.layer));
});

const awaitingCards = (h: ReturnType<typeof makeHarness>) =>
  h.dispatched.flatMap((command) =>
    command.type === "thread.notification.record" &&
    command.notification.source.kind === "plan_orchestrator" &&
    command.notification.source.step === "awaiting_approval"
      ? [command.notification.source]
      : [],
  );

const sentMessages = (h: ReturnType<typeof makeHarness>) =>
  h.dispatched.flatMap((command) => (command.type === "message.dispatch" ? [command] : []));

it.effect("an approval whose handoff failed never starts an executor chosen meanwhile", () => {
  const h = makeHarness();
  return Effect.gen(function* () {
    const svc = yield* PlanOrchestrator.PlanOrchestratorService;
    const otherExecutor = { instanceId: executorModel.instanceId, model: "gpt-other" };
    yield* svc.setThread(confirming);
    const approvalId = yield* planForApproval(h, "a", "Plan A");
    const sending = yield* Deferred.make<void>();
    const answer = yield* Deferred.make<void>();
    h.live.send = (command) =>
      command.type === "message.dispatch"
        ? Deferred.succeed(sending, undefined).pipe(
            Effect.andThen(Deferred.await(answer)),
            Effect.andThen(Effect.fail(new TaskError({ message: "offline" }))),
          )
        : Effect.void;
    const approval = yield* svc
      .approvePlan({ threadId, approvalId })
      .pipe(Effect.exit, Effect.forkChild);
    yield* Deferred.await(sending);
    yield* svc.setThread({ ...confirming, executorModel: otherExecutor });
    yield* Deferred.succeed(answer, undefined);
    assert.equal((yield* Fiber.join(approval))._tag, "Failure");

    const waiting = yield* svc.getThread(threadId);
    assert.equal(waiting?.phase, "awaiting_approval");
    assert.notEqual(waiting?.pendingApprovalId, approvalId);
    h.live.send = () => Effect.void;
    const before = sentMessages(h).length;
    const stale = yield* Effect.flip(svc.approvePlan({ threadId, approvalId }));
    assert.equal(stale.code, PLAN_APPROVAL_STALE);
    assert.equal(sentMessages(h).length, before);
    // The plan has a card again, which names the executor it now approves.
    const card = awaitingCards(h).at(-1);
    assert.equal(card?.approvalId, waiting?.pendingApprovalId);
    assert.deepStrictEqual(card?.executorModel, otherExecutor);
    yield* svc.approvePlan({ threadId, approvalId: card!.approvalId! });
    assert.deepStrictEqual(sentMessages(h).at(-1)?.modelSelection, otherExecutor);
  }).pipe(Effect.provide(h.layer));
});

it.effect("a queued handoff the chat moved on from is refused before its turn starts", () => {
  const h = makeHarness();
  return Effect.gen(function* () {
    const svc = yield* PlanOrchestrator.PlanOrchestratorService;
    const refused = Effect.fnUntraced(function* (run: OrchestrationV2Run) {
      const error = yield* Effect.flip(svc.turnContext(turnInput(run, "agent")));
      assert.isTrue(isTurnContextRefusal(error));
    });
    const execute = Effect.fnUntraced(function* (key: string) {
      yield* svc.approvePlan({ threadId, approvalId: yield* planForApproval(h, key, "Plan") });
      const { activeRunId } = (yield* svc.getThread(threadId))!;
      return makeRun(activeRunId!, sentMessages(h).at(-1)!.messageId, "running", executorModel);
    });
    yield* svc.setThread(confirming);
    yield* refused(makeRun("run:forged", "plan-orch:exec:forged", "running"));

    const reset = yield* execute("reset");
    yield* svc.resetThread(threadId);
    yield* refused(reset);

    // Another plan's execution owns the same phase now.
    const older = yield* execute("older");
    const newer = yield* execute("newer");
    yield* refused(older);
    assert.isUndefined((yield* svc.turnContext(turnInput(newer, "agent"))).readOnly);

    // A review that is still queued when Orchestrator goes off.
    const ended = { ...newer, status: "completed" as const };
    h.runs.push(ended);
    yield* svc.onRunEnded(ended);
    const { activeRunId, phase } = (yield* svc.getThread(threadId))!;
    assert.equal(phase, "reviewing");
    const review = makeRun(activeRunId!, sentMessages(h).at(-1)!.messageId, "running");
    yield* svc.setThread({ threadId, enabled: false });
    yield* refused(review);
  }).pipe(Effect.provide(h.layer));
});

it.effect(
  "retrying the original user message after reset cannot hand a plan to the executor",
  () => {
    const h = makeHarness();
    return Effect.gen(function* () {
      const svc = yield* PlanOrchestrator.PlanOrchestratorService;
      yield* svc.setThread({ threadId, enabled: true, plannerModel, executorModel });
      const plan = makeRun("run:retry", "user:retry");
      h.runs.push(plan);
      h.turnItemsByRun.set(plan.id, [
        { type: "proposed_plan", markdown: "Do the work" } as OrchestrationV2TurnItem,
      ]);
      yield* svc.turnContext(turnInput(plan));
      yield* svc.resetThread(threadId);

      const retry = yield* svc.turnContext(turnInput(plan));
      assert.isTrue(retry.readOnly);
      assert.isFalse(yield* svc.isToolVisible(threadId, "orchestrator_handoff_plan"));
      yield* svc.onRunEnded(plan);
      assert.deepStrictEqual(sentMessages(h), []);
      assert.equal((yield* svc.getThread(threadId))?.phase, "idle");
      yield* svc.turnContext(turnInput(makeRun("run:next", "user:next")));
      assert.equal((yield* svc.getThread(threadId))?.phase, "planning");
    }).pipe(Effect.provide(h.layer));
  },
);

it.effect("a planning or review turn stays read-only after Orchestrator is reset or off", () => {
  const h = makeHarness();
  return Effect.gen(function* () {
    const svc = yield* PlanOrchestrator.PlanOrchestratorService;
    const change = "t3_thread_send";
    const plan = makeRun("run:plan", "user:plan", "running");
    yield* svc.setThread({ threadId, enabled: true, plannerModel, executorModel });
    yield* svc.turnContext(turnInput(plan));
    yield* svc.resetThread(threadId);
    assert.isNotNull(yield* svc.toolCallRefusal(threadId, change));
    assert.isTrue((yield* svc.turnContext(turnInput(plan, "agent"))).readOnly);
    yield* svc.setThread({ threadId, enabled: false });
    assert.isNotNull(yield* svc.toolCallRefusal(threadId, change));

    // A restart that cuts it goes on under the same limits.
    const continuing = {
      ...makeRun("run:continuing", "restart:plan", "running"),
      restartContinuationOfRunId: plan.id,
    };
    assert.isTrue((yield* svc.turnContext(turnInput(continuing, "agent"))).readOnly);
    assert.isNotNull(yield* svc.toolCallRefusal(threadId, change));

    // The user's next message is an ordinary turn.
    assert.deepStrictEqual(
      yield* svc.turnContext(turnInput(makeRun("run:next", "user:next", "running"))),
      { text: "" },
    );
    assert.isNull(yield* svc.toolCallRefusal(threadId, change));

    yield* svc.setThread({ threadId, enabled: true });
    const second = makeRun("run:second", "user:second");
    h.runs.push(second);
    yield* svc.turnContext(turnInput(second));
    yield* svc.recordHandoffPlan(threadId, { plan: "Plan" });
    yield* svc.onRunEnded(second);
    const execution = makeRun(
      (yield* svc.getThread(threadId))!.activeRunId!,
      sentMessages(h).at(-1)!.messageId,
    );
    h.runs.push(execution);
    yield* svc.turnContext(turnInput(execution, "agent"));
    yield* svc.onRunEnded(execution);
    const review = makeRun(
      (yield* svc.getThread(threadId))!.activeRunId!,
      sentMessages(h).at(-1)!.messageId,
      "running",
    );
    assert.isTrue((yield* svc.turnContext(turnInput(review, "agent"))).readOnly);
    yield* svc.setThread({ threadId, enabled: false });
    assert.isTrue((yield* svc.turnContext(turnInput(review, "agent"))).readOnly);
    assert.isNotNull(yield* svc.toolCallRefusal(threadId, change));
  }).pipe(Effect.provide(h.layer));
});

it.effect("a defaults update waiting on provider validation cannot undo confirmation", () => {
  const h = makeHarness();
  return Effect.gen(function* () {
    const svc = yield* PlanOrchestrator.PlanOrchestratorService;
    const checking = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    h.live.beforeProviders = Deferred.succeed(checking, undefined).pipe(
      Effect.andThen(Deferred.await(release)),
    );
    const model = yield* svc.updateDefaults({ plannerModel }).pipe(Effect.forkChild);
    yield* Deferred.await(checking);
    const approval = yield* svc
      .updateDefaults({ approvalMode: "confirm" })
      .pipe(Effect.forkChild({ startImmediately: true }));
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(model);
    yield* Fiber.join(approval);
    const defaults = yield* svc.getDefaults;
    assert.equal(defaults.approvalMode, "confirm");
    assert.deepStrictEqual(defaults.plannerModel, plannerModel);
  }).pipe(Effect.provide(h.layer));
});

it.effect(
  "unreadable saved models fail settings reads and edits without replacing confirmation",
  () => {
    const h = makeHarness();
    return Effect.gen(function* () {
      const svc = yield* PlanOrchestrator.PlanOrchestratorService;
      const sql = yield* SqlClient.SqlClient;
      yield* svc.updateDefaults({ plannerModel, executorModel });
      yield* svc.setThread(confirming);
      yield* sql`UPDATE plan_orchestrator_defaults SET executor_model_json = '{}'`;
      assert.equal((yield* Effect.flip(svc.getDefaults))._tag, "TaskError");
      assert.equal((yield* Effect.flip(svc.updateDefaults({ maxCycles: 2 })))._tag, "TaskError");
      // Bad global defaults do not prevent turning off an independently configured chat.
      assert.isFalse((yield* svc.setThread({ threadId, enabled: false })).enabled);
      yield* sql`UPDATE plan_orchestrator_defaults SET executor_model_json = ${JSON.stringify(executorModel)}`;
      yield* sql`UPDATE thread_plan_orchestrators SET planner_model_json = '{'`;
      assert.equal((yield* Effect.flip(svc.getThread(threadId)))._tag, "TaskError");
      assert.equal(
        (yield* Effect.flip(svc.setThread({ threadId, enabled: true })))._tag,
        "TaskError",
      );
      assert.deepStrictEqual(yield* sql`SELECT approval_mode FROM thread_plan_orchestrators`, [
        { approval_mode: "confirm" },
      ]);
    }).pipe(Effect.provide(h.layer));
  },
);

it.effect("a change to one setting keeps the others the chat has saved", () => {
  const h = makeHarness();
  return Effect.gen(function* () {
    const svc = yield* PlanOrchestrator.PlanOrchestratorService;
    yield* svc.setThread(confirming);
    const changed = yield* svc.setThread({ threadId, reviewAfterExecution: false });
    assert.isTrue(changed.enabled);
    assert.equal(changed.approvalMode, "confirm");
    assert.isFalse(changed.reviewAfterExecution);
    assert.deepEqual(changed.plannerModel, confirming.plannerModel);
    const off = yield* svc.setThread({ threadId, enabled: false });
    assert.equal(off.approvalMode, "confirm");
    assert.isFalse(off.reviewAfterExecution);
  }).pipe(Effect.provide(h.layer));
});

it.effect("a new request joins only the turn that is planning, whatever models are paired", () => {
  const h = makeHarness();
  return Effect.gen(function* () {
    const svc = yield* PlanOrchestrator.PlanOrchestratorService;
    const ordinary = makeRun("run:ordinary", "user:ordinary", "running");
    assert.isTrue(yield* svc.mayJoinTurn(ordinary));
    yield* svc.setThread({ threadId, enabled: true, plannerModel, executorModel: plannerModel });
    assert.isFalse(yield* svc.mayJoinTurn(ordinary), "a turn from before Orchestrator was on");
    const plan = makeRun("run:plan", "user:plan");
    h.runs.push(plan);
    yield* svc.turnContext(turnInput(plan));
    assert.isTrue(yield* svc.mayJoinTurn(plan));
    yield* svc.recordHandoffPlan(threadId, { plan: "Plan" });
    assert.isFalse(yield* svc.mayJoinTurn(plan), "a plan already handed off");
    yield* svc.onRunEnded(plan);
    const execution = makeRun(
      (yield* svc.getThread(threadId))!.activeRunId!,
      sentMessages(h).at(-1)!.messageId,
      "running",
    );
    assert.isFalse(yield* svc.mayJoinTurn(execution));
  }).pipe(Effect.provide(h.layer));
});

it.effect("a new chat is refused, not run without a plan, when its default pair can't run", () => {
  const h = makeHarness();
  return Effect.gen(function* () {
    const svc = yield* PlanOrchestrator.PlanOrchestratorService;
    yield* svc.updateDefaults({ plannerModel, executorModel, defaultEnabled: true });
    const first = userMessage(MessageId.make("user:first"), false);
    for (const { instanceId } of [plannerModel, executorModel]) {
      h.live.prohibited = [instanceId];
      const refusal = yield* Effect.flip(svc.resolveDispatchModel(first));
      assert.equal(refusal._tag, "DispatchModelRefusal");
      assert.include(refusal.message, `(${instanceId}) is disabled for this project`);
      assert.isNull(yield* svc.getThread(threadId));
    }
    h.live.prohibited = [];
    const unread = yield* Effect.flip(
      svc.resolveDispatchModel({
        ...first,
        hasEarlierMessages: Effect.fail(new TaskError({ message: "database is locked" })),
      }),
    );
    assert.equal(unread._tag, "DispatchModelRefusal");
    assert.deepStrictEqual(yield* svc.resolveDispatchModel(first), plannerModel);
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE thread_plan_orchestrators SET planner_model_json = '{'`;
    const damaged = yield* Effect.flip(svc.resolveDispatchModel(first));
    assert.equal(damaged._tag, "DispatchModelRefusal");
  }).pipe(Effect.provide(h.layer));
});

it.effect("a handoff whose delivery can't be read stays reserved until the ledger answers", () => {
  const h = makeHarness();
  return Effect.gen(function* () {
    const svc = yield* PlanOrchestrator.PlanOrchestratorService;
    yield* svc.setThread(confirming);
    const lost = Effect.fnUntraced(function* (key: string) {
      const approvalId = yield* planForApproval(h, key, "Plan");
      h.live.send = (command) =>
        Effect.suspend(() => {
          if (command.type !== "message.dispatch") return Effect.void;
          h.live.readLedger = Effect.fail(new TaskError({ message: "database is locked" }));
          h.live.readShell = h.live.readLedger;
          return Effect.fail(new TaskError({ message: "connection lost" }));
        });
      const before = sentMessages(h).length;
      yield* Effect.exit(svc.approvePlan({ threadId, approvalId }));
      assert.equal((yield* svc.getThread(threadId))?.phase, "executing");
      // The first send may be running, so the same approval must not send a second one.
      h.live.send = () => Effect.void;
      yield* TestClock.adjust("1 second");
      const again = yield* Effect.flip(svc.approvePlan({ threadId, approvalId }));
      assert.equal(again.code, PLAN_APPROVAL_STALE);
      assert.equal(sentMessages(h).length, before + 1);
      return { approvalId, messageId: sentMessages(h).at(-1)!.messageId };
    });

    const absent = yield* lost("absent");
    h.live.readShell = Effect.void;
    yield* TestClock.adjust("10 seconds");
    assert.include(yield* svc.getThread(threadId), {
      phase: "awaiting_approval",
      pendingApprovalId: absent.approvalId,
    });

    const committed = yield* lost("committed");
    h.runs.push(makeRun("run:committed", committed.messageId, "running", executorModel));
    h.live.readShell = Effect.void;
    yield* TestClock.adjust("10 seconds");
    assert.include(yield* svc.getThread(threadId), {
      phase: "executing",
      activeRunId: RunId.make("run:committed"),
      pendingPlan: null,
    });
    assert.equal(sentMessages(h).length, 2);
  }).pipe(Effect.provide(h.layer));
});

it.effect("a chat that became a bot's approves no plan and sends as an ordinary chat", () => {
  const h = makeHarness();
  return Effect.gen(function* () {
    const svc = yield* PlanOrchestrator.PlanOrchestratorService;
    yield* svc.setThread(confirming);
    const approvalId = yield* planForApproval(h, "a", "Plan A");
    h.live.isBot = true;
    const refused = yield* Effect.flip(svc.approvePlan({ threadId, approvalId }));
    assert.include(refused.message, "unavailable in bot chats");
    assert.deepStrictEqual(executions(h), []);
    assert.isFalse((yield* svc.getThread(threadId))?.enabled);

    h.live.isBot = false;
    yield* svc.setThread(confirming);
    h.live.isBot = true;
    const message = userMessage(MessageId.make("user:bot"), true);
    assert.isUndefined(yield* svc.resolveDispatchModel(message));
    assert.isFalse((yield* svc.getThread(threadId))?.enabled);
  }).pipe(Effect.provide(h.layer));
});
