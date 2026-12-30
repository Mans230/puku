import { IsoDateTime, ModelSelection, NonNegativeInt, RunId, ThreadId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";

import { TaskError } from "./tasks.ts";

export const PLAN_ORCHESTRATOR_RPC_CONTRACT_VERSION = 1 as const;
export const PLAN_ORCHESTRATOR_RPC_NAMESPACE = "upcomputer.plan-orchestrator.v1" as const;

export const PLAN_ORCHESTRATOR_MIN_CYCLES = 1;
export const PLAN_ORCHESTRATOR_MAX_CYCLES = 10;
export const PLAN_ORCHESTRATOR_DEFAULT_CYCLES = 4;

/** The code of a refusal to approve or dismiss a plan that is no longer the one waiting. */
export const PLAN_APPROVAL_STALE = "plan_approval_stale";

/**
 * Whether a thread is a kind of chat the orchestrator can run in, by what every client knows of
 * it. A bot can also own an ordinary chat, which its caller checks by the bot list.
 */
export const isPlanOrchestratorThread = (thread: {
  readonly id: string;
  readonly lineage: { readonly relationshipToParent: string | null };
  readonly workflowRun?: unknown;
}): boolean =>
  !/^bot-(chat|group|member|ext):/.test(thread.id) &&
  thread.lineage.relationshipToParent !== "subagent" &&
  thread.workflowRun == null;

export const PlanOrchestratorApprovalMode = Schema.Literals(["auto", "confirm"]);
export type PlanOrchestratorApprovalMode = typeof PlanOrchestratorApprovalMode.Type;

export const PlanOrchestratorPhase = Schema.Literals([
  "idle",
  "planning",
  "awaiting_approval",
  "executing",
  "reviewing",
]);
export type PlanOrchestratorPhase = typeof PlanOrchestratorPhase.Type;

export const PlanOrchestratorMaxCycles = Schema.Int.check(
  Schema.isBetween({
    minimum: PLAN_ORCHESTRATOR_MIN_CYCLES,
    maximum: PLAN_ORCHESTRATOR_MAX_CYCLES,
  }),
);

export const PlanOrchestratorDefaults = Schema.Struct({
  plannerModel: Schema.NullOr(ModelSelection),
  executorModel: Schema.NullOr(ModelSelection),
  approvalMode: PlanOrchestratorApprovalMode,
  reviewAfterExecution: Schema.Boolean,
  maxCycles: PlanOrchestratorMaxCycles,
  defaultEnabled: Schema.Boolean,
  updatedAt: IsoDateTime,
});
export type PlanOrchestratorDefaults = typeof PlanOrchestratorDefaults.Type;

export const PlanOrchestratorDefaultsUpdateInput = Schema.Struct({
  plannerModel: Schema.optional(Schema.NullOr(ModelSelection)),
  executorModel: Schema.optional(Schema.NullOr(ModelSelection)),
  approvalMode: Schema.optional(PlanOrchestratorApprovalMode),
  reviewAfterExecution: Schema.optional(Schema.Boolean),
  maxCycles: Schema.optional(PlanOrchestratorMaxCycles),
  defaultEnabled: Schema.optional(Schema.Boolean),
});
export type PlanOrchestratorDefaultsUpdateInput = typeof PlanOrchestratorDefaultsUpdateInput.Type;

export const ThreadPlanOrchestratorState = Schema.Struct({
  threadId: ThreadId,
  enabled: Schema.Boolean,
  plannerModel: ModelSelection,
  executorModel: ModelSelection,
  approvalMode: PlanOrchestratorApprovalMode,
  reviewAfterExecution: Schema.Boolean,
  maxCycles: PlanOrchestratorMaxCycles,
  phase: PlanOrchestratorPhase,
  cycleCount: NonNegativeInt,
  activeRunId: Schema.NullOr(RunId),
  /** Names the plan waiting for approval; a new plan or executor gets a new one. */
  pendingApprovalId: Schema.NullOr(Schema.String),
  pendingPlan: Schema.NullOr(Schema.String),
  pendingPlanSummary: Schema.NullOr(Schema.String),
  lastPlan: Schema.NullOr(Schema.String),
  lastPlanSummary: Schema.NullOr(Schema.String),
  updatedAt: IsoDateTime,
});
export type ThreadPlanOrchestratorState = typeof ThreadPlanOrchestratorState.Type;

/** Changes only the fields it names; the others keep what is saved, or else the defaults. */
export const ThreadPlanOrchestratorSetInput = Schema.Struct({
  threadId: ThreadId,
  enabled: Schema.optional(Schema.Boolean),
  plannerModel: Schema.optional(ModelSelection),
  executorModel: Schema.optional(ModelSelection),
  approvalMode: Schema.optional(PlanOrchestratorApprovalMode),
  reviewAfterExecution: Schema.optional(Schema.Boolean),
  maxCycles: Schema.optional(PlanOrchestratorMaxCycles),
});
export type ThreadPlanOrchestratorSetInput = typeof ThreadPlanOrchestratorSetInput.Type;

export const ThreadPlanOrchestratorActionInput = Schema.Struct({
  threadId: ThreadId,
});
export type ThreadPlanOrchestratorActionInput = typeof ThreadPlanOrchestratorActionInput.Type;

export const ThreadPlanApprovalInput = Schema.Struct({
  threadId: ThreadId,
  approvalId: Schema.String,
});
export type ThreadPlanApprovalInput = typeof ThreadPlanApprovalInput.Type;

export const PlanOrchestratorChange = Schema.Struct({
  kind: Schema.Literals(["sync", "changed"]),
  sequence: Schema.Number,
  defaultsChanged: Schema.Boolean,
  threadIds: Schema.Array(ThreadId),
});
export type PlanOrchestratorChange = typeof PlanOrchestratorChange.Type;

export const PLAN_ORCHESTRATOR_RPC_METHODS = {
  getDefaults: `${PLAN_ORCHESTRATOR_RPC_NAMESPACE}.getDefaults`,
  updateDefaults: `${PLAN_ORCHESTRATOR_RPC_NAMESPACE}.updateDefaults`,
  getThread: `${PLAN_ORCHESTRATOR_RPC_NAMESPACE}.getThread`,
  setThread: `${PLAN_ORCHESTRATOR_RPC_NAMESPACE}.setThread`,
  approvePlan: `${PLAN_ORCHESTRATOR_RPC_NAMESPACE}.approvePlan`,
  dismissPlan: `${PLAN_ORCHESTRATOR_RPC_NAMESPACE}.dismissPlan`,
  resetThread: `${PLAN_ORCHESTRATOR_RPC_NAMESPACE}.resetThread`,
  subscribe: `${PLAN_ORCHESTRATOR_RPC_NAMESPACE}.subscribe`,
} as const;

export const PlanOrchestratorRpcGroup = RpcGroup.make(
  Rpc.make(PLAN_ORCHESTRATOR_RPC_METHODS.getDefaults, {
    payload: Schema.Struct({}),
    success: PlanOrchestratorDefaults,
    error: TaskError,
  }),
  Rpc.make(PLAN_ORCHESTRATOR_RPC_METHODS.updateDefaults, {
    payload: PlanOrchestratorDefaultsUpdateInput,
    success: PlanOrchestratorDefaults,
    error: TaskError,
  }),
  Rpc.make(PLAN_ORCHESTRATOR_RPC_METHODS.getThread, {
    payload: ThreadPlanOrchestratorActionInput,
    success: Schema.NullOr(ThreadPlanOrchestratorState),
    error: TaskError,
  }),
  Rpc.make(PLAN_ORCHESTRATOR_RPC_METHODS.setThread, {
    payload: ThreadPlanOrchestratorSetInput,
    success: ThreadPlanOrchestratorState,
    error: TaskError,
  }),
  Rpc.make(PLAN_ORCHESTRATOR_RPC_METHODS.approvePlan, {
    payload: ThreadPlanApprovalInput,
    success: ThreadPlanOrchestratorState,
    error: TaskError,
  }),
  Rpc.make(PLAN_ORCHESTRATOR_RPC_METHODS.dismissPlan, {
    payload: ThreadPlanApprovalInput,
    success: ThreadPlanOrchestratorState,
    error: TaskError,
  }),
  Rpc.make(PLAN_ORCHESTRATOR_RPC_METHODS.resetThread, {
    payload: ThreadPlanOrchestratorActionInput,
    success: Schema.NullOr(ThreadPlanOrchestratorState),
    error: TaskError,
  }),
  Rpc.make(PLAN_ORCHESTRATOR_RPC_METHODS.subscribe, {
    payload: Schema.Struct({}),
    success: PlanOrchestratorChange,
    error: TaskError,
    stream: true,
  }),
);
