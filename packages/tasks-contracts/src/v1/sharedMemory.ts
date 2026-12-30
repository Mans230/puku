import { IsoDateTime, NonNegativeInt, PositiveInt, ProjectId, ThreadId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";

import { TaskError } from "./tasks.ts";

export const SHARED_MEMORY_RPC_CONTRACT_VERSION = 1 as const;
export const SHARED_MEMORY_RPC_NAMESPACE = "upcomputer.shared-memory.v1" as const;

export const SHARED_MEMORY_SLOTS = [
  "design_taste",
  "skills_and_workflows",
  "choices_and_tradeoffs",
  "loves_and_dislikes",
  "interests_and_projects",
  "actions_and_milestones",
  "guardrails",
  "quirks",
] as const;

export const SharedMemorySlot = Schema.Literals(SHARED_MEMORY_SLOTS);
export type SharedMemorySlot = typeof SharedMemorySlot.Type;

export const SharedMemoryOwner = Schema.Literals(["user", "system"]);
export type SharedMemoryOwner = typeof SharedMemoryOwner.Type;

export const SharedMemoryVersionStatus = Schema.Literals(["active", "superseded"]);
export type SharedMemoryVersionStatus = typeof SharedMemoryVersionStatus.Type;

export const DEFAULT_SHARED_MEMORY_PROMPT_CHARS = 4_000 as const;

/** The most facts one computer keeps active. Clients ask for all of them at once. */
export const MAX_ACTIVE_SHARED_MEMORIES = 250 as const;

export const SharedMemorySettings = Schema.Struct({
  enabled: Schema.Boolean,
  autoLearn: Schema.Boolean,
  includeOrdinaryChats: Schema.Boolean,
  maxPromptChars: PositiveInt,
  updatedAt: IsoDateTime,
});
export type SharedMemorySettings = typeof SharedMemorySettings.Type;

export const SharedMemoryUpdateSettingsInput = Schema.Struct({
  enabled: Schema.optional(Schema.Boolean),
  autoLearn: Schema.optional(Schema.Boolean),
  includeOrdinaryChats: Schema.optional(Schema.Boolean),
  maxPromptChars: Schema.optional(PositiveInt),
});
export type SharedMemoryUpdateSettingsInput = typeof SharedMemoryUpdateSettingsInput.Type;

export const SharedMemoryStatus = Schema.Struct({
  settings: SharedMemorySettings,
  totalCurrent: NonNegativeInt,
  totalVersions: NonNegativeInt,
  lastExtractedAt: Schema.NullOr(IsoDateTime),
  lastError: Schema.NullOr(Schema.String),
});
export type SharedMemoryStatus = typeof SharedMemoryStatus.Type;

export const SharedMemoryVersion = Schema.Struct({
  id: Schema.String,
  slot: SharedMemorySlot,
  subjectKey: Schema.String,
  projectId: Schema.NullOr(ProjectId),
  value: Schema.String,
  choseOver: Schema.NullOr(Schema.String),
  reason: Schema.NullOr(Schema.String),
  owner: SharedMemoryOwner,
  lockedByUser: Schema.Boolean,
  sourceBotId: Schema.NullOr(Schema.String),
  sourceThreadId: Schema.NullOr(ThreadId),
  versionNumber: PositiveInt,
  validFrom: IsoDateTime,
  validTo: Schema.NullOr(IsoDateTime),
  isCurrent: Schema.Boolean,
  status: SharedMemoryVersionStatus,
  /** The version that replaced this one. Null while current, and when a fact was retired. */
  supersededBy: Schema.optional(Schema.NullOr(Schema.String)),
  /** Why the fact ended without a replacement. `reason` keeps why it was saved. */
  retirementReason: Schema.optional(Schema.NullOr(Schema.String)),
});
export type SharedMemoryVersion = typeof SharedMemoryVersion.Type;

export const SharedMemoryProfileItem = Schema.Struct({
  current: SharedMemoryVersion,
  historyCount: NonNegativeInt,
});
export type SharedMemoryProfileItem = typeof SharedMemoryProfileItem.Type;

export const SharedMemoryListInput = Schema.Struct({
  slot: Schema.optional(SharedMemorySlot),
  projectId: Schema.optional(Schema.NullOr(ProjectId)),
  /** Settings can request every scope on this computer when no projectId is supplied. */
  allProjects: Schema.optional(Schema.Boolean),
  includeGlobal: Schema.optional(Schema.Boolean),
  query: Schema.optional(Schema.String),
  limit: Schema.optional(PositiveInt),
  /** Lists every fact that ended without a replacement instead, each by its latest version. */
  retired: Schema.optional(Schema.Boolean),
});
export type SharedMemoryListInput = typeof SharedMemoryListInput.Type;

export const SharedMemoryListResult = Schema.Struct({
  items: Schema.Array(SharedMemoryProfileItem),
});
export type SharedMemoryListResult = typeof SharedMemoryListResult.Type;

export const SharedMemoryHistoryInput = Schema.Struct({
  slot: SharedMemorySlot,
  subjectKey: Schema.String,
  projectId: Schema.optional(Schema.NullOr(ProjectId)),
});
export type SharedMemoryHistoryInput = typeof SharedMemoryHistoryInput.Type;

export const SharedMemoryHistoryResult = Schema.Struct({
  versions: Schema.Array(SharedMemoryVersion),
});
export type SharedMemoryHistoryResult = typeof SharedMemoryHistoryResult.Type;

export const SharedMemorySaveInput = Schema.Struct({
  slot: SharedMemorySlot,
  subjectKey: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)),
  projectId: Schema.optional(Schema.NullOr(ProjectId)),
  value: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1_000)),
  choseOver: Schema.optional(Schema.NullOr(Schema.String.check(Schema.isMaxLength(400)))),
  reason: Schema.optional(Schema.NullOr(Schema.String.check(Schema.isMaxLength(600)))),
  lockedByUser: Schema.optional(Schema.Boolean),
  /**
   * The current version an edit started from. It is refused when that one was replaced, retired or
   * forgotten since. Leave it out to write a new memory.
   */
  expectedVersionId: Schema.optional(Schema.String),
});
export type SharedMemorySaveInput = typeof SharedMemorySaveInput.Type;

export const SharedMemorySetLockedInput = Schema.Struct({
  id: Schema.String,
  lockedByUser: Schema.Boolean,
});
export type SharedMemorySetLockedInput = typeof SharedMemorySetLockedInput.Type;

/** Forgets every version of the fact. `id` must be its latest version. */
export const SharedMemoryForgetInput = Schema.Struct({
  id: Schema.String,
});
export type SharedMemoryForgetInput = typeof SharedMemoryForgetInput.Type;

export const SharedMemoryForgetResult = Schema.Struct({
  forgotten: Schema.Boolean,
});
export type SharedMemoryForgetResult = typeof SharedMemoryForgetResult.Type;

export const SharedMemoryExtractNowInput = Schema.Struct({
  threadId: Schema.optional(ThreadId),
});
export type SharedMemoryExtractNowInput = typeof SharedMemoryExtractNowInput.Type;

export const SharedMemoryExtractNowResult = Schema.Struct({
  processedThreads: NonNegativeInt,
  changesApplied: NonNegativeInt,
  /** Chats whose provider has no isolated way to read them for facts. */
  unsupportedThreads: Schema.optional(NonNegativeInt),
  /** Chats whose provider could not run now. They are tried again later. */
  unavailableThreads: Schema.optional(NonNegativeInt),
  failedThreads: Schema.optional(NonNegativeInt),
});
export type SharedMemoryExtractNowResult = typeof SharedMemoryExtractNowResult.Type;

export const SharedMemoryChangeEvent = Schema.Struct({
  kind: Schema.Literals(["sync", "changed"]),
  sequence: NonNegativeInt,
  reason: Schema.Literals(["sync", "settings", "saved", "extracted", "locked", "forgotten"]),
  occurredAt: IsoDateTime,
});
export type SharedMemoryChangeEvent = typeof SharedMemoryChangeEvent.Type;

export const SHARED_MEMORY_RPC_METHODS = {
  status: `${SHARED_MEMORY_RPC_NAMESPACE}.status`,
  updateSettings: `${SHARED_MEMORY_RPC_NAMESPACE}.updateSettings`,
  list: `${SHARED_MEMORY_RPC_NAMESPACE}.list`,
  history: `${SHARED_MEMORY_RPC_NAMESPACE}.history`,
  save: `${SHARED_MEMORY_RPC_NAMESPACE}.save`,
  setLocked: `${SHARED_MEMORY_RPC_NAMESPACE}.setLocked`,
  forget: `${SHARED_MEMORY_RPC_NAMESPACE}.forget`,
  extractNow: `${SHARED_MEMORY_RPC_NAMESPACE}.extractNow`,
  subscribe: `${SHARED_MEMORY_RPC_NAMESPACE}.subscribe`,
} as const;

export const SharedMemoryRpcGroup = RpcGroup.make(
  Rpc.make(SHARED_MEMORY_RPC_METHODS.status, {
    payload: Schema.Struct({}),
    success: SharedMemoryStatus,
    error: TaskError,
  }),
  Rpc.make(SHARED_MEMORY_RPC_METHODS.updateSettings, {
    payload: SharedMemoryUpdateSettingsInput,
    success: SharedMemoryStatus,
    error: TaskError,
  }),
  Rpc.make(SHARED_MEMORY_RPC_METHODS.list, {
    payload: SharedMemoryListInput,
    success: SharedMemoryListResult,
    error: TaskError,
  }),
  Rpc.make(SHARED_MEMORY_RPC_METHODS.history, {
    payload: SharedMemoryHistoryInput,
    success: SharedMemoryHistoryResult,
    error: TaskError,
  }),
  Rpc.make(SHARED_MEMORY_RPC_METHODS.save, {
    payload: SharedMemorySaveInput,
    success: SharedMemoryProfileItem,
    error: TaskError,
  }),
  Rpc.make(SHARED_MEMORY_RPC_METHODS.setLocked, {
    payload: SharedMemorySetLockedInput,
    success: Schema.NullOr(SharedMemoryProfileItem),
    error: TaskError,
  }),
  Rpc.make(SHARED_MEMORY_RPC_METHODS.forget, {
    payload: SharedMemoryForgetInput,
    success: SharedMemoryForgetResult,
    error: TaskError,
  }),
  Rpc.make(SHARED_MEMORY_RPC_METHODS.extractNow, {
    payload: SharedMemoryExtractNowInput,
    success: SharedMemoryExtractNowResult,
    error: TaskError,
  }),
  Rpc.make(SHARED_MEMORY_RPC_METHODS.subscribe, {
    payload: Schema.Struct({}),
    success: SharedMemoryChangeEvent,
    error: TaskError,
    stream: true,
  }),
);
