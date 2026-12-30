import {
  CommandId,
  IsoDateTime,
  MessageId,
  ModelSelection,
  NonNegativeInt,
  PositiveInt,
  type ProjectId,
  RunId,
  ThreadId,
  type OrchestrationV2Notification,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import {
  isPlanOrchestratorThread,
  PLAN_APPROVAL_STALE,
  PLAN_ORCHESTRATOR_DEFAULT_CYCLES,
  PLAN_ORCHESTRATOR_MAX_CYCLES,
  PLAN_ORCHESTRATOR_MIN_CYCLES,
  TaskError,
  PlanOrchestratorApprovalMode,
  type PlanOrchestratorChange,
  type PlanOrchestratorDefaults,
  type PlanOrchestratorDefaultsUpdateInput,
  type PlanOrchestratorPhase,
  type ThreadPlanApprovalInput,
  type ThreadPlanOrchestratorSetInput,
  type ThreadPlanOrchestratorState,
} from "@t3tools/tasks-contracts/v1";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import * as Stream from "effect/Stream";

import {
  DispatchModelRefusal,
  isActiveRun,
  ProviderRegistry,
  ThreadManagementService,
  TurnContextRefusal,
  type DispatchModelInput,
  type DispatchModelResolver,
  type TurnJoinGate,
} from "../../../../apps/server/src/extensionApi.ts";
import type {
  TurnContext,
  TurnContextInput,
} from "../../../../apps/server/src/orchestration-v2/TurnContext.ts";
import { BotService } from "../bots/BotService.ts";
import { recoveryNote } from "../bots/BotContextRecovery.ts";
import { continuedRunId, isGroupThread } from "../bots/BotTurnOrigin.ts";
import { TaskRepository } from "../persistence/TaskRepository.ts";
import {
  detachedPlannerTurnContextText,
  executorTurnContextText,
  extractPlanSummary,
  formatExecutionPrompt,
  formatModelLabel,
  formatReviewPrompt,
  isPlanOrchestratorExecMessage,
  isPlanOrchestratorMessage,
  isPlanOrchestratorReviewMessage,
  PLAN_ORCH_APPROVE_PREFIX,
  PLAN_ORCH_EXEC_PREFIX,
  PLAN_ORCH_REVIEW_PREFIX,
  plannerTurnContextText,
} from "./PlanOrchestratorPrompts.ts";

const decodeModel = Schema.decodeUnknownOption(Schema.fromJsonString(ModelSelection));
const encodeModel = Schema.encodeSync(Schema.fromJsonString(ModelSelection));

const isApprovalMode = Schema.is(PlanOrchestratorApprovalMode);

const decodePhase = (value: string): PlanOrchestratorPhase => {
  switch (value) {
    case "planning":
    case "awaiting_approval":
    case "executing":
    case "reviewing":
      return value;
    default:
      return "idle";
  }
};

const clampCycles = (value: number): number =>
  Math.max(PLAN_ORCHESTRATOR_MIN_CYCLES, Math.min(PLAN_ORCHESTRATOR_MAX_CYCLES, Math.round(value)));

const fail = (message: string, code?: string) =>
  new TaskError({ message, ...(code === undefined ? {} : { code }) });

const isTaskError = Schema.is(TaskError);
const settingsError = "Puku couldn't read or save the orchestrator settings.";

const asError = (cause: unknown): TaskError =>
  isTaskError(cause)
    ? cause
    : new TaskError({
        message: settingsError,
        cause,
      });

const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

interface DefaultsRow {
  readonly planner_model_json: string | null;
  readonly executor_model_json: string | null;
  readonly approval_mode: string;
  readonly review_after_execution: number;
  readonly max_cycles: number;
  readonly default_enabled: number;
  readonly updated_at: string;
}

interface ThreadRow {
  readonly thread_id: string;
  readonly enabled: number;
  readonly planner_model_json: string;
  readonly executor_model_json: string;
  readonly approval_mode: string;
  readonly review_after_execution: number;
  readonly max_cycles: number;
  readonly phase: string;
  readonly cycle_count: number;
  readonly active_run_id: string | null;
  readonly source_user_message_id: string | null;
  readonly pending_plan: string | null;
  readonly pending_plan_summary: string | null;
  readonly pending_approval_id: string | null;
  readonly active_message_id: string | null;
  readonly pending_handback_reason: string | null;
  readonly read_only_run_id: string | null;
  readonly last_plan: string | null;
  readonly last_plan_summary: string | null;
  readonly updated_at: string;
}

interface DecodedThreadRow {
  readonly threadId: ThreadId;
  readonly enabled: boolean;
  readonly plannerModel: ModelSelection;
  readonly executorModel: ModelSelection;
  readonly approvalMode: PlanOrchestratorApprovalMode;
  readonly reviewAfterExecution: boolean;
  readonly maxCycles: number;
  readonly phase: PlanOrchestratorPhase;
  readonly cycleCount: number;
  readonly activeRunId: RunId | null;
  readonly sourceUserMessageId: string | null;
  readonly pendingPlan: string | null;
  readonly pendingPlanSummary: string | null;
  /** Stands for `pendingPlan` run by `executorModel`: a change of either takes a new id. */
  readonly pendingApprovalId: string | null;
  /**
   * The message whose turn owns the current phase. A handoff saves it before its message is sent,
   * so whoever writes next can tell whether that handoff still holds.
   */
  readonly activeMessageId: string | null;
  readonly pendingHandbackReason: string | null;
  /**
   * The latest run that started read-only. It stays so until another turn starts, whatever the
   * settings become meanwhile.
   */
  readonly readOnlyRunId: RunId | null;
  readonly lastPlan: string | null;
  readonly lastPlanSummary: string | null;
  readonly updatedAt: IsoDateTime;
}

const decodeDefaultsRow = (
  row: DefaultsRow | undefined,
  fallbackUpdatedAt: string,
): PlanOrchestratorDefaults | null => {
  if (row === undefined) {
    return {
      plannerModel: null,
      executorModel: null,
      approvalMode: "auto",
      reviewAfterExecution: true,
      maxCycles: PLAN_ORCHESTRATOR_DEFAULT_CYCLES,
      defaultEnabled: false,
      updatedAt: IsoDateTime.make(fallbackUpdatedAt),
    };
  }
  const planner =
    row.planner_model_json === null ? null : Option.getOrNull(decodeModel(row.planner_model_json));
  const executor =
    row.executor_model_json === null
      ? null
      : Option.getOrNull(decodeModel(row.executor_model_json));
  if (
    (row.planner_model_json !== null && planner === null) ||
    (row.executor_model_json !== null && executor === null) ||
    !isApprovalMode(row.approval_mode)
  )
    return null;
  return {
    plannerModel: planner,
    executorModel: executor,
    approvalMode: row.approval_mode,
    reviewAfterExecution: row.review_after_execution === 1,
    maxCycles: clampCycles(row.max_cycles),
    defaultEnabled: row.default_enabled === 1,
    updatedAt: IsoDateTime.make(row.updated_at),
  };
};

const decodeThreadRow = (row: ThreadRow | undefined): DecodedThreadRow | null => {
  if (row === undefined) return null;
  const planner = decodeModel(row.planner_model_json);
  const executor = decodeModel(row.executor_model_json);
  if (Option.isNone(planner) || Option.isNone(executor) || !isApprovalMode(row.approval_mode))
    return null;
  return {
    threadId: ThreadId.make(row.thread_id),
    enabled: row.enabled === 1,
    plannerModel: planner.value,
    executorModel: executor.value,
    approvalMode: row.approval_mode,
    reviewAfterExecution: row.review_after_execution === 1,
    maxCycles: clampCycles(row.max_cycles),
    phase: decodePhase(row.phase),
    cycleCount: Math.max(0, row.cycle_count),
    activeRunId: row.active_run_id === null ? null : RunId.make(row.active_run_id),
    sourceUserMessageId: row.source_user_message_id,
    pendingPlan: row.pending_plan,
    pendingPlanSummary: row.pending_plan_summary,
    pendingApprovalId: row.pending_approval_id,
    activeMessageId: row.active_message_id,
    pendingHandbackReason: row.pending_handback_reason,
    readOnlyRunId: row.read_only_run_id === null ? null : RunId.make(row.read_only_run_id),
    lastPlan: row.last_plan,
    lastPlanSummary: row.last_plan_summary,
    updatedAt: IsoDateTime.make(row.updated_at),
  };
};

const toPublicState = (row: DecodedThreadRow): ThreadPlanOrchestratorState => ({
  threadId: row.threadId,
  enabled: row.enabled,
  plannerModel: row.plannerModel,
  executorModel: row.executorModel,
  approvalMode: row.approvalMode,
  reviewAfterExecution: row.reviewAfterExecution,
  maxCycles: row.maxCycles,
  phase: row.phase,
  cycleCount: NonNegativeInt.make(row.cycleCount),
  activeRunId: row.phase === "idle" ? null : row.activeRunId,
  pendingApprovalId: row.phase === "awaiting_approval" ? row.pendingApprovalId : null,
  pendingPlan: row.pendingPlan,
  pendingPlanSummary: row.pendingPlanSummary,
  lastPlan: row.lastPlan,
  lastPlanSummary: row.lastPlanSummary,
  updatedAt: row.updatedAt,
});

const createdRunIdFromDispatch = (
  storedEvents: ReadonlyArray<{
    readonly event: {
      readonly type: string;
      readonly payload?: unknown;
    };
  }>,
  messageId: string,
): RunId | null => {
  for (const { event } of storedEvents) {
    if (event.type !== "run.created" || event.payload == null || typeof event.payload !== "object")
      continue;
    const payload = event.payload as { readonly id?: unknown; readonly userMessageId?: unknown };
    if (payload.userMessageId === messageId && typeof payload.id === "string") {
      return RunId.make(payload.id);
    }
  }
  return null;
};

const activePhase = (phase: PlanOrchestratorPhase) =>
  phase === "planning" || phase === "executing" || phase === "reviewing";

/** A handoff that has not recorded its run yet is still known by the message it sent. */
const ownsRun = (row: DecodedThreadRow, run: OrchestrationV2Run) =>
  row.enabled &&
  activePhase(row.phase) &&
  (row.activeRunId === run.id ||
    (row.activeRunId === null && row.activeMessageId === run.userMessageId));

/** An approved plan whose handoff was not sent waits for the same approval again. */
const backToApproval = (row: DecodedThreadRow): DecodedThreadRow => ({
  ...row,
  phase: "awaiting_approval",
  cycleCount: Math.max(0, row.cycleCount - 1),
  activeRunId: null,
  activeMessageId: null,
});

/** What no turn owns, saved with the idle phase. */
const IDLE = {
  phase: "idle",
  activeRunId: null,
  activeMessageId: null,
  pendingPlan: null,
  pendingPlanSummary: null,
  pendingApprovalId: null,
  pendingHandbackReason: null,
} as const;

/** The code of a refusal for a kind of chat that never uses the orchestrator. */
const INELIGIBLE = "plan_orchestrator_ineligible";

const isIneligible = (error: unknown) => isTaskError(error) && error.code === INELIGIBLE;

const obsoleteHandoff = () =>
  new TurnContextRefusal({
    code: "plan_orchestrator_handoff_obsolete",
    title: "Plan handoff is out of date",
    message:
      "Orchestrator was changed or a newer message replaced this plan, so this turn did not start. Send a message to continue.",
  });

const RETRY = { firstDelay: "200 millis", times: 10 } as const;

/** Keeps a chat's work through a read that fails now, for a few minutes, then logs and leaves it. */
const settleWithRetries =
  (threadId: ThreadId) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<void, never, R> =>
    effect.pipe(
      Effect.retry({ schedule: Schedule.exponential(RETRY.firstDelay), times: RETRY.times }),
      Effect.asVoid,
      Effect.catchCause((cause) =>
        Effect.logWarning("Plan orchestrator could not settle a chat", { threadId, cause }),
      ),
    );

const sameModel = (left: ModelSelection, right: ModelSelection) =>
  encodeModel(left) === encodeModel(right);

export interface PlanOrchestratorHandoffResult {
  readonly accepted: true;
  readonly approvalMode: PlanOrchestratorApprovalMode;
  readonly cycle: number;
  readonly maxCycles: number;
}

export interface PlanOrchestratorHandbackResult {
  readonly accepted: true;
}

export interface PlanOrchestratorServiceShape {
  readonly getDefaults: Effect.Effect<PlanOrchestratorDefaults, TaskError>;
  readonly updateDefaults: (
    input: PlanOrchestratorDefaultsUpdateInput,
  ) => Effect.Effect<PlanOrchestratorDefaults, TaskError>;
  readonly getThread: (
    threadId: ThreadId,
  ) => Effect.Effect<ThreadPlanOrchestratorState | null, TaskError>;
  readonly setThread: (
    input: ThreadPlanOrchestratorSetInput,
  ) => Effect.Effect<ThreadPlanOrchestratorState, TaskError>;
  readonly approvePlan: (
    input: ThreadPlanApprovalInput,
  ) => Effect.Effect<ThreadPlanOrchestratorState, TaskError>;
  readonly dismissPlan: (
    input: ThreadPlanApprovalInput,
  ) => Effect.Effect<ThreadPlanOrchestratorState, TaskError>;
  readonly resetThread: (
    threadId: ThreadId,
  ) => Effect.Effect<ThreadPlanOrchestratorState | null, TaskError>;
  readonly resolveDispatchModel: DispatchModelResolver;
  /** A new request needs a plan of its own, so it may only join the turn that is planning. */
  readonly mayJoinTurn: TurnJoinGate;
  readonly turnContext: (input: TurnContextInput) => Effect.Effect<TurnContext, Error>;
  readonly toolCallRefusal: (
    threadId: ThreadId,
    toolName: string,
  ) => Effect.Effect<string | null, Error>;
  readonly isToolVisible: (threadId: ThreadId, toolName: string) => Effect.Effect<boolean>;
  readonly recordHandoffPlan: (
    threadId: ThreadId,
    input: { readonly plan: string; readonly summary?: string | null | undefined },
  ) => Effect.Effect<PlanOrchestratorHandoffResult, TaskError>;
  readonly recordHandback: (
    threadId: ThreadId,
    input: {
      readonly reason: string;
      readonly status?: "completed" | "blocked" | "needs_decision" | null | undefined;
    },
  ) => Effect.Effect<PlanOrchestratorHandbackResult, TaskError>;
  readonly onRunEnded: (run: OrchestrationV2Run) => Effect.Effect<void, TaskError>;
  readonly recover: Effect.Effect<void, TaskError>;
  readonly run: Effect.Effect<void, TaskError>;
  readonly changes: Stream.Stream<PlanOrchestratorChange>;
}

export class PlanOrchestratorService extends Context.Service<
  PlanOrchestratorService,
  PlanOrchestratorServiceShape
>()("@t3tools/tasks-server/orchestrator/PlanOrchestratorService") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const threads = yield* ThreadManagementService;
  const registry = yield* ProviderRegistry;
  const bots = yield* BotService;
  const repository = yield* TaskRepository;
  const uuid = (yield* SecureRandom.SecureRandom).uuidV4();
  // A dispatch holds the thread's own lock while it asks for the planner model, which takes this
  // one. So nothing may send a thread command while holding it: reserve the next phase here,
  // send, then take it again to settle.
  const lock = (yield* KeyedLock.make<ThreadId>()).withLock;
  const defaultsLock = yield* Semaphore.make(1);
  /** Handoffs being sent now, which recovery must not mistake for ones a crash cut off. */
  const sending = new Set<string>();
  const settling = yield* KeyedLock.makeRunner<ThreadId>();
  const sequenceRef = yield* Ref.make(0);
  const pubsub = yield* PubSub.unbounded<PlanOrchestratorChange>();

  const publish = (input: {
    readonly defaultsChanged?: boolean;
    readonly threadIds?: ReadonlyArray<ThreadId>;
  }) =>
    Ref.updateAndGet(sequenceRef, (value) => value + 1).pipe(
      Effect.flatMap((sequence) =>
        PubSub.publish(pubsub, {
          kind: "changed",
          sequence,
          defaultsChanged: input.defaultsChanged === true,
          threadIds: [...(input.threadIds ?? [])],
        }),
      ),
      Effect.asVoid,
    );

  const readDefaultsRow = Effect.fn("PlanOrchestrator.readDefaultsRow")(function* () {
    const rows = yield* sql<DefaultsRow>`
      SELECT planner_model_json, executor_model_json, approval_mode,
        review_after_execution, max_cycles, default_enabled, updated_at
      FROM plan_orchestrator_defaults
      WHERE id = 1
    `;
    const defaults = decodeDefaultsRow(rows[0], yield* nowIso);
    if (defaults === null) return yield* fail(settingsError);
    return defaults;
  });

  /** An unreadable row must never pass for a chat without saved settings. */
  const readThreadRow = Effect.fn("PlanOrchestrator.readThreadRow")(function* (threadId: ThreadId) {
    const rows = yield* sql<ThreadRow>`
      SELECT thread_id, enabled, planner_model_json, executor_model_json,
        approval_mode, review_after_execution, max_cycles, phase, cycle_count,
        active_run_id, source_user_message_id, pending_plan, pending_plan_summary,
        pending_approval_id, active_message_id, pending_handback_reason, read_only_run_id,
        last_plan, last_plan_summary, updated_at
      FROM thread_plan_orchestrators
      WHERE thread_id = ${threadId}
    `;
    const stored = rows[0];
    const row = decodeThreadRow(stored);
    if (stored !== undefined && row === null)
      return yield* fail(
        "This chat's saved orchestrator settings can't be read. Set up Orchestrator again for this chat.",
      );
    return row;
  });

  const writeThreadRow = Effect.fn("PlanOrchestrator.writeThreadRow")(function* (
    row: DecodedThreadRow,
  ) {
    yield* sql`
      INSERT INTO thread_plan_orchestrators (
        thread_id, enabled, planner_model_json, executor_model_json,
        approval_mode, review_after_execution, max_cycles, phase, cycle_count,
        active_run_id, source_user_message_id, pending_plan, pending_plan_summary,
        pending_approval_id, active_message_id, pending_handback_reason, read_only_run_id,
        last_plan, last_plan_summary, updated_at
      ) VALUES (
        ${row.threadId},
        ${row.enabled ? 1 : 0},
        ${encodeModel(row.plannerModel)},
        ${encodeModel(row.executorModel)},
        ${row.approvalMode},
        ${row.reviewAfterExecution ? 1 : 0},
        ${row.maxCycles},
        ${row.phase},
        ${row.cycleCount},
        ${row.activeRunId},
        ${row.sourceUserMessageId},
        ${row.pendingPlan},
        ${row.pendingPlanSummary},
        ${row.pendingApprovalId},
        ${row.activeMessageId},
        ${row.pendingHandbackReason},
        ${row.readOnlyRunId},
        ${row.lastPlan},
        ${row.lastPlanSummary},
        ${row.updatedAt}
      )
      ON CONFLICT(thread_id) DO UPDATE SET
        enabled = excluded.enabled,
        planner_model_json = excluded.planner_model_json,
        executor_model_json = excluded.executor_model_json,
        approval_mode = excluded.approval_mode,
        review_after_execution = excluded.review_after_execution,
        max_cycles = excluded.max_cycles,
        phase = excluded.phase,
        cycle_count = excluded.cycle_count,
        active_run_id = excluded.active_run_id,
        source_user_message_id = excluded.source_user_message_id,
        pending_plan = excluded.pending_plan,
        pending_plan_summary = excluded.pending_plan_summary,
        pending_approval_id = excluded.pending_approval_id,
        active_message_id = excluded.active_message_id,
        pending_handback_reason = excluded.pending_handback_reason,
        read_only_run_id = excluded.read_only_run_id,
        last_plan = excluded.last_plan,
        last_plan_summary = excluded.last_plan_summary,
        updated_at = excluded.updated_at
    `;
  });

  const recordNotification = (
    threadId: ThreadId,
    notificationId: string,
    notification: OrchestrationV2Notification,
  ) =>
    threads
      .dispatch({
        type: "thread.notification.record",
        commandId: CommandId.make(notificationId),
        threadId,
        notification,
      })
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not record a plan orchestrator notification", {
            threadId,
            cause,
          }),
        ),
      );

  const notifyStopped = (
    row: DecodedThreadRow,
    notificationId: string,
    input: { readonly summary: string; readonly detail?: string },
  ) =>
    recordNotification(row.threadId, notificationId, {
      source: {
        kind: "plan_orchestrator",
        step: "stopped",
        cycle: PositiveInt.make(Math.max(1, row.cycleCount)),
        plannerModel: row.plannerModel,
        executorModel: row.executorModel,
      },
      outcome: "failed",
      ...input,
    });

  const notifyAwaiting = (row: DecodedThreadRow & { readonly pendingApprovalId: string }) =>
    recordNotification(row.threadId, `plan-orch:await:${row.pendingApprovalId}`, {
      source: {
        kind: "plan_orchestrator",
        step: "awaiting_approval",
        cycle: PositiveInt.make(row.cycleCount + 1),
        plannerModel: row.plannerModel,
        executorModel: row.executorModel,
        approvalId: row.pendingApprovalId,
      },
      outcome: "updated",
      summary: `Plan ready for approval (${row.pendingPlanSummary ?? "Plan"})`,
      ...(row.pendingPlan === null ? {} : { detail: row.pendingPlan }),
    });

  /** The card is recorded once per approval, however often this runs. */
  const notifyWaiting = (row: DecodedThreadRow) =>
    row.phase === "awaiting_approval" && row.pendingApprovalId !== null
      ? notifyAwaiting({ ...row, pendingApprovalId: row.pendingApprovalId })
      : Effect.void;

  /** The one check of which chats can use the orchestrator, by default or by choice. */
  const requireEligibleKind = Effect.fn("PlanOrchestrator.requireEligibleKind")(function* (
    thread: Parameters<typeof isPlanOrchestratorThread>[0] & { readonly id: ThreadId },
  ) {
    if (isGroupThread(thread.id))
      return yield* fail("Orchestrator mode is unavailable in bot group chats.", INELIGIBLE);
    if (thread.lineage.relationshipToParent === "subagent")
      return yield* fail("Orchestrator mode is unavailable in subagent threads.", INELIGIBLE);
    if (
      !isPlanOrchestratorThread(thread) ||
      (yield* bots.forThread(thread.id).pipe(Effect.mapError(asError))) !== null
    )
      return yield* fail(
        "Orchestrator mode is unavailable in bot chats and workflow runs.",
        INELIGIBLE,
      );
    const agentRun = yield* repository
      .findLatestAgentRunByThreadId({ threadId: thread.id })
      .pipe(Effect.mapError(asError));
    if (Option.isSome(agentRun))
      return yield* fail("Orchestrator mode is unavailable in task agent runs.", INELIGIBLE);
  });

  const eligibleThread = Effect.fn("PlanOrchestrator.eligibleThread")(function* (
    threadId: ThreadId,
  ) {
    const shell = yield* threads.getThreadShell(threadId).pipe(Effect.mapError(asError));
    if (shell === null || shell.deletedAt !== null)
      return yield* fail("This chat could not be found.");
    if (shell.archivedAt !== null) return yield* fail("This chat is no longer active.");
    yield* requireEligibleKind(shell);
    return shell;
  });

  const requireProjectProvider = Effect.fn("PlanOrchestrator.requireProjectProvider")(function* (
    projectId: ProjectId,
    model: ModelSelection,
    label: string,
  ) {
    const allowed = yield* threads.isProviderInstanceEnabledForProject({
      projectId,
      instanceId: model.instanceId,
    });
    if (!allowed)
      return yield* fail(
        `The ${label} provider (${model.instanceId}) is disabled for this project.`,
      );
  });

  const validateModelInstance = Effect.fn("PlanOrchestrator.validateModelInstance")(function* (
    model: ModelSelection | null | undefined,
    label: string,
  ) {
    if (model === null || model === undefined) return;
    const providers = yield* registry.getProviders.pipe(Effect.mapError(asError));
    if (!providers.some((provider) => provider.instanceId === model.instanceId)) {
      return yield* fail(
        `The selected ${label} provider (${model.instanceId}) is not available on this computer.`,
      );
    }
  });

  /** Saves a row and tells the clients. Call it under the lock. */
  const save = Effect.fn("PlanOrchestrator.save")(function* (
    row: Omit<DecodedThreadRow, "updatedAt">,
  ) {
    const updated: DecodedThreadRow = { ...row, updatedAt: IsoDateTime.make(yield* nowIso) };
    yield* writeThreadRow(updated);
    yield* publish({ threadIds: [row.threadId] });
    return updated;
  });

  const setIdle = (row: DecodedThreadRow) => save({ ...row, ...IDLE });
  const turnOff = (row: DecodedThreadRow) => save({ ...row, ...IDLE, enabled: false });

  /**
   * Whether a message whose dispatch failed was sent all the same: an error can also mean the
   * answer to a committed send was lost. A ledger that cannot be read answers neither way.
   */
  const deliveryAfterFailure = (threadId: ThreadId, messageId: MessageId) =>
    threads.getMessagesById(threadId, [messageId]).pipe(
      Effect.map((messages) => (messages.has(messageId) ? "confirmed" : "absent")),
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not check whether a plan handoff was sent", {
          threadId,
          messageId,
          cause,
        }).pipe(Effect.as("unknown" as const)),
      ),
    );

  /**
   * Sends a handoff reserved under the lock, with the lock released, then settles its row unless
   * that moved on. One that may have been sent stays reserved under the same ids until its
   * delivery can be read: sending it again could run it twice.
   */
  const sendHandoff = Effect.fn("PlanOrchestrator.sendHandoff")(function* (
    reserved: DecodedThreadRow & { readonly activeMessageId: string },
    dispatch: Effect.Effect<RunId | null, TaskError>,
    rollback: (current: DecodedThreadRow) => Effect.Effect<DecodedThreadRow, SqlError>,
  ): Effect.fn.Return<DecodedThreadRow, TaskError> {
    const { threadId, activeMessageId } = reserved;
    const sent = yield* Effect.exit(dispatch);
    const delivery = Exit.isSuccess(sent)
      ? "confirmed"
      : yield* deliveryAfterFailure(threadId, MessageId.make(activeMessageId));
    if (delivery === "unknown") {
      sending.delete(activeMessageId);
      yield* recoverLater(threadId);
      return reserved;
    }
    const settled = yield* lock(
      threadId,
      Effect.gen(function* () {
        const current = yield* readThreadRow(threadId);
        if (current === null || current.activeMessageId !== activeMessageId)
          return current ?? reserved;
        // Its turn started, so it was sent, whatever the ledger said before.
        if (delivery === "absent" && current.activeRunId === null) return yield* rollback(current);
        return yield* save({
          ...current,
          activeRunId: current.activeRunId ?? (Exit.isSuccess(sent) ? sent.value : null),
          pendingPlan: null,
          pendingPlanSummary: null,
          pendingApprovalId: null,
        });
      }),
    ).pipe(
      Effect.ensuring(Effect.sync(() => sending.delete(activeMessageId))),
      Effect.mapError(asError),
    );
    if (delivery === "absent" && Exit.isFailure(sent)) {
      // The executor changed while this was being sent, so its card no longer approves the plan.
      if (settled.pendingApprovalId !== reserved.pendingApprovalId) yield* notifyWaiting(settled);
      return yield* Effect.failCause(sent.cause);
    }
    return settled;
  }, Effect.uninterruptible);

  /** Reserves the execution phase for `plan`. Call it under the lock. */
  const reserveExecution = Effect.fn("PlanOrchestrator.reserveExecution")(function* (
    row: DecodedThreadRow,
    input: { readonly messageId: string; readonly plan: string; readonly summary: string },
  ) {
    const reserved = yield* save({
      ...row,
      phase: "executing",
      cycleCount: row.cycleCount + 1,
      activeRunId: null,
      activeMessageId: input.messageId,
      pendingPlan: input.plan,
      pendingPlanSummary: input.summary,
      pendingHandbackReason: null,
      lastPlan: input.plan,
      lastPlanSummary: input.summary,
    });
    sending.add(input.messageId);
    return { ...reserved, activeMessageId: input.messageId };
  });

  const dispatchExecution = Effect.fn("PlanOrchestrator.dispatchExecution")(function* (
    row: DecodedThreadRow & { readonly activeMessageId: string },
    plan: string,
  ) {
    const { thread } = yield* threads
      .getThreadRecords(row.threadId, [])
      .pipe(Effect.mapError(asError));
    if (thread.deletedAt !== null || thread.archivedAt !== null)
      return yield* fail("This chat is no longer active.");
    yield* requireProjectProvider(thread.projectId, row.executorModel, "executor");
    const dispatched = yield* threads
      .dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(row.activeMessageId),
        threadId: row.threadId,
        messageId: MessageId.make(row.activeMessageId),
        text: formatExecutionPrompt({ plan, cycle: row.cycleCount, maxCycles: row.maxCycles }),
        attachments: [],
        modelSelection: row.executorModel,
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
        notification: {
          source: {
            kind: "plan_orchestrator",
            step: "handoff_to_executor",
            cycle: PositiveInt.make(row.cycleCount),
            plannerModel: row.plannerModel,
            executorModel: row.executorModel,
          },
          outcome: "updated",
          summary: `Handed off to ${formatModelLabel(row.executorModel)}`,
          detail: plan,
        },
      })
      .pipe(Effect.mapError(asError));
    return createdRunIdFromDispatch(dispatched.storedEvents, row.activeMessageId);
  });

  const dispatchReview = Effect.fn("PlanOrchestrator.dispatchReview")(function* (
    row: DecodedThreadRow & { readonly activeMessageId: string },
    input: {
      readonly projectId: ProjectId;
      readonly handbackReason: string | null;
      readonly executorOutput: string;
    },
  ) {
    yield* requireProjectProvider(input.projectId, row.plannerModel, "planner");
    const cycle = Math.max(1, row.cycleCount);
    const dispatched = yield* threads
      .dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(row.activeMessageId),
        threadId: row.threadId,
        messageId: MessageId.make(row.activeMessageId),
        text: formatReviewPrompt({
          lastPlan: row.lastPlan,
          handbackReason: input.handbackReason,
          executorOutput: input.executorOutput,
          cycle,
          maxCycles: row.maxCycles,
        }),
        attachments: [],
        modelSelection: row.plannerModel,
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
        notification: {
          source: {
            kind: "plan_orchestrator",
            step: "handback_to_planner",
            cycle: PositiveInt.make(cycle),
            plannerModel: row.plannerModel,
            executorModel: row.executorModel,
          },
          outcome: "updated",
          summary: `Handed back to ${formatModelLabel(row.plannerModel)} for review`,
          ...(input.handbackReason === null ? {} : { detail: input.handbackReason }),
        },
      })
      .pipe(Effect.mapError(asError));
    return createdRunIdFromDispatch(dispatched.storedEvents, row.activeMessageId);
  });

  const getDefaults = readDefaultsRow().pipe(Effect.mapError(asError));

  const updateDefaults = Effect.fn("PlanOrchestrator.updateDefaults")(function* (
    input: PlanOrchestratorDefaultsUpdateInput,
  ) {
    const current = yield* readDefaultsRow().pipe(Effect.mapError(asError));
    const plannerModel =
      input.plannerModel === undefined ? current.plannerModel : input.plannerModel;
    const executorModel =
      input.executorModel === undefined ? current.executorModel : input.executorModel;
    const defaultEnabled = input.defaultEnabled ?? current.defaultEnabled;
    // A provider removed since must not keep these defaults switched on.
    const unchanged = (next: ModelSelection | null, saved: ModelSelection | null) =>
      next !== null && saved !== null && sameModel(next, saved);
    if (defaultEnabled || !unchanged(plannerModel, current.plannerModel))
      yield* validateModelInstance(plannerModel, "planner");
    if (defaultEnabled || !unchanged(executorModel, current.executorModel))
      yield* validateModelInstance(executorModel, "executor");
    if (defaultEnabled && (plannerModel === null || executorModel === null)) {
      return yield* fail(
        "Choose both a planner model and an executor model before enabling by default.",
      );
    }
    const next: PlanOrchestratorDefaults = {
      plannerModel,
      executorModel,
      approvalMode: input.approvalMode ?? current.approvalMode,
      reviewAfterExecution: input.reviewAfterExecution ?? current.reviewAfterExecution,
      maxCycles: input.maxCycles === undefined ? current.maxCycles : clampCycles(input.maxCycles),
      defaultEnabled,
      updatedAt: IsoDateTime.make(yield* nowIso),
    };
    yield* sql`
      INSERT INTO plan_orchestrator_defaults (
        id, planner_model_json, executor_model_json, approval_mode,
        review_after_execution, max_cycles, default_enabled, updated_at
      ) VALUES (
        1,
        ${next.plannerModel === null ? null : encodeModel(next.plannerModel)},
        ${next.executorModel === null ? null : encodeModel(next.executorModel)},
        ${next.approvalMode},
        ${next.reviewAfterExecution ? 1 : 0},
        ${next.maxCycles},
        ${next.defaultEnabled ? 1 : 0},
        ${next.updatedAt}
      )
      ON CONFLICT(id) DO UPDATE SET
        planner_model_json = excluded.planner_model_json,
        executor_model_json = excluded.executor_model_json,
        approval_mode = excluded.approval_mode,
        review_after_execution = excluded.review_after_execution,
        max_cycles = excluded.max_cycles,
        default_enabled = excluded.default_enabled,
        updated_at = excluded.updated_at
    `.pipe(Effect.mapError(asError));
    yield* publish({ defaultsChanged: true });
    return next;
  }, defaultsLock.withPermits(1));

  const getThread = (threadId: ThreadId) =>
    readThreadRow(threadId).pipe(
      Effect.map((row) => (row === null ? null : toPublicState(row))),
      Effect.mapError(asError),
    );

  const setThread = Effect.fn("PlanOrchestrator.setThread")(function* (
    input: ThreadPlanOrchestratorSetInput,
  ) {
    const { state, renewed } = yield* lock(
      input.threadId,
      Effect.gen(function* () {
        const existing = yield* readThreadRow(input.threadId);
        const enabled = input.enabled ?? existing?.enabled ?? false;
        // Turning it off must always work, whatever became of the chat or its providers.
        const shell = enabled ? yield* eligibleThread(input.threadId) : null;
        const base = existing ?? (yield* readDefaultsRow());
        const plannerModel = input.plannerModel ?? base.plannerModel;
        const executorModel = input.executorModel ?? base.executorModel;
        if (plannerModel === null || executorModel === null) {
          return yield* fail(
            "Choose both a Planner model and an Executor model before enabling Orchestrator.",
          );
        }
        if (shell !== null) {
          yield* validateModelInstance(plannerModel, "planner");
          yield* validateModelInstance(executorModel, "executor");
          yield* requireProjectProvider(shell.projectId, plannerModel, "planner");
          yield* requireProjectProvider(shell.projectId, executorModel, "executor");
        }
        const kept = enabled ? existing : null;
        // An approval names who runs the plan, so another executor needs a new one. That includes
        // one being handed off now: should its send fail, the plan waits for approval again.
        const renewed =
          kept !== null &&
          kept.pendingApprovalId !== null &&
          !sameModel(kept.executorModel, executorModel);
        const state = yield* save({
          threadId: input.threadId,
          enabled,
          plannerModel,
          executorModel,
          approvalMode: input.approvalMode ?? base.approvalMode,
          reviewAfterExecution: input.reviewAfterExecution ?? base.reviewAfterExecution,
          maxCycles: input.maxCycles !== undefined ? clampCycles(input.maxCycles) : base.maxCycles,
          phase: kept?.phase ?? "idle",
          cycleCount: kept?.cycleCount ?? 0,
          activeRunId: kept?.activeRunId ?? null,
          sourceUserMessageId: kept?.sourceUserMessageId ?? null,
          pendingPlan: kept?.pendingPlan ?? null,
          pendingPlanSummary: kept?.pendingPlanSummary ?? null,
          pendingApprovalId: renewed ? yield* uuid : (kept?.pendingApprovalId ?? null),
          activeMessageId: kept?.activeMessageId ?? null,
          pendingHandbackReason: kept?.pendingHandbackReason ?? null,
          readOnlyRunId: existing?.readOnlyRunId ?? null,
          lastPlan: existing?.lastPlan ?? null,
          lastPlanSummary: existing?.lastPlanSummary ?? null,
        });
        return { state, renewed };
      }).pipe(Effect.mapError(asError)),
    );
    if (renewed) yield* notifyWaiting(state);
    return toPublicState(state);
  });

  /** The row whose plan `approvalId` stands for. Call it under the lock. */
  const pendingApproval = Effect.fn("PlanOrchestrator.pendingApproval")(function* (
    input: ThreadPlanApprovalInput,
  ) {
    const row = yield* readThreadRow(input.threadId);
    if (
      row === null ||
      !row.enabled ||
      row.phase !== "awaiting_approval" ||
      row.pendingPlan === null ||
      row.pendingApprovalId !== input.approvalId
    ) {
      return yield* fail(
        "This plan was replaced or already handled. Review the latest plan and try again.",
        PLAN_APPROVAL_STALE,
      );
    }
    return { row, plan: row.pendingPlan };
  });

  const approvePlan = Effect.fn("PlanOrchestrator.approvePlan")(
    function* (input: ThreadPlanApprovalInput) {
      const { reserved, plan } = yield* lock(
        input.threadId,
        Effect.gen(function* () {
          const { row, plan } = yield* pendingApproval(input);
          // The chat may have become a bot's since the plan was written.
          yield* eligibleThread(input.threadId).pipe(
            Effect.tapError((error) => (isIneligible(error) ? turnOff(row) : Effect.void)),
          );
          if (row.cycleCount >= row.maxCycles) {
            yield* setIdle(row);
            return yield* fail("This chat reached its maximum number of orchestrator cycles.");
          }
          // A rejected command id stays rejected, so each attempt needs its own.
          const messageId = `${PLAN_ORCH_APPROVE_PREFIX}${input.approvalId}:${yield* uuid}`;
          const summary = extractPlanSummary(plan, row.pendingPlanSummary);
          return { reserved: yield* reserveExecution(row, { messageId, plan, summary }), plan };
        }).pipe(Effect.mapError(asError)),
      );
      return toPublicState(
        yield* sendHandoff(reserved, dispatchExecution(reserved, plan), (current) =>
          save(backToApproval(current)),
        ),
      );
    },
    // A closed connection between reserving and sending would leave the chat executing nothing.
    Effect.uninterruptible,
  );

  const dismissPlan = Effect.fn("PlanOrchestrator.dismissPlan")(function* (
    input: ThreadPlanApprovalInput,
  ) {
    const row = yield* lock(
      input.threadId,
      pendingApproval(input).pipe(
        Effect.flatMap(({ row }) => setIdle(row)),
        Effect.mapError(asError),
      ),
    );
    yield* recordNotification(input.threadId, `plan-orch:dismiss:${input.approvalId}`, {
      source: {
        kind: "plan_orchestrator",
        step: "stopped",
        cycle: PositiveInt.make(Math.max(1, row.cycleCount)),
        plannerModel: row.plannerModel,
        executorModel: row.executorModel,
      },
      outcome: "updated",
      summary: "Plan dismissed",
    });
    return toPublicState(row);
  });

  const resetThread = (threadId: ThreadId) =>
    lock(
      threadId,
      Effect.gen(function* () {
        const row = yield* readThreadRow(threadId);
        if (row === null) return null;
        return toPublicState(yield* setIdle(row));
      }).pipe(Effect.mapError(asError)),
    );

  /** Turns the orchestrator on for a chat's first message, when new chats start with it. */
  const enableByDefault = Effect.fn("PlanOrchestrator.enableByDefault")(function* (
    input: DispatchModelInput,
  ) {
    const defaults = yield* readDefaultsRow();
    if (!defaults.defaultEnabled) return null;
    if (yield* input.hasEarlierMessages) return null;
    // A fork continues a conversation, whoever writes its first new message.
    if (input.thread.forkedFrom != null) return null;
    if (!(yield* isEligible(input.thread))) return null;
    const { plannerModel, executorModel } = defaults;
    if (plannerModel === null || executorModel === null)
      return yield* fail("New chats start with Orchestrator, but its default models are not set.");
    yield* requireProjectProvider(input.thread.projectId, plannerModel, "planner");
    yield* requireProjectProvider(input.thread.projectId, executorModel, "executor");
    return yield* lock(
      input.threadId,
      Effect.gen(function* () {
        const existing = yield* readThreadRow(input.threadId);
        if (existing !== null) return existing;
        return yield* save({
          ...IDLE,
          threadId: input.threadId,
          enabled: true,
          plannerModel,
          executorModel,
          approvalMode: defaults.approvalMode,
          reviewAfterExecution: defaults.reviewAfterExecution,
          maxCycles: defaults.maxCycles,
          cycleCount: 0,
          sourceUserMessageId: null,
          readOnlyRunId: null,
          lastPlan: null,
          lastPlanSummary: null,
        });
      }),
    );
  });

  const isEligible = (thread: DispatchModelInput["thread"]) =>
    requireEligibleKind(thread).pipe(
      Effect.as(true),
      Effect.catchIf(isIneligible, () => Effect.succeed(false)),
    );

  // Without an answer the message would run as an ordinary turn, with no plan or approval.
  const dispatchRefusal = (cause: unknown) =>
    new DispatchModelRefusal({
      message: `${asError(cause).message} Your message was not sent. Try again, choose other Orchestrator models, or turn it off for this chat.`,
    });

  const resolveDispatchModel = Effect.fn("PlanOrchestrator.resolveDispatchModel")(function* (
    input: DispatchModelInput,
  ) {
    if (
      input.createdBy !== "user" ||
      input.isMaintenanceCommand ||
      isPlanOrchestratorMessage(input.messageId)
    ) {
      return undefined;
    }
    const stored = yield* readThreadRow(input.threadId);
    if (stored?.enabled && !(yield* isEligible(input.thread))) {
      yield* lock(
        input.threadId,
        Effect.flatMap(readThreadRow(input.threadId), (row) =>
          row === null ? Effect.void : turnOff(row),
        ),
      );
      return undefined;
    }
    const row = stored ?? (yield* enableByDefault(input));
    return row?.enabled ? row.plannerModel : undefined;
  }, Effect.mapError(dispatchRefusal));

  const mayJoinTurn: TurnJoinGate = Effect.fn("PlanOrchestrator.mayJoinTurn")(function* (run) {
    const row = yield* readThreadRow(run.threadId);
    if (row === null || !row.enabled) return true;
    // A plan already handed off would run without what the new message asks.
    return (
      (row.phase === "planning" || row.phase === "reviewing") &&
      row.activeRunId === run.id &&
      row.pendingPlan === null
    );
  }, Effect.mapError(dispatchRefusal));

  const turnContext = (input: TurnContextInput): Effect.Effect<TurnContext, Error> =>
    lock(
      input.threadId,
      Effect.gen(function* () {
        if (input.threadId.startsWith("bot-ext:") || input.messageId.startsWith("bot-inbound:"))
          return { text: "" };
        const row = yield* readThreadRow(input.threadId);
        const isHandoff = isPlanOrchestratorMessage(input.messageId);
        if (row === null) return isHandoff ? yield* obsoleteHandoff() : { text: "" };
        const runId = input.run?.id ?? row.activeRunId;
        // A turn that a restart or usage limit cut goes on in a run with a message of its own. It
        // keeps the phase, and so the limits, of the turn it continues.
        const continuedId = input.run === undefined ? undefined : continuedRunId(input.run);
        const continues =
          input.createdBy !== "user" && row.activeRunId !== null && continuedId === row.activeRunId;
        const messageId =
          continues && row.activeMessageId !== null
            ? MessageId.make(row.activeMessageId)
            : input.messageId;
        // A cut turn leaves the chat idle but keeps its ids; a reset clears them.
        const owns = (phase: PlanOrchestratorPhase) =>
          row.enabled &&
          row.activeMessageId === messageId &&
          (row.phase === phase || row.phase === "idle") &&
          (continues || row.activeRunId === null || row.activeRunId === runId);

        if (isPlanOrchestratorExecMessage(messageId) && owns("executing")) {
          if (row.phase !== "executing" || row.activeRunId !== runId || row.readOnlyRunId !== null)
            yield* save({
              ...row,
              phase: "executing",
              activeRunId: runId,
              activeMessageId: messageId,
              pendingPlan: null,
              pendingPlanSummary: null,
              pendingApprovalId: null,
              readOnlyRunId: null,
            });
          const text = executorTurnContextText({
            plannerLabel: formatModelLabel(row.plannerModel),
            cycle: Math.max(1, row.cycleCount),
            maxCycles: row.maxCycles,
            reviewAfterExecution: row.reviewAfterExecution,
          });
          return {
            interactionMode: "default",
            text,
            recovery: (note = "", budget) => recoveryNote(note, budget) + text,
            marker: `plan-orch:exec:${Math.max(1, row.cycleCount)}:${row.maxCycles}:${row.reviewAfterExecution ? 1 : 0}`,
          };
        }

        const isReview = isPlanOrchestratorReviewMessage(messageId);
        const phase = isReview ? "reviewing" : "planning";
        // A provider retry still carries the original user's message, even after a reset.
        if (!isPlanOrchestratorExecMessage(messageId) && owns(phase)) {
          if (row.phase !== phase || row.activeRunId !== runId || row.readOnlyRunId !== runId)
            yield* save({
              ...row,
              phase,
              activeRunId: runId,
              activeMessageId: messageId,
              readOnlyRunId: runId,
            });
        } else if (
          row.readOnlyRunId !== null &&
          (row.readOnlyRunId === runId || row.readOnlyRunId === continuedId)
        ) {
          // It started read-only, so it stays so after Orchestrator was reset or turned off.
          if (row.readOnlyRunId !== runId) yield* save({ ...row, readOnlyRunId: runId });
          const text = detachedPlannerTurnContextText();
          return {
            readOnly: true,
            interactionMode: "plan",
            text,
            recovery: (note = "", budget) => recoveryNote(note, budget) + text,
            marker: "plan-orch:detached",
          };
        } else if (row.enabled && !isHandoff && input.createdBy === "user") {
          yield* save({
            ...row,
            ...IDLE,
            phase: "planning",
            cycleCount: 0,
            activeRunId: input.run?.id ?? null,
            activeMessageId: input.messageId,
            sourceUserMessageId: input.messageId,
            readOnlyRunId: input.run?.id ?? null,
          });
        } else {
          if (isHandoff) return yield* obsoleteHandoff();
          if (input.run !== undefined && row.readOnlyRunId !== null)
            yield* save({ ...row, readOnlyRunId: null });
          return { text: "" };
        }
        const cycleCount = isReview ? row.cycleCount : 0;
        const text = plannerTurnContextText({
          executorLabel: formatModelLabel(row.executorModel),
          approvalMode: row.approvalMode,
          cycleCount,
          maxCycles: row.maxCycles,
          isReview,
        });
        return {
          // The plan mode alone leaves a full-access chat's provider able to write.
          readOnly: true,
          interactionMode: "plan",
          text,
          recovery: (note = "", budget) => recoveryNote(note, budget) + text,
          marker: `plan-orch:${isReview ? "review" : "plan"}:${cycleCount}:${row.maxCycles}:${row.approvalMode}`,
        };
      }),
    );

  const toolCallRefusal = Effect.fn("PlanOrchestrator.toolCallRefusal")(function* (
    threadId: ThreadId,
    toolName: string,
  ) {
    if (toolName === "orchestrator_handoff_plan") return null;
    const row = yield* readThreadRow(threadId);
    if (row === null || row.readOnlyRunId === null) return null;
    return row.enabled && (row.phase === "planning" || row.phase === "reviewing")
      ? "Planning turn is read-only. Investigate read-only, then call orchestrator_handoff_plan to hand the plan to the execution model."
      : "This turn started as a read-only planning turn, so it can't make changes. End your turn; the user's next message can.";
  });

  const isToolVisible = (threadId: ThreadId, toolName: string) =>
    readThreadRow(threadId).pipe(
      Effect.map((row) => {
        if (row === null || !row.enabled) return false;
        if (toolName === "orchestrator_handoff_plan") {
          return row.phase === "planning" || row.phase === "reviewing";
        }
        if (toolName === "orchestrator_handback") {
          return row.phase === "executing";
        }
        return false;
      }),
      Effect.orElseSucceed(() => false),
    );

  const recordHandoffPlan = (
    threadId: ThreadId,
    input: { readonly plan: string; readonly summary?: string | null | undefined },
  ) =>
    lock(
      threadId,
      Effect.gen(function* () {
        const row = yield* readThreadRow(threadId).pipe(Effect.mapError(asError));
        if (!row || !row.enabled || (row.phase !== "planning" && row.phase !== "reviewing")) {
          return yield* fail(
            "orchestrator_handoff_plan is only available during a planning or review turn.",
          );
        }
        if (row.cycleCount >= row.maxCycles) {
          return yield* fail(
            `Maximum orchestrator cycles (${row.maxCycles}) reached. Wrap up and report what remains to the user without handing off another plan.`,
          );
        }
        const plan = input.plan.trim();
        if (plan.length === 0) {
          return yield* fail("The handed-off plan cannot be empty.");
        }
        const summary = extractPlanSummary(plan, input.summary);
        yield* writeThreadRow({
          ...row,
          pendingPlan: plan,
          pendingPlanSummary: summary,
          lastPlan: plan,
          lastPlanSummary: summary,
          updatedAt: IsoDateTime.make(yield* nowIso),
        }).pipe(Effect.mapError(asError));
        yield* publish({ threadIds: [threadId] });
        return {
          accepted: true as const,
          approvalMode: row.approvalMode,
          cycle: row.cycleCount + 1,
          maxCycles: row.maxCycles,
        };
      }),
    );

  const recordHandback = (
    threadId: ThreadId,
    input: {
      readonly reason: string;
      readonly status?: "completed" | "blocked" | "needs_decision" | null | undefined;
    },
  ) =>
    lock(
      threadId,
      Effect.gen(function* () {
        const row = yield* readThreadRow(threadId).pipe(Effect.mapError(asError));
        if (!row || !row.enabled || row.phase !== "executing") {
          return yield* fail("orchestrator_handback is only available during an execution turn.");
        }
        const status = input.status ?? "completed";
        const note = `[${status}] ${input.reason.trim()}`;
        yield* writeThreadRow({
          ...row,
          pendingHandbackReason: note,
          updatedAt: IsoDateTime.make(yield* nowIso),
        }).pipe(Effect.mapError(asError));
        yield* publish({ threadIds: [threadId] });
        return { accepted: true as const };
      }),
    );

  /** Decides what follows a completed run. Call it under the lock, and run the result after it. */
  const afterCompletedRun = Effect.fn("PlanOrchestrator.afterCompletedRun")(function* (
    row: DecodedThreadRow,
    run: OrchestrationV2Run,
    records: {
      readonly projectId: ProjectId;
      readonly superseded: boolean;
      readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
    },
  ): Effect.fn.Return<Effect.Effect<unknown, TaskError>, SqlError | TaskError> {
    if (records.superseded) {
      yield* setIdle(row);
      return Effect.void;
    }
    if (row.phase !== "executing") {
      let plan = row.pendingPlan;
      let summary = row.pendingPlanSummary;
      if (plan === null || plan.trim().length === 0) {
        const proposed = records.turnItems.findLast(
          (item) => item.type === "proposed_plan" && item.markdown.trim().length > 0,
        );
        if (proposed?.type === "proposed_plan") {
          plan = proposed.markdown.trim();
          summary = null;
        }
      }
      if (plan === null || plan.trim().length === 0) {
        yield* setIdle(row);
        return Effect.void;
      }
      const planSummary = extractPlanSummary(plan, summary);
      if (row.cycleCount >= row.maxCycles) {
        yield* setIdle(row);
        return recordNotification(run.threadId, `plan-orch:max:${run.id}`, {
          source: {
            kind: "plan_orchestrator",
            step: "stopped",
            cycle: PositiveInt.make(Math.max(1, row.cycleCount)),
            plannerModel: row.plannerModel,
            executorModel: row.executorModel,
          },
          outcome: "updated",
          summary: "Reached maximum orchestrator cycles",
        });
      }
      if (row.approvalMode === "confirm") {
        const pendingApprovalId = yield* uuid;
        const awaiting = yield* save({
          ...row,
          phase: "awaiting_approval",
          activeRunId: null,
          activeMessageId: null,
          pendingPlan: plan,
          pendingPlanSummary: planSummary,
          pendingApprovalId,
          lastPlan: plan,
          lastPlanSummary: planSummary,
        });
        return notifyAwaiting({ ...awaiting, pendingApprovalId });
      }
      const reserved = yield* reserveExecution(row, {
        messageId: `${PLAN_ORCH_EXEC_PREFIX}${run.id}:c${row.cycleCount + 1}`,
        plan,
        summary: planSummary,
      });
      return sendHandoff(reserved, dispatchExecution(reserved, plan), setIdle).pipe(
        Effect.catch((error) =>
          notifyStopped(reserved, `plan-orch:exec-err:${run.id}`, {
            summary: "Could not start execution turn",
            detail: error.message,
          }),
        ),
      );
    }

    const handbackReason = row.pendingHandbackReason;
    if (!row.reviewAfterExecution && handbackReason === null) {
      yield* setIdle(row);
      return recordNotification(run.threadId, `plan-orch:done:${run.id}`, {
        source: {
          kind: "plan_orchestrator",
          step: "completed",
          cycle: PositiveInt.make(Math.max(1, row.cycleCount)),
          plannerModel: row.plannerModel,
          executorModel: row.executorModel,
        },
        outcome: "completed",
        summary: "Execution finished",
      });
    }
    const executorOutput = records.turnItems.findLast(
      (item) => item.type === "assistant_message" && item.text.trim().length > 0,
    );
    const activeMessageId = `${PLAN_ORCH_REVIEW_PREFIX}${run.id}:c${Math.max(1, row.cycleCount)}`;
    const reserved = {
      ...(yield* save({
        ...row,
        phase: "reviewing",
        activeRunId: null,
        activeMessageId,
        pendingPlan: null,
        pendingPlanSummary: null,
        pendingApprovalId: null,
        pendingHandbackReason: null,
      })),
      activeMessageId,
    };
    sending.add(activeMessageId);
    return sendHandoff(
      reserved,
      dispatchReview(reserved, {
        projectId: records.projectId,
        handbackReason,
        executorOutput:
          executorOutput?.type === "assistant_message" ? executorOutput.text.trim() : "",
      }),
      setIdle,
    ).pipe(
      Effect.catch((error) =>
        notifyStopped(reserved, `plan-orch:review-err:${run.id}`, {
          summary: "Could not hand back to planner",
          detail: error.message,
        }),
      ),
    );
  });

  const onRunEnded = Effect.fn("PlanOrchestrator.onRunEnded")(
    function* (run: OrchestrationV2Run) {
      const { threadId } = run;
      const before = yield* readThreadRow(threadId);
      if (before === null || !ownsRun(before, run)) return;
      const records =
        run.status === "completed"
          ? yield* threads.getThreadRecords(threadId, ["runs", "turnItems"], {
              turnItemRunIds: [run.id],
            })
          : null;
      const next = yield* lock(
        threadId,
        Effect.gen(function* () {
          const row = yield* readThreadRow(threadId);
          if (row === null || !ownsRun(row, run)) return Effect.void;
          if (records === null) {
            // The ids stay, so a run that continues this one gets its phase back.
            yield* save({
              ...row,
              phase: "idle",
              activeRunId: run.id,
              pendingPlan: null,
              pendingPlanSummary: null,
              pendingApprovalId: null,
              pendingHandbackReason: null,
            });
            return Effect.void;
          }
          const { thread, runs, turnItems } = records;
          return yield* afterCompletedRun(row, run, {
            projectId: thread.projectId,
            turnItems,
            superseded:
              thread.deletedAt !== null ||
              thread.archivedAt !== null ||
              runs.some(
                (candidate) =>
                  candidate.status === "queued" &&
                  !isPlanOrchestratorMessage(candidate.userMessageId),
              ),
          });
        }),
      );
      yield* next;
    },
    Effect.mapError(asError),
    // Between reserving a phase and sending its message, only a crash may stop this.
    Effect.uninterruptible,
  );

  const deleteThreadRow = Effect.fn("PlanOrchestrator.deleteThreadRow")(function* (
    threadId: ThreadId,
  ) {
    yield* sql`DELETE FROM thread_plan_orchestrators WHERE thread_id = ${threadId}`;
    yield* publish({ threadIds: [threadId] });
  });

  /** Fails, leaving the row as it was, when the thread cannot be read now. */
  const recoverThread = Effect.fn("PlanOrchestrator.recoverThread")(function* (threadId: ThreadId) {
    const row = yield* readThreadRow(threadId);
    if (row === null || !row.enabled || !activePhase(row.phase)) return;
    if (row.activeMessageId !== null && sending.has(row.activeMessageId)) return;
    const shell = yield* threads.getThreadShell(threadId);
    if (shell === null || shell.deletedAt !== null) return yield* deleteThreadRow(threadId);
    const { runs } = yield* threads.getThreadRecords(
      threadId,
      ["runs"],
      row.activeRunId === null ? undefined : { runIds: [row.activeRunId] },
    );
    const run = runs.findLast((candidate) => ownsRun(row, candidate));
    if (run !== undefined) {
      if (!isActiveRun(run) && run.status !== "queued") return yield* onRunEnded(run);
      return yield* lock(
        threadId,
        Effect.gen(function* () {
          const current = yield* readThreadRow(threadId);
          if (current?.activeRunId !== null || !ownsRun(current, run)) return;
          // Only a handoff waits without a run, and this one was sent.
          yield* save({
            ...current,
            activeRunId: run.id,
            pendingPlan: null,
            pendingPlanSummary: null,
            pendingApprovalId: null,
          });
        }),
      );
    }
    const stopped = yield* lock(
      threadId,
      Effect.gen(function* () {
        const current = yield* readThreadRow(threadId);
        if (
          current === null ||
          current.phase !== row.phase ||
          current.activeRunId !== row.activeRunId ||
          current.activeMessageId !== row.activeMessageId
        )
          return null;
        // The server stopped between reserving this handoff and sending it.
        if (current.phase === "executing" && current.pendingApprovalId !== null) {
          return yield* save(backToApproval(current));
        }
        yield* setIdle(current);
        return current;
      }),
    );
    if (stopped === null) return;
    yield* notifyWaiting(stopped);
    if (
      stopped.activeMessageId !== null &&
      isPlanOrchestratorMessage(MessageId.make(stopped.activeMessageId))
    )
      yield* notifyStopped(stopped, `plan-orch:lost:${stopped.activeMessageId}`, {
        summary:
          stopped.phase === "reviewing"
            ? "Could not hand back to planner"
            : "Could not start execution turn",
        detail: "The handoff was not sent. Send a message to continue.",
      });
  }, Effect.mapError(asError));

  const recoverLater = (threadId: ThreadId): Effect.Effect<void> =>
    settling.run(
      threadId,
      Effect.sleep(RETRY.firstDelay).pipe(
        Effect.andThen(recoverThread(threadId)),
        settleWithRetries(threadId),
      ),
    );

  const recover = Effect.gen(function* () {
    const rows = yield* sql<{ readonly threadId: ThreadId }>`
      SELECT thread_id AS "threadId" FROM thread_plan_orchestrators
      WHERE enabled = 1 AND phase IN ('planning', 'executing', 'reviewing')
    `.pipe(Effect.mapError(asError));
    for (const { threadId } of rows) {
      yield* recoverThread(threadId).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Plan orchestrator will retry recovering a chat", {
            threadId,
            cause,
          }).pipe(Effect.andThen(recoverLater(threadId))),
        ),
      );
    }
  });

  // The sequence comes first: a run that ends while recovery reads is then replayed after it.
  const run = Effect.gen(function* () {
    const sequence = yield* threads.latestEventSequence;
    yield* recover;
    yield* Stream.runForEach(threads.streamDomainEventsFrom(sequence), (event) => {
      if (
        event.type === "run.updated" &&
        !isActiveRun(event.payload) &&
        event.payload.status !== "queued"
      ) {
        return settling.run(
          event.threadId,
          onRunEnded(event.payload).pipe(settleWithRetries(event.threadId)),
        );
      }
      if (event.type === "thread.deleted") {
        return settling.run(
          event.threadId,
          deleteThreadRow(event.threadId).pipe(settleWithRetries(event.threadId)),
        );
      }
      return Effect.void;
    });
  }).pipe(Effect.mapError(asError));

  const changes: Stream.Stream<PlanOrchestratorChange> = Stream.unwrap(
    Effect.gen(function* () {
      const subscription = yield* PubSub.subscribe(pubsub);
      const sequence = yield* Ref.get(sequenceRef);
      const sync: PlanOrchestratorChange = {
        kind: "sync",
        sequence,
        defaultsChanged: true,
        threadIds: [],
      };
      return Stream.concat(Stream.make(sync), Stream.fromSubscription(subscription));
    }),
  );

  return PlanOrchestratorService.of({
    getDefaults,
    updateDefaults,
    getThread,
    setThread,
    approvePlan,
    dismissPlan,
    resetThread,
    resolveDispatchModel,
    mayJoinTurn,
    turnContext,
    toolCallRefusal,
    isToolVisible,
    recordHandoffPlan,
    recordHandback,
    onRunEnded,
    recover,
    run,
    changes,
  });
});

export const layer = Layer.effect(PlanOrchestratorService, make);
