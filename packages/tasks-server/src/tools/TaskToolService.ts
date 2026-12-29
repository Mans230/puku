import {
  AgentCreateInput,
  AgentDeleteInput,
  AgentGetInput,
  AgentRunGetInput,
  AgentRunMessageInput,
  AgentRunSearchInput,
  AgentRunStopInput,
  AgentRunTranscriptInput,
  AgentSearchInput,
  AgentUpdateInput,
  BotCreateInput,
  BotUpdateInput,
  AUTOMATION_DRAFT_LIMIT_PER_PROJECT,
  AutomationCreateInput,
  AutomationDeleteInput,
  AutomationGetInput,
  AutomationSearchInput,
  AutomationUpdateInput,
  DEFAULT_AUTOMATION_CATCH_UP_POLICY,
  DEFAULT_AUTOMATION_TIMEZONE,
  InstructionsGetInput,
  InstructionsHistoryInput,
  InstructionsRevertInput,
  InstructionsUpdateInput,
  INSTRUCTIONS_FIELDS,
  TASK_PROMPT_FIELDS,
  TaskAppendEventInput,
  TaskArchiveInput,
  TaskDeleteInput,
  TaskEventId,
  TaskGetInput,
  TaskId,
  TaskAgentId,
  TaskAgentRunId,
  TaskAutomationId,
  TaskReorderInput,
  TaskScheduleAddInput,
  TaskScheduleDeleteInput,
  TaskScheduleMoveInput,
  TaskScheduleToolGetInput,
  TaskScheduleUpdateInput,
  TaskSearchInput,
  TASK_CREATE_BATCH_LIMIT,
  TaskToolContextInput,
  TaskToolCreateBatchInput,
  TaskToolCreateInput,
  TaskToolCreateItem,
  TaskUpdateInput,
  type Task,
  type TaskActor,
  type Bot,
  type BotWriteInput,
  type TaskAgent,
  type TaskAgentRun,
  type TaskAudience,
  type TaskAutomation,
  type InstructionsField,
  type TaskPromptSettingsChange,
  personTaskStatusError,
  taskKindAudienceError,
} from "@t3tools/tasks-contracts/v1";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import {
  CUSTOM_INSTRUCTIONS_MAX_CHARS,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  ProjectId,
  ThreadId,
  type ModelSelection,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";

import {
  ProjectStoreV2,
  ThreadManagementService,
} from "../../../../apps/server/src/extensionApi.ts";
import type { TaskToolInvocationContext } from "./TaskToolTypes.ts";

import { agentRunModes, broaderRunMode, type RunModes } from "../agents/runModes.ts";
import {
  agentWorks,
  isBlockedTaskStatus,
  nextAgentArchivedAt,
  noMatchingAgentReason,
  releasedRunId,
  startsForTask,
  TaskAgentService,
  type TaskChangedInput,
} from "../agents/TaskAgentService.ts";
import { parseAutomationCron } from "../automations/automationSchedule.ts";
import { automationToolWriteRefusal } from "../automations/automationToolPolicy.ts";
import { normalizeAutomationTemplate } from "../automations/automationWrites.ts";
import { projectAgentQueues } from "../context/AgentQueues.ts";
import {
  compactTaskToolContext,
  TaskToolContextResolver,
} from "../context/TaskToolContextResolver.ts";
import { InboxProject } from "../inbox/InboxProject.ts";
import { botExistsRefusal, BotService } from "../bots/BotService.ts";
import { isGroupThread } from "../bots/BotTurnOrigin.ts";
import { BotWorkOwner } from "../bots/BotWorkOwner.ts";
import {
  callInstructionUpdateTool,
  isInstructionUpdateTool,
} from "../instructionUpdates/InstructionUpdateTools.ts";
import { InstructionUpdatesService } from "../instructionUpdates/InstructionUpdatesService.ts";
import { TaskScheduleService } from "../schedule/TaskScheduleService.ts";
import { TaskRepository, type PersistTaskInput } from "../persistence/TaskRepository.ts";
import { changesStarts } from "../persistence/taskTriggerChange.ts";
import {
  composeTaskPromptSettings,
  TaskPromptSettingsStore,
  type TaskPromptChangeOrigin,
} from "../persistence/TaskPromptSettingsStore.ts";
import {
  PROMPT_GUIDANCE_EDITING,
  PROMPT_GUIDANCE_SCHEDULING,
  TASK_TRIGGER_RULES,
} from "./TaskToolDefinitions.ts";
import {
  changedAgentFields,
  changedTaskFields,
  shortAgentReply,
  shortTaskReply,
} from "./TaskToolReplies.ts";
import { TaskToolService, type TaskToolServiceShape } from "./TaskToolServiceTag.ts";
import { setTasksArchived } from "../taskArchive.ts";
import { makeFirstUseRecorder } from "../telemetry/firstUse.ts";

export { TaskToolService } from "./TaskToolServiceTag.ts";
export type { TaskToolServiceShape } from "./TaskToolServiceTag.ts";

const decoders = {
  task_context: Schema.decodeUnknownEffect(TaskToolContextInput),
  task_get: Schema.decodeUnknownEffect(TaskGetInput),
  task_search: Schema.decodeUnknownEffect(TaskSearchInput),
  task_create: Schema.decodeUnknownEffect(TaskToolCreateInput),
  task_create_batch: Schema.decodeUnknownEffect(TaskToolCreateBatchInput),
  task_create_item: Schema.decodeUnknownEffect(TaskToolCreateItem),
  task_update: Schema.decodeUnknownEffect(TaskUpdateInput),
  task_reorder: Schema.decodeUnknownEffect(TaskReorderInput),
  task_delete: Schema.decodeUnknownEffect(TaskDeleteInput),
  task_event_append: Schema.decodeUnknownEffect(TaskAppendEventInput),
  task_archive: Schema.decodeUnknownEffect(TaskArchiveInput),
  task_unarchive: Schema.decodeUnknownEffect(TaskArchiveInput),
  task_schedule_get: Schema.decodeUnknownEffect(TaskScheduleToolGetInput),
  task_schedule_add: Schema.decodeUnknownEffect(TaskScheduleAddInput),
  task_schedule_update: Schema.decodeUnknownEffect(TaskScheduleUpdateInput),
  task_schedule_move: Schema.decodeUnknownEffect(TaskScheduleMoveInput),
  task_schedule_delete: Schema.decodeUnknownEffect(TaskScheduleDeleteInput),
  agent_get: Schema.decodeUnknownEffect(AgentGetInput),
  agent_search: Schema.decodeUnknownEffect(AgentSearchInput),
  agent_create: Schema.decodeUnknownEffect(AgentCreateInput),
  agent_update: Schema.decodeUnknownEffect(AgentUpdateInput),
  agent_delete: Schema.decodeUnknownEffect(AgentDeleteInput),
  bot_create: Schema.decodeUnknownEffect(BotCreateInput),
  bot_update: Schema.decodeUnknownEffect(BotUpdateInput),
  agent_run_get: Schema.decodeUnknownEffect(AgentRunGetInput),
  agent_run_search: Schema.decodeUnknownEffect(AgentRunSearchInput),
  agent_run_transcript: Schema.decodeUnknownEffect(AgentRunTranscriptInput),
  agent_run_stop: Schema.decodeUnknownEffect(AgentRunStopInput),
  agent_run_message: Schema.decodeUnknownEffect(AgentRunMessageInput),
  automation_get: Schema.decodeUnknownEffect(AutomationGetInput),
  automation_search: Schema.decodeUnknownEffect(AutomationSearchInput),
  automation_create: Schema.decodeUnknownEffect(AutomationCreateInput),
  automation_update: Schema.decodeUnknownEffect(AutomationUpdateInput),
  automation_delete: Schema.decodeUnknownEffect(AutomationDeleteInput),
  instructions_get: Schema.decodeUnknownEffect(InstructionsGetInput),
  instructions_update: Schema.decodeUnknownEffect(InstructionsUpdateInput),
  instructions_history: Schema.decodeUnknownEffect(InstructionsHistoryInput),
  instructions_revert: Schema.decodeUnknownEffect(InstructionsRevertInput),
} as const;

function json(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

/**
 * A dry run looks like success to a model, which then tells the person the
 * task exists. Say plainly that nothing was saved, and why.
 */
function withDryRunNotice(
  result: { readonly isError: boolean; readonly text: string },
  context: TaskToolInvocationContext,
): { readonly isError: boolean; readonly text: string } {
  if (result.isError) return result;
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.text);
  } catch {
    return result;
  }
  if (typeof parsed !== "object" || parsed === null || !("dryRun" in parsed)) return result;
  const notice =
    context.interactionMode === "plan"
      ? "Plan mode: nothing was saved. Switch the chat out of Plan mode to create or change tasks."
      : "Nothing was saved: this caller can only read tasks. Ask in a Puku chat to make changes.";
  return { ...result, text: json({ notice, ...parsed }) };
}

const TRANSCRIPT_ENTRY_MAX_CHARS = 4_000;

function truncateText(text: string, limit: number): string {
  return text.length > limit
    ? `${text.slice(0, limit)}… [truncated ${text.length - limit} chars]`
    : text;
}

type TranscriptEntry =
  | {
      readonly type: "message";
      readonly role: string;
      readonly text: string;
      readonly createdAt: string;
    }
  | {
      readonly type: "activity";
      readonly kind: string;
      readonly summary: string;
      readonly createdAt: string;
    };

/** The v2 thread records a transcript reads. */
type TranscriptThread = Pick<OrchestrationV2ThreadProjection, "messages" | "turnItems" | "runs">;

function buildAgentRunTranscript(
  run: TaskAgentRun,
  thread: TranscriptThread,
  input: AgentRunTranscriptInput,
) {
  const iso = (value: DateTime.DateTime) => DateTime.formatIso(DateTime.toUtc(value));
  const entries: TranscriptEntry[] = [
    ...thread.messages.map((message) => ({
      type: "message" as const,
      role: message.role,
      text: message.text,
      createdAt: iso(message.createdAt),
    })),
    // Tool calls, approvals and other turn items stand in for V1 activities.
    ...(input.includeActivities === false
      ? []
      : thread.turnItems
          .filter((item) => item.type !== "user_message" && item.type !== "assistant_message")
          .map((item) => ({
            type: "activity" as const,
            kind: item.type,
            summary: item.title ?? item.type,
            createdAt: iso(item.startedAt ?? item.updatedAt),
          }))),
  ].sort((left, right) => left.createdAt.localeCompare(right.createdAt));
  // Walk newest first so the character budget keeps the most recent entries.
  let budget = input.maxChars ?? 20_000;
  const kept: TranscriptEntry[] = [];
  for (const entry of entries.slice(-(input.tail ?? 40)).toReversed()) {
    if (budget <= 0) break;
    const limit = Math.min(TRANSCRIPT_ENTRY_MAX_CHARS, budget);
    const truncated =
      entry.type === "message"
        ? { ...entry, text: truncateText(entry.text, limit) }
        : { ...entry, summary: truncateText(entry.summary, limit) };
    budget -= truncated.type === "message" ? truncated.text.length : truncated.summary.length;
    kept.unshift(truncated);
  }
  return {
    run,
    failureReason: thread.runs.some((v2Run) => v2Run.status === "failed")
      ? (thread.turnItems
          .flatMap((item) =>
            item.type === "error" && item.status === "failed" && item.parentItemId === null
              ? [item.failure.message]
              : [],
          )
          .at(-1) ?? "A run on this thread failed; see the transcript entries.")
      : null,
    olderEntriesOmitted: kept.length < entries.length,
    entries: kept,
  };
}

const INSTRUCTION_FIELD_USE: Record<InstructionsField, string> = {
  allChats:
    "Settings → Instructions → All chats (the core customInstructions setting). Part of the prompt of every chat and every task-agent run, in every harness.",
  taskCreation: "Returned by task_context; guidance for task_create.",
  agentCreation: "Returned by task_context; guidance for agent_create and agent_update.",
  automationCreation: "Returned by task_context; guidance for automation_create.",
  taskExecution: "Part of the prompt of every task-agent run.",
};

const PROJECT_FIELD_NOTE =
  "This project's text is added after the global text, under a heading, for tasks in this project.";

const ALL_CHATS_IS_GLOBAL =
  "allChats is global: every chat gets it, and a project has no allChats text. Leave out projectId to read or edit it.";

/** Above this, allChats or taskExecution noticeably grows every prompt they are part of. */
const EVERY_PROMPT_LARGE_CHARS = 2_000;
const CHANGE_EXCERPT_MAX_CHARS = 600;

/** The edited span between the common prefix and suffix, enough for a one-line report. */
function describeInstructionsChange(field: InstructionsField, previous: string, next: string) {
  let prefix = 0;
  while (prefix < previous.length && prefix < next.length && previous[prefix] === next[prefix])
    prefix += 1;
  let suffix = 0;
  while (
    suffix < previous.length - prefix &&
    suffix < next.length - prefix &&
    previous[previous.length - 1 - suffix] === next[next.length - 1 - suffix]
  )
    suffix += 1;
  const removed = previous.slice(prefix, previous.length - suffix);
  const added = next.slice(prefix, next.length - suffix);
  return {
    field,
    previousLength: previous.length,
    newLength: next.length,
    removed: truncateText(removed, CHANGE_EXCERPT_MAX_CHARS),
    added: truncateText(added, CHANGE_EXCERPT_MAX_CHARS),
    ...((field === "taskExecution" || field === "allChats") &&
    next.length > EVERY_PROMPT_LARGE_CHARS
      ? {
          warning: `${field} is now ${next.length} characters and is part of ${field === "allChats" ? "every chat's and every task-agent run's" : "every task-agent run's"} prompt. Tell the user it is getting large.`,
        }
      : {}),
  };
}

function instructionsChangeView(change: TaskPromptSettingsChange) {
  return {
    changeId: change.id,
    ...(change.projectId === null ? {} : { projectId: change.projectId }),
    revision: change.revision,
    field: change.field,
    previousText: change.previousText,
    newText: change.newText,
    reason: change.reason,
    source:
      change.source === "settings-page"
        ? "settings page"
        : change.source === "mcp"
          ? "MCP client"
          : change.source,
    threadId: change.threadId,
    runId: change.runId,
    revertsChangeId: change.revertsChangeId,
    createdAt: change.createdAt,
  };
}

function dryRun(context: TaskToolInvocationContext): boolean {
  // The host resolves the active interaction mode and supplies its effective
  // safety policy. Missing policy fails closed for older or unknown callers.
  return context.mutationPolicy !== "allow";
}

/**
 * Why the caller may not start or continue a run in these modes, or null. The
 * ceiling core puts on a thread sending to another thread (`resolveRuntimeMode`
 * in OrchestratorMcpService): the calling thread's run must be live, and the
 * run it starts may not have a broader runtime or interaction mode than the
 * caller's own. People acting in the app are not limited.
 */
function runStartRefusal(
  context: TaskToolInvocationContext,
  target: RunModes,
  action: string,
): string | null {
  const byPerson = "A person can do this in the Tasks view.";
  const ceiling = callerRunModes(context);
  if (ceiling === null) {
    return `${action} needs an active run in the calling thread. ${byPerson}`;
  }
  switch (broaderRunMode(target, ceiling)) {
    case "runtimeMode":
      return `${action} would need more permissions (${target.runtimeMode}) than this chat has (${ceiling.runtimeMode}). ${byPerson}`;
    case "interactionMode":
      return `${action} would run in a broader mode (${target.interactionMode}) than this chat's (${ceiling.interactionMode}). ${byPerson}`;
    case null:
      return null;
  }
}

/** The modes of the caller's live run: the most a run it starts may use. Null when not live. */
function callerRunModes(context: TaskToolInvocationContext): RunModes | null {
  if (context.live !== true || context.runtimeMode === undefined) return null;
  return {
    runtimeMode: context.runtimeMode,
    interactionMode: context.interactionMode ?? DEFAULT_PROVIDER_INTERACTION_MODE,
  };
}

/** Fails a task write inside its transaction, so nothing the call wrote is kept. */
class TaskWriteRefused extends Schema.TaggedError<TaskWriteRefused>()("TaskWriteRefused", {
  reason: Schema.String,
}) {}
const isTaskWriteRefused = Schema.is(TaskWriteRefused);

/** A task write that committed: the task before it, null for a new one, and what to schedule. */
interface TaskWrite {
  readonly before: Task | null;
  readonly change: TaskChangedInput;
}

/** Whether a write can start an agent at all: the task is new, or changed what triggers read. */
const canStart = (before: Task | null, task: Task) =>
  before === null || changesStarts(before, task);

/** What a caller does about the run holding a task it may not change. */
const RUN_OPTIONS =
  "Read the task with task_get; message the run with agent_run_message, or stop it with agent_run_stop first.";

/** Who a tool call acts as in task history: the calling task-agent run, else the calling thread. */
function toolActor(context: TaskToolInvocationContext, callerRun: TaskAgentRun | null): TaskActor {
  if (callerRun !== null) return { type: "agent-run", agentRunId: callerRun.id };
  return context.threadId ? { type: "thread", threadId: context.threadId } : { type: "server" };
}

/** A task task_create stores: the item's fields in the resolved project, from the calling thread. */
function newTask(
  item: TaskToolCreateItem,
  input: {
    readonly id: TaskId;
    readonly projectId: PersistTaskInput["projectId"];
    readonly timestamp: string;
    readonly context: TaskToolInvocationContext;
  },
): PersistTaskInput {
  const threadId = input.context.threadId ?? null;
  return {
    id: input.id,
    projectId: input.projectId,
    title: item.title,
    description: item.description,
    output: item.output ?? null,
    status: item.status,
    priority: item.priority ?? null,
    createdBy: item.createdBy ?? "agent",
    assigneeAgentRunId: item.assigneeAgentRunId ?? null,
    originThreadId: threadId,
    // The calling thread is the chat its runs report back to. A thread id the
    // caller passes may be copied from history, as in a fork of the chat that
    // created earlier tasks, and would send the reports there. null opts out.
    sourceThreadId: item.sourceThreadId === null ? null : (threadId ?? item.sourceThreadId ?? null),
    // A run named here would move the task's origin to that run's chat, but a group's work is
    // counted by where it started.
    sourceRunId: threadId !== null && isGroupThread(threadId) ? null : (item.sourceRunId ?? null),
    metadata: item.metadata ?? null,
    tags: item.tags ?? [],
    notBefore: item.notBefore ?? null,
    createdAt: input.timestamp,
    updatedAt: input.timestamp,
    archivedAt: null,
    audience: item.audience,
    ...(item.kind !== undefined ? { kind: item.kind } : {}),
  };
}

/**
 * task_create refuses a task without an audience before decoding, with this
 * instead of a schema error: the agent must decide whose task it is.
 */
const AUDIENCE_REQUIRED =
  'audience is required: person when the user does the task themselves (they asked for it as theirs: "for me", "my task", "I\'ll do it", "remind me"), agent when an agent does it. A routine is always person.';

const lacksAudience = (raw: unknown) =>
  typeof raw === "object" && raw !== null && (raw as { audience?: unknown }).audience === undefined;

// Group assignments must go through the same membership, permission, capacity
// and retry checks even when the caller knows a worker's tag or targetAgentId.
const GROUP_ASSIGNMENT =
  "In a group use bot_assign with a member's recipientId and a stable requestId for agent work. Use task_create only for the person's own tasks.";
/** The same rule for a chat a group started, which has no bot_assign. */
const GROUP_HELPER_ASSIGNMENT =
  "This chat was started from a bot group, where only bot_assign starts agents. Report what needs doing instead, so the group can assign it. A person can also start it in the Tasks view.";

const groupAssignmentError = ({ threadId }: TaskToolInvocationContext, audience: TaskAudience) =>
  audience === "agent" && threadId !== undefined && isGroupThread(threadId)
    ? GROUP_ASSIGNMENT
    : null;

/** Where task_create's tasks show, so a caller sees at once whose task it made. */
const SHOWN_IN: Record<TaskAudience, string> = {
  person:
    "Person task: shown in the user's planner (Me), not in the agents' table. No agent starts on it by status.",
  agent:
    "Agent task: shown in the agents' table (Workers), not in the user's planner. Agents start on it by their triggers.",
};

/** The top-level task_create arguments that go with a tasks list. */
const TASK_CREATE_BATCH_KEYS = new Set(["tasks", "projectId", "workspaceRoot"]);

function patchTask(existing: Task, update: TaskUpdateInput, updatedAt: string): Task {
  return {
    ...existing,
    ...(update.projectId !== undefined ? { projectId: update.projectId } : {}),
    ...(update.audience !== undefined ? { audience: update.audience } : {}),
    ...(update.kind !== undefined ? { kind: update.kind } : {}),
    ...(update.title !== undefined ? { title: update.title } : {}),
    ...(update.description !== undefined ? { description: update.description } : {}),
    ...(update.output !== undefined ? { output: update.output } : {}),
    ...(update.status !== undefined ? { status: update.status } : {}),
    ...(update.priority !== undefined ? { priority: update.priority } : {}),
    ...(update.assigneeAgentRunId !== undefined
      ? { assigneeAgentRunId: update.assigneeAgentRunId }
      : {}),
    ...(update.sourceThreadId !== undefined ? { sourceThreadId: update.sourceThreadId } : {}),
    ...(update.sourceRunId !== undefined ? { sourceRunId: update.sourceRunId } : {}),
    ...(update.metadata !== undefined ? { metadata: update.metadata } : {}),
    ...(update.tags !== undefined ? { tags: update.tags } : {}),
    ...(update.notBefore !== undefined ? { notBefore: update.notBefore } : {}),
    updatedAt,
  };
}

export type AgentCreateModelDecision =
  | { readonly ok: true; readonly modelSelection: ModelSelection }
  | { readonly ok: false; readonly reason: "missing-explicit-selection" | "unresolved-selection" };

function resolveAgentCreateModelDecision(
  input: AgentCreateInput,
  resolvedModel: ModelSelection | undefined,
): AgentCreateModelDecision {
  const explicitModelSelection = input.modelSelection ?? input.config?.modelSelection;
  if (explicitModelSelection) return { ok: true, modelSelection: explicitModelSelection };
  if (input.modelAlias === undefined) return { ok: false, reason: "missing-explicit-selection" };
  return resolvedModel
    ? { ok: true, modelSelection: resolvedModel }
    : { ok: false, reason: "unresolved-selection" };
}

/** Undefined when the given modelAlias did not resolve: keeping the old model would hide that. */
function resolveAgentUpdateModelSelection(
  input: AgentUpdateInput,
  existing: ModelSelection,
  resolvedModel: ModelSelection | undefined,
): ModelSelection | undefined {
  const explicit = input.modelSelection ?? input.config?.modelSelection;
  if (explicit) return explicit;
  return input.modelAlias !== undefined ? resolvedModel : existing;
}

function hasAgentConfigPatch(input: AgentCreateInput | AgentUpdateInput) {
  return (
    input.config !== undefined ||
    input.modelSelection !== undefined ||
    input.modelAlias !== undefined ||
    input.role !== undefined ||
    input.runtimeMode !== undefined ||
    input.interactionMode !== undefined ||
    input.tools !== undefined ||
    input.skills !== undefined ||
    input.instructions !== undefined
  );
}

function buildAgentConfig(input: {
  readonly name: string;
  readonly existing?: TaskAgent["config"];
  readonly modelSelection: TaskAgent["config"]["modelSelection"];
  readonly patch: AgentCreateInput | AgentUpdateInput;
}): TaskAgent["config"] {
  const base = input.patch.config ?? input.existing;
  const runtimeMode = input.patch.runtimeMode ?? base?.runtimeMode;
  const interactionMode = input.patch.interactionMode ?? base?.interactionMode;
  const tools = input.patch.tools ?? base?.tools;
  const skills = input.patch.skills ?? base?.skills;
  return {
    role: input.patch.role ?? base?.role ?? input.name,
    modelSelection: input.modelSelection,
    instructions:
      input.patch.instructions ??
      base?.instructions ??
      `Run tasks assigned to the "${input.name}" agent. Update task status and append an outcome note.`,
    ...(runtimeMode !== undefined ? { runtimeMode } : {}),
    ...(interactionMode !== undefined ? { interactionMode } : {}),
    ...(tools !== undefined ? { tools } : {}),
    ...(skills !== undefined ? { skills } : {}),
  };
}

const make = Effect.gen(function* () {
  const repository = yield* TaskRepository;
  const promptSettings = yield* TaskPromptSettingsStore;
  const resolver = yield* TaskToolContextResolver;
  const taskAgents = yield* TaskAgentService;
  const projects = yield* ProjectStoreV2;
  const threads = yield* ThreadManagementService;
  const inbox = yield* InboxProject;
  const schedule = yield* TaskScheduleService;
  const bots = yield* BotService;
  const instructionUpdates = yield* InstructionUpdatesService;
  const crypto = yield* SecureRandom.SecureRandom;
  const recordFirstUse = yield* makeFirstUseRecorder;
  const now = Effect.map(DateTime.now, DateTime.formatIso);
  const randomId = (prefix: string) =>
    crypto.uuidV4().pipe(Effect.map((uuid) => `${prefix}-${uuid}`));
  const notABot = (id: TaskAgentId) =>
    repository
      .getAgentById({ id })
      .pipe(
        Effect.map((agent) =>
          Option.isSome(agent)
            ? `${agent.value.name} is a worker, not a bot. Use agent_update for it.`
            : `Bot '${id}' was not found.`,
        ),
      );
  const agentExistsRefusal = Effect.fn("TaskToolService.agentExistsRefusal")(function* (
    agent: TaskAgent,
  ) {
    const isBot = (yield* bots.removal(agent.id)) !== null;
    const archived = agent.archivedAt === null ? "" : "archived ";
    return `Agent '${agent.id}' already exists: the ${archived}${isBot ? "bot" : "worker"} ${agent.name}. Use ${isBot ? "bot_update" : "agent_update"} to change it, or create a new agent with another id.`;
  });
  /**
   * Same rule as `instructionsWriteAccess`: unattended task-agent runs read
   * untrusted content and cannot create or edit bots unless explicitly opted in.
   */
  const botWriteAccess = Effect.fn("TaskToolService.botWriteAccess")(function* (
    name: string,
    context: TaskToolInvocationContext,
  ) {
    const run = context.threadId
      ? yield* repository.findLatestAgentRunByThreadId({ threadId: context.threadId })
      : Option.none<TaskAgentRun>();
    if (Option.isNone(run)) return null;
    const agent = yield* repository.getAgentById({ id: run.value.agentId });
    if (Option.isSome(agent) && (agent.value.config.tools ?? []).includes(name)) return null;
    return `Task-agent run '${run.value.id}' cannot create or edit bots: a run may be acting on untrusted content. This also applies after the run ended. Put the suggested change in your task output instead. A person can allow this agent by adding '${name}' to its tools. This guards against accidental or injected writes; it is not a security boundary.`;
  });
  const botEditRefusal = Effect.fn("TaskToolService.botEditRefusal")(function* (
    context: TaskToolInvocationContext,
    existingBot: Bot,
    existingConfig: TaskAgent["config"],
    nextConfig: TaskAgent["config"],
  ) {
    // Check existing config, requested config, and the live chat's current modes (a mode
    // picked in the bot chat's composer can exceed the saved config).
    const botChat = yield* threads
      .getThreadShell(existingBot.threadId)
      .pipe(Effect.orElseSucceed(() => null));
    return (
      runStartRefusal(context, agentRunModes(existingConfig), "Changing a bot") ??
      runStartRefusal(context, agentRunModes(nextConfig), "Changing a bot") ??
      runStartRefusal(
        context,
        botChat ?? { runtimeMode: "full-access", interactionMode: "default" },
        "Changing a bot",
      )
    );
  });
  /**
   * Task-agent runs read untrusted content, so an injected "add to the
   * instructions" must not rewrite every agent's rules. A thread that any run
   * used stays a run thread after the run ends: it writes only when the agent
   * of its latest run lists the tool. Chats and the loopback MCP bridge may
   * write. This guards against accidental or injected writes; it is not a
   * security boundary, since a run with shell access can edit the settings
   * files directly.
   */
  const instructionsWriteAccess = Effect.fn("TaskToolService.instructionsWriteAccess")(function* (
    name: string,
    context: TaskToolInvocationContext,
  ) {
    const run = context.threadId
      ? yield* repository.findLatestAgentRunByThreadId({ threadId: context.threadId })
      : Option.none<TaskAgentRun>();
    const origin: TaskPromptChangeOrigin = {
      source: context.threadId ? "thread" : context.source === "mcp" ? "mcp" : "unknown",
      threadId: context.threadId ?? null,
      runId: Option.isSome(run) ? run.value.id : null,
    };
    if (Option.isNone(run)) return { origin, refusal: null };
    const agent = yield* repository.getAgentById({ id: run.value.agentId });
    const allowed = Option.isSome(agent) && (agent.value.config.tools ?? []).includes(name);
    return {
      origin,
      refusal: allowed
        ? null
        : `Task-agent run '${run.value.id}' cannot change the shared task instructions: they apply to every agent, and a run may be acting on untrusted content. This also applies after the run ended. Put the suggested change in your task output instead. A person can allow this agent by adding '${name}' to its tools. This guards against accidental or injected writes; it is not a security boundary.`,
    };
  });

  /**
   * The project an instructions tool targets: null for the global texts. A
   * deleted project's texts are kept but cannot be read or edited here.
   */
  const instructionsProject = (projectId: string | undefined) =>
    projectId === undefined
      ? Effect.succeed({ project: null, error: null })
      : projects.getShell(ProjectId.make(projectId)).pipe(
          Effect.orElseSucceed(() => Option.none()),
          Effect.map((project) =>
            Option.isSome(project)
              ? { project: { id: project.value.id, title: project.value.title }, error: null }
              : {
                  project: null,
                  error: `Project '${projectId}' was not found. Use task_context with include ["projects"] to list projects.`,
                },
          ),
        );

  /**
   * Archived tasks an agent may not unarchive, with the reason: unarchiving
   * would start an enabled agent that this caller may not start (see
   * `runStartRefusal`). Checked as if notBefore had passed, since a postponed
   * task starts its agents later without asking again. A bot group may start
   * none this way. Outside a dry run it runs inside the unarchive's
   * transaction (see `setTasksArchived`).
   */
  const unarchiveRefusals = Effect.fn("TaskToolService.unarchiveRefusals")(function* (
    ids: ReadonlyArray<TaskId>,
    { context, groupRule }: TaskCaller,
  ) {
    const refusals = new Map<TaskId, string>();
    const agentsFor = projectAgents();
    for (const id of new Set(ids)) {
      const task = Option.getOrNull(yield* repository.getById({ id }));
      if (task === null || task.archivedAt === null) continue;
      const unarchived = { ...task, archivedAt: null };
      const agents = (yield* agentsFor(task.projectId)).filter(agentWorks);
      if (groupRule !== null) {
        const [agent] = yield* startedOn(unarchived, agents);
        if (agent !== undefined)
          refusals.set(
            id,
            `Unarchiving it starts agent '${agent.name}' (${agent.id}). ${groupRule}`,
          );
        continue;
      }
      for (const agent of agents) {
        if (!startsForTask(agent, unarchived, Number.POSITIVE_INFINITY)) continue;
        const refusal = runStartRefusal(
          context,
          agentRunModes(agent.config),
          `Unarchiving it starts agent '${agent.name}' (${agent.id}), which`,
        );
        if (refusal !== null) {
          refusals.set(id, refusal);
          break;
        }
      }
    }
    return refusals;
  });

  /**
   * Why the caller's task writes may start no agent at all, or null. A bot group hands out work
   * with bot_assign only, and a chat it started acts for it. A worker's run does not: it cannot
   * call bot_assign, and starting the next task in its queue is part of its job.
   */
  const groupStartRule = Effect.fn("TaskToolService.groupStartRule")(function* ({
    threadId,
  }: TaskToolInvocationContext) {
    if (threadId === undefined) return null;
    if (isGroupThread(threadId)) return GROUP_ASSIGNMENT;
    const owner = yield* BotWorkOwner;
    if (owner == null || !isGroupThread(ThreadId.make(owner))) return null;
    const run = yield* repository.findLatestAgentRunByThreadId({ threadId });
    return Option.isSome(run) ? null : GROUP_HELPER_ASSIGNMENT;
  });

  /** The caller of a task write, read in the write's transaction. */
  const taskCaller = Effect.fn("TaskToolService.taskCaller")(function* (
    context: TaskToolInvocationContext,
  ) {
    const run = context.threadId
      ? Option.getOrNull(
          yield* repository.findActiveAgentRunByThreadId({ threadId: context.threadId }),
        )
      : null;
    const groupRule = yield* groupStartRule(context);
    return {
      context,
      run,
      actor: toolActor(context, run),
      groupRule,
      // A worker that can take the task only later, once enabled, must not start on it then.
      startCeiling: groupRule === null ? callerRunModes(context) : null,
    };
  });
  type TaskCaller = Effect.Success<ReturnType<typeof taskCaller>>;

  // Use the same allowed projects as the run claim. Cache per operation, never across writes.
  function projectAgents() {
    const byProject = new Map<Task["projectId"], ReadonlyArray<TaskAgent>>();
    return Effect.fnUntraced(function* (projectId: Task["projectId"]) {
      const known = byProject.get(projectId);
      if (known) return known;
      const agents = yield* repository.listAllAgents({ allowedInProject: projectId });
      byProject.set(projectId, agents);
      return agents;
    });
  }

  /**
   * The agents a write starts on the task it stored, at once or when notBefore passes: their
   * triggers match and they are not on it already. An agent that reacts to run statuses also
   * needs an ended run to react to.
   */
  const startedOn = Effect.fn("TaskToolService.startedOn")(function* (
    task: Task,
    agents: ReadonlyArray<TaskAgent>,
  ) {
    const matching = agents.filter((agent) => startsForTask(agent, task, Number.POSITIVE_INFINITY));
    if (matching.length === 0) return matching;
    const active = yield* repository.listActiveAgentRunsForTask({ id: task.id });
    const started: TaskAgent[] = [];
    for (const agent of matching) {
      if (active.some(({ agentId }) => agentId === agent.id)) continue;
      if (agent.startRunStatuses.length > 0) {
        const ended = yield* repository.findRunStatusTriggers({
          taskId: task.id,
          agentId: agent.id,
          statuses: agent.startRunStatuses,
          completedAfter: agent.createdAt,
        });
        if (ended.length === 0) continue;
      }
      started.push(agent);
    }
    return started;
  });

  /** Fails a bot group's write that would start an agent, which undoes the write. */
  const refuseGroupStart = Effect.fn("TaskToolService.refuseGroupStart")(function* (
    before: Task | null,
    task: Task,
    groupRule: string | null,
  ) {
    if (groupRule === null || !canStart(before, task)) return;
    const [agent] = yield* startedOn(
      task,
      yield* repository.listAllAgents({ allowedInProject: task.projectId }),
    );
    if (agent !== undefined)
      return yield* new TaskWriteRefused({
        reason: `Agent '${agent.name}' (${agent.id}) starts on a task with this status and these tags. ${groupRule}`,
      });
  });

  /** A run of another thread working on the task; null when the caller's own run is on it too. */
  const foreignRun = (id: TaskId, { threadId }: TaskToolInvocationContext) =>
    repository
      .listActiveAgentRunsForTask({ id })
      .pipe(
        Effect.map((active) =>
          active.some((run) => run.threadId === threadId) ? null : (active[0] ?? null),
        ),
      );

  /**
   * Changes a stored task for an agent. Runs in the write's transaction, so what it checks
   * still holds when the change commits.
   */
  const updateTask = Effect.fn("TaskToolService.updateTask")(function* (
    before: Task,
    input: TaskUpdateInput,
    { context, run, actor, groupRule, startCeiling }: TaskCaller,
  ) {
    const audience = input.audience ?? before.audience;
    // A status set with the update must suit the audience it ends with;
    // a task handed to a person without one reopens (see upsert).
    const invalid =
      (before.audience === "person" ? groupAssignmentError(context, audience) : null) ??
      taskKindAudienceError(input.kind ?? before.kind, audience) ??
      (input.status !== undefined ? personTaskStatusError(audience, input.status) : null);
    if (invalid !== null) return yield* new TaskWriteRefused({ reason: invalid });
    if (
      (input.sourceThreadId !== undefined && input.sourceThreadId !== before.sourceThreadId) ||
      (input.sourceRunId !== undefined && input.sourceRunId !== before.sourceRunId)
    )
      return yield* new TaskWriteRefused({
        reason: "A task must keep the original chat and request for its reports.",
      });
    // A run a person's message continued was told only the earlier runs'
    // ids of its thread; claiming with one of them claims for itself.
    const requestedRun =
      run !== null && input.assigneeAgentRunId != null && input.assigneeAgentRunId !== run.id
        ? Option.getOrNull(
            yield* repository.getAgentRunById({
              id: TaskAgentRunId.make(input.assigneeAgentRunId),
            }),
          )
        : null;
    const update =
      run !== null && requestedRun?.threadId === run.threadId
        ? { ...input, assigneeAgentRunId: run.id }
        : input;
    const task = yield* repository.update({ ...update, actor, startCeiling });
    // An audience change can normalize the status without an explicit status field.
    // Refusing here rolls back the task, its history and the rest of the batch.
    const working = task.status !== before.status ? yield* foreignRun(before.id, context) : null;
    if (working !== null)
      return yield* new TaskWriteRefused({
        reason: `Task '${before.id}' is being worked on by run ${working.id}, started ${working.startedAt}, so its status cannot change now. ${RUN_OPTIONS}`,
      });
    const released = releasedRunId({
      before,
      after: task,
      requestedAssignee: update.assigneeAgentRunId,
      callerRun: run,
    });
    if (released !== null && isBlockedTaskStatus(task.status)) {
      // Releasing an already blocked run publishes a new run-status trigger even
      // when no ordinary trigger fields changed. Persist its limit before finalization.
      if (groupRule !== null) {
        const active = yield* repository.listActiveAgentRunsForTask({ id: task.id });
        const blocked = active.find((item) => item.id === released && item.triggerRunId === null);
        if (blocked) {
          // A follow-up cannot use broader modes than the run that reported the blocker.
          const shell = yield* threads
            .getThreadShell(blocked.threadId)
            .pipe(Effect.orElseSucceed(() => null));
          const agents = yield* repository.listAllAgents({ allowedInProject: task.projectId });
          const next = agents.find(
            (agent) =>
              agent.startRunStatuses.includes("blocked") &&
              shell !== null &&
              broaderRunMode(agentRunModes(agent.config), shell) === null &&
              !active.some((running) => running.agentId === agent.id) &&
              startsForTask(agent, task, Number.POSITIVE_INFINITY),
          );
          if (next)
            return yield* new TaskWriteRefused({
              reason: `Releasing a blocked run starts '${next.name}'. ${groupRule}`,
            });
        }
      }
      yield* repository.narrowStartCeiling({ id: task.id, ceiling: startCeiling });
    }
    yield* refuseGroupStart(before, task, groupRule);
    return {
      before,
      change: {
        task,
        reason: "updated",
        startCeiling,
        releasedRunId: released,
      },
    } satisfies TaskWrite;
  });

  /**
   * Stores a new task. An id that is taken updates its task instead, under the same checks and
   * keeping what the call leaves out, unless another thread's run is working on it.
   */
  const createTask = Effect.fn("TaskToolService.createTask")(function* (
    item: TaskToolCreateItem,
    task: PersistTaskInput,
    caller: TaskCaller,
  ) {
    const { actor, groupRule, startCeiling } = caller;
    const before = Option.getOrNull(yield* repository.getById({ id: task.id }));
    if (before === null) {
      const saved = yield* repository.upsert({ ...task, actor, startCeiling });
      yield* refuseGroupStart(before, saved, groupRule);
      return {
        before,
        change: { task: saved, reason: "created", startCeiling },
      } satisfies TaskWrite;
    }
    const working = yield* foreignRun(before.id, caller.context);
    if (working !== null)
      return yield* new TaskWriteRefused({
        reason: `Task '${before.id}' already exists, and run ${working.id}, started ${working.startedAt}, is working on it. ${RUN_OPTIONS}`,
      });
    // Repeating a create may update the task, but never changes where it reports.
    return yield* updateTask(
      before,
      {
        ...item,
        id: before.id,
        projectId: task.projectId,
        sourceThreadId: before.sourceThreadId,
        sourceRunId: before.sourceRunId,
      },
      caller,
    );
  });

  /** For a write's reply: the agents it would start if the caller had their modes, or null. */
  const startWarning = Effect.fn("TaskToolService.startWarning")(
    function* (
      context: TaskToolInvocationContext,
      writes: ReadonlyArray<TaskWrite>,
      checkWaiting = false,
    ) {
      const agentsFor = projectAgents();
      const single = checkWaiting ? writes[0]?.change.task : undefined;
      if (single) {
        const waiting = noMatchingAgentReason(
          yield* agentsFor(single.projectId),
          single,
          Date.parse(yield* now),
        );
        if (waiting !== null) return waiting;
      }
      const tasks = writes.flatMap(({ before, change: { task } }) =>
        canStart(before, task) ? [task] : [],
      );
      if (tasks.length === 0) return null;
      const started = new Map<TaskAgentId, TaskAgent>();
      for (const task of tasks)
        for (const agent of yield* startedOn(task, yield* agentsFor(task.projectId)))
          started.set(agent.id, agent);
      const refusals = [...started.values()].flatMap(
        (agent) =>
          runStartRefusal(context, agentRunModes(agent.config), `Starting ${agent.name} on it`) ??
          [],
      );
      return refusals.length === 0 ? null : refusals.join(" ");
    },
    Effect.orElseSucceed(
      () => "Saved. Couldn't check which agents will start. Check the task before retrying.",
    ),
  );

  /**
   * task_create with a tasks list. Every item is checked before anything is
   * written, then all tasks are stored in one transaction in list order, so
   * each goes to the top above the one before it: the first ends lowest, and
   * a queue, which runs from the bottom, takes them in list order. An item
   * refused against its stored task undoes the ones before it. Agents are
   * scheduled per task after the commit, as for single creates.
   */
  const createTasks = Effect.fn("TaskToolService.createTasks")(function* (
    args: Record<string, unknown>,
    context: TaskToolInvocationContext,
  ) {
    const input = yield* decoders.task_create_batch(args);
    const misplaced = Object.keys(args).filter((key) => !TASK_CREATE_BATCH_KEYS.has(key));
    if (misplaced.length > 0)
      return {
        isError: true,
        text: `With tasks, every task's fields go inside its item. Move ${misplaced.join(", ")} into the items. No task was created.`,
      };
    if (input.tasks.length === 0 || input.tasks.length > TASK_CREATE_BATCH_LIMIT)
      return {
        isError: true,
        text: `tasks takes 1 to ${TASK_CREATE_BATCH_LIMIT} tasks; got ${input.tasks.length}. No task was created.`,
      };
    const items: TaskToolCreateItem[] = [];
    const invalidItem = (index: number, reason: string) => {
      const raw = input.tasks[index];
      const title =
        typeof raw === "object" && raw !== null && "title" in raw ? raw.title : undefined;
      return `tasks[${index}]${typeof title === "string" ? ` (${JSON.stringify(title)})` : ""} is invalid: ${reason}`;
    };
    for (const [index, raw] of input.tasks.entries()) {
      if (lacksAudience(raw))
        return {
          isError: true,
          text: `${invalidItem(index, AUDIENCE_REQUIRED)}\nNo task was created.`,
        };
      const item = yield* Effect.result(decoders.task_create_item(raw));
      if (Result.isFailure(item))
        return {
          isError: true,
          text: `${invalidItem(index, item.failure.message)}\nNo task was created.`,
        };
      const invalid =
        groupAssignmentError(context, item.success.audience) ??
        taskKindAudienceError(item.success.kind ?? "task", item.success.audience) ??
        personTaskStatusError(item.success.audience, item.success.status);
      if (invalid !== null)
        return { isError: true, text: `${invalidItem(index, invalid)}\nNo task was created.` };
      items.push(item.success);
    }
    const ids = items.flatMap((item) => (item.id === undefined ? [] : [item.id]));
    const repeated = ids.find((id, index) => ids.indexOf(id) !== index);
    if (repeated !== undefined)
      return {
        isError: true,
        text: `Task id '${repeated}' appears more than once in tasks. No task was created.`,
      };
    const resolution = yield* resolver.resolve({
      args: {
        ...(input.projectId ? { projectId: input.projectId } : {}),
        ...(input.workspaceRoot ? { workspaceRoot: input.workspaceRoot } : {}),
      },
      invocationContext: context,
    });
    // Person tasks without a project go to the Inbox, as in the planner.
    if (!resolution.resolvedProject && items.some((item) => item.audience !== "person"))
      return {
        isError: true,
        text: json({
          error:
            "Couldn't tell which project this belongs to, so no task was created. Name the project, or start from a chat inside it.",
          resolution,
        }),
      };
    if (!resolution.resolvedProject && dryRun(context))
      return { isError: false, text: json({ dryRun: true, project: "Inbox", tasks: items }) };
    const projectId = resolution.resolvedProject
      ? resolution.resolvedProject.project.id
      : yield* inbox.ensure;
    const timestamp = yield* now;
    const tasks: PersistTaskInput[] = [];
    for (const item of items)
      tasks.push(
        newTask(item, {
          id: item.id ?? TaskId.make(yield* randomId("task")),
          projectId,
          timestamp,
          context,
        }),
      );
    if (dryRun(context))
      return {
        isError: false,
        text: json({ dryRun: true, tasks, resolution: compactTaskToolContext(resolution) }),
      };
    const writes = yield* repository.withChangeTransaction(
      Effect.flatMap(taskCaller(context), (caller) =>
        Effect.forEach(items, (item, index) =>
          createTask(item, tasks[index]!, caller).pipe(
            Effect.catchTags({
              TaskWriteRefused: ({ reason }) =>
                Effect.fail(new TaskWriteRefused({ reason: invalidItem(index, reason) })),
            }),
          ),
        ),
      ),
    );
    for (const { change } of writes) yield* taskAgents.scheduleTaskChanged(change);
    yield* recordFirstUse("app.first_task_created", { via: "agent" });
    const warning = yield* startWarning(context, writes);
    // The caller wrote the descriptions; echoing them back would only cost tokens.
    const audiences = [...new Set(writes.map(({ change }) => change.task.audience))];
    return {
      isError: false,
      text: json({
        shownIn: Object.fromEntries(audiences.map((audience) => [audience, SHOWN_IN[audience]])),
        ...(warning === null ? {} : { warning }),
        tasks: writes.map(({ before, change: { task } }) => ({
          id: task.id,
          rank: task.rank,
          title: task.title,
          status: task.status,
          audience: task.audience,
          tags: task.tags,
          notBefore: task.notBefore,
          ...(before === null ? {} : { changed: changedTaskFields(before, task) }),
        })),
      }),
    };
  });

  const call: TaskToolServiceShape["call"] = Effect.fn("TaskToolService.call")(
    function* ({ name, args: rawArgs, context }) {
      const isDryRun = dryRun(context);
      // Not a field of any input: it only picks the reply's shape.
      const { verbose, ...args } = rawArgs;
      const full = verbose === true;
      switch (name) {
        case "task_context": {
          const input = yield* decoders.task_context(args);
          const include = input.include ?? [];
          const resolution = yield* resolver.resolve({ args: input, invocationContext: context });
          // The task's target project, which may differ from the chat's.
          const project = resolution.resolvedProject?.project;
          const guidance = composeTaskPromptSettings(
            yield* promptSettings.get,
            project === undefined
              ? null
              : {
                  title: project.title,
                  settings: (yield* promptSettings.getProject(project.id)).settings,
                },
          );
          return {
            isError: false,
            text: json({
              ...compactTaskToolContext(resolution, include),
              ...(project === undefined ? {} : yield* projectAgentQueues(repository, project.id)),
              // Creating tasks is the common case; the other texts come on request.
              promptGuidance: {
                taskCreation:
                  context.threadId !== undefined && isGroupThread(context.threadId)
                    ? `${GROUP_ASSIGNMENT}\n${guidance.taskCreation}`
                    : guidance.taskCreation,
                ...(include.includes("agentCreation")
                  ? { agentCreation: guidance.agentCreation, taskExecution: guidance.taskExecution }
                  : {}),
                ...(include.includes("automationCreation")
                  ? { automationCreation: guidance.automationCreation }
                  : {}),
              },
              promptGuidanceEditing: PROMPT_GUIDANCE_EDITING,
              promptGuidanceScheduling: PROMPT_GUIDANCE_SCHEDULING,
              triggerRules: TASK_TRIGGER_RULES,
            }),
          };
        }
        case "task_get": {
          const input = yield* decoders.task_get(args);
          const task = yield* repository.getById(input);
          return Option.isSome(task)
            ? { isError: false, text: json({ task: task.value }) }
            : { isError: true, text: `Task '${input.id}' was not found.` };
        }
        case "task_search": {
          const input = yield* decoders.task_search(args);
          // Agents look for their own queue: person tasks only when asked for.
          // Routines are person tasks, so asking for them searches every audience.
          const audience =
            input.audience ?? (input.kind === undefined || input.kind === "task" ? "agent" : "all");
          return {
            isError: false,
            text: json({ tasks: yield* repository.search({ ...input, audience }) }),
          };
        }
        case "task_create": {
          if (args.tasks !== undefined) return yield* createTasks(args, context);
          if (lacksAudience(args))
            return { isError: true, text: `${AUDIENCE_REQUIRED} No task was created.` };
          const input = yield* decoders.task_create(args);
          const invalid =
            groupAssignmentError(context, input.audience) ??
            taskKindAudienceError(input.kind ?? "task", input.audience) ??
            personTaskStatusError(input.audience, input.status);
          if (invalid !== null) return { isError: true, text: `${invalid} No task was created.` };
          const resolution = yield* resolver.resolve({
            args: {
              ...(input.projectId ? { projectId: input.projectId } : {}),
              ...(input.workspaceRoot ? { workspaceRoot: input.workspaceRoot } : {}),
            },
            invocationContext: context,
          });
          if (!resolution.resolvedProject) {
            // A person task without a project goes to the Inbox, as in the planner.
            if (input.audience !== "person")
              return {
                isError: true,
                text: json({
                  error:
                    "Couldn't tell which project this belongs to. Name the project, or start from a chat inside it.",
                  resolution,
                }),
              };
            if (isDryRun)
              return { isError: false, text: json({ dryRun: true, project: "Inbox", input }) };
          }
          const task = newTask(input, {
            id: input.id ?? TaskId.make(yield* randomId("task")),
            projectId: resolution.resolvedProject
              ? resolution.resolvedProject.project.id
              : yield* inbox.ensure,
            timestamp: yield* now,
            context,
          });
          if (isDryRun)
            return {
              isError: false,
              text: json({
                dryRun: true,
                ...(full ? { task } : shortTaskReply(task)),
                resolution: compactTaskToolContext(resolution),
              }),
            };
          const write = yield* repository.withChangeTransaction(
            Effect.flatMap(taskCaller(context), (caller) => createTask(input, task, caller)),
          );
          yield* taskAgents.scheduleTaskChanged(write.change);
          yield* recordFirstUse("app.first_task_created", { via: "agent" });
          const saved = write.change.task;
          const waiting = yield* startWarning(context, [write], true);
          const changed =
            write.before === null ? undefined : changedTaskFields(write.before, saved);
          return {
            isError: false,
            text: json({
              audience: saved.audience,
              shownIn: SHOWN_IN[saved.audience],
              ...(waiting === null ? {} : { warning: waiting }),
              ...(full ? { task: saved } : shortTaskReply(saved, changed)),
            }),
          };
        }
        case "task_update": {
          const input = yield* decoders.task_update(args);
          if (isDryRun) {
            const existing = yield* repository.getById({ id: input.id });
            if (Option.isNone(existing))
              return { isError: true, text: `Task '${input.id}' was not found.` };
            const task = patchTask(existing.value, input, yield* now);
            return {
              isError: false,
              text: json({
                dryRun: true,
                ...(full
                  ? { task }
                  : shortTaskReply(task, changedTaskFields(existing.value, task))),
              }),
            };
          }
          const write = yield* repository.withChangeTransaction(
            Effect.gen(function* () {
              const before = Option.getOrNull(yield* repository.getById({ id: input.id }));
              return before === null
                ? null
                : yield* updateTask(before, input, yield* taskCaller(context));
            }),
          );
          if (write === null) return { isError: true, text: `Task '${input.id}' was not found.` };
          yield* taskAgents.scheduleTaskChanged(write.change);
          const { task } = write.change;
          const warning = yield* startWarning(context, [write]);
          return {
            isError: false,
            text: json({
              ...(warning === null ? {} : { warning }),
              ...(full ? { task } : shortTaskReply(task, changedTaskFields(write.before, task))),
            }),
          };
        }
        case "task_reorder": {
          const input = yield* decoders.task_reorder(args);
          const existing = yield* repository.getById({ id: input.id });
          if (Option.isNone(existing))
            return { isError: true, text: `Task '${input.id}' was not found.` };
          if (isDryRun)
            return {
              isError: false,
              text: json({
                dryRun: true,
                task: full ? existing.value : shortTaskReply(existing.value, []).task,
                reorder: input,
              }),
            };
          const reordered = yield* repository.reorder(input);
          return {
            isError: false,
            text: json(
              full
                ? { task: reordered }
                : shortTaskReply(reordered, changedTaskFields(existing.value, reordered)),
            ),
          };
        }
        case "task_delete": {
          const input = yield* decoders.task_delete(args);
          const existing = yield* repository.getById(input);
          if (Option.isNone(existing))
            return { isError: true, text: `Task '${input.id}' was not found.` };
          if (isDryRun)
            return {
              isError: false,
              text: json({ dryRun: true, deleted: true, task: existing.value }),
            };
          yield* repository.deleteTask(input);
          yield* taskAgents.scheduleTaskChanged({ task: existing.value, reason: "deleted" });
          return { isError: false, text: json({ deleted: true, id: input.id }) };
        }
        case "task_event_append": {
          const input = yield* decoders.task_event_append(args);
          if (Option.isNone(yield* repository.getById({ id: input.taskId })))
            return { isError: true, text: `Task '${input.taskId}' was not found.` };
          const event = {
            id: input.id ?? TaskEventId.make(yield* randomId("task-event")),
            taskId: input.taskId,
            kind: input.kind,
            payload: input.payload ?? null,
            createdAt: yield* now,
          };
          return isDryRun
            ? { isError: false, text: json({ dryRun: true, event }) }
            : { isError: false, text: json({ event: yield* repository.appendEvent(event) }) };
        }
        case "task_archive":
        case "task_unarchive": {
          const input = yield* name === "task_archive"
            ? decoders.task_archive(args)
            : decoders.task_unarchive(args);
          const archived = name === "task_archive";
          const caller = yield* taskCaller(context);
          if (isDryRun) {
            const refusals = archived
              ? new Map<TaskId, string>()
              : yield* unarchiveRefusals(input.ids, caller);
            const results = [];
            for (const id of input.ids) {
              const refusal = refusals.get(id);
              if (refusal !== undefined) {
                results.push({ id, outcome: "refused", reason: refusal });
                continue;
              }
              const task = Option.getOrNull(yield* repository.getById({ id }));
              results.push({
                id,
                outcome:
                  task === null
                    ? "not-found"
                    : (task.archivedAt !== null) === archived
                      ? archived
                        ? "already-archived"
                        : "not-archived"
                      : archived
                        ? "archived"
                        : "unarchived",
              });
            }
            return { isError: false, text: json({ dryRun: true, results }) };
          }
          const { actor, startCeiling } = caller;
          const changed = yield* setTasksArchived(
            { repository, agents: taskAgents },
            {
              ids: input.ids,
              archived,
              reason: input.reason,
              actor,
              ...(archived
                ? {}
                : {
                    startCeiling,
                    refusals: (ids: ReadonlyArray<TaskId>) => unarchiveRefusals(ids, caller),
                  }),
            },
          );
          return { isError: false, text: json(changed) };
        }
        case "task_schedule_get": {
          const input = yield* decoders.task_schedule_get(args);
          if (input.taskId !== undefined) {
            if (input.from !== undefined || input.to !== undefined)
              return { isError: true, text: "Pass either taskId or from and to, not both." };
            if (Option.isNone(yield* repository.getById({ id: input.taskId })))
              return { isError: true, text: `Task '${input.taskId}' was not found.` };
            return {
              isError: false,
              text: json(
                yield* schedule.forTask({
                  taskId: input.taskId,
                  ...(input.limit !== undefined ? { limit: input.limit } : {}),
                  ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
                }),
              ),
            };
          }
          if (input.from === undefined || input.to === undefined)
            return { isError: true, text: "Pass from and to, or taskId." };
          const range = yield* schedule.range({ from: input.from, to: input.to });
          return {
            isError: false,
            // The tasks' identity and state only: their descriptions are for task_get.
            text: json({
              entries: range.entries,
              tasks: range.tasks.map(
                ({ id, title, status, audience, projectId, tags, archivedAt }) => ({
                  id,
                  title,
                  status,
                  audience,
                  projectId,
                  tags,
                  archivedAt,
                }),
              ),
            }),
          };
        }
        // Schedule writes are not gated by run like the instructions: scheduling
        // for the user is work a task may ask for. Read-only modes dry-run them.
        case "task_schedule_add": {
          const input = yield* decoders.task_schedule_add(args);
          if (isDryRun) return { isError: false, text: json({ dryRun: true, input }) };
          return { isError: false, text: json(yield* schedule.add(input)) };
        }
        case "task_schedule_update": {
          const input = yield* decoders.task_schedule_update(args);
          if (isDryRun) return { isError: false, text: json({ dryRun: true, input }) };
          return { isError: false, text: json(yield* schedule.update(input)) };
        }
        case "task_schedule_move": {
          const input = yield* decoders.task_schedule_move(args);
          if (isDryRun) return { isError: false, text: json({ dryRun: true, input }) };
          return { isError: false, text: json(yield* schedule.move(input)) };
        }
        case "task_schedule_delete": {
          const input = yield* decoders.task_schedule_delete(args);
          if (isDryRun) return { isError: false, text: json({ dryRun: true, input }) };
          return {
            isError: false,
            text: json({ deleted: (yield* schedule.remove(input)).entries }),
          };
        }
        case "agent_get": {
          const input = yield* decoders.agent_get(args);
          const agent = yield* repository.getAgentById({ id: input.id });
          if (Option.isNone(agent))
            return { isError: true, text: `Agent '${input.id}' was not found.` };
          if (agent.value.archivedAt !== null && input.includeArchived !== true)
            return {
              isError: true,
              text: `Agent '${input.id}' is archived. Pass includeArchived: true to read it.`,
            };
          return { isError: false, text: json({ agent: agent.value }) };
        }
        case "agent_search": {
          return {
            isError: false,
            text: json({
              agents: yield* repository.searchAgents(yield* decoders.agent_search(args)),
            }),
          };
        }
        case "agent_create": {
          const input = yield* decoders.agent_create(args);
          const taken =
            input.id === undefined
              ? null
              : Option.getOrNull(yield* repository.getAgentById({ id: input.id }));
          if (taken !== null) return { isError: true, text: yield* agentExistsRefusal(taken) };
          const explicitProject = Object.prototype.hasOwnProperty.call(input, "projectId");
          const explicitModelSelection = input.modelSelection ?? input.config?.modelSelection;
          const resolution = yield* resolver.resolve({
            args: {
              ...(input.projectId ? { projectId: input.projectId } : {}),
              ...(input.workspaceRoot ? { workspaceRoot: input.workspaceRoot } : {}),
              ...(explicitModelSelection ? { modelSelection: explicitModelSelection } : {}),
              ...(input.modelAlias ? { modelAlias: input.modelAlias } : {}),
            },
            invocationContext: context,
          });
          const modelDecision = resolveAgentCreateModelDecision(
            input,
            resolution.resolvedModel?.modelSelection,
          );
          if (!modelDecision.ok) {
            return {
              isError: true,
              text: json({
                error:
                  modelDecision.reason === "missing-explicit-selection"
                    ? "Agent creation requires an explicit model decision. Pass modelSelection, config.modelSelection, or modelAlias (use modelAlias: 'project' to intentionally select the project default)."
                    : "Unable to resolve the explicit agent model selection or alias.",
                resolution,
              }),
            };
          }
          const projectId = explicitProject
            ? (input.projectId ?? null)
            : resolution.resolvedProject?.project.id;
          if (projectId === undefined) {
            return {
              isError: true,
              text: json({
                error:
                  "Couldn't tell which project this agent belongs to. Name the project, or start from a chat inside it.",
                resolution,
              }),
            };
          }
          const model = modelDecision.modelSelection;
          const timestamp = yield* now;
          const agent: TaskAgent = {
            id: input.id ?? TaskAgentId.make(yield* randomId("task-agent")),
            projectId,
            name: input.name,
            enabled: input.enabled ?? true,
            startStatuses: input.startStatuses ?? [],
            startTags: input.startTags ?? [],
            startRunStatuses: input.startRunStatuses ?? [],
            config: buildAgentConfig({ name: input.name, modelSelection: model, patch: input }),
            createdAt: timestamp,
            updatedAt: timestamp,
            archivedAt: null,
          };
          if (isDryRun)
            return {
              isError: false,
              text: json({
                dryRun: true,
                ...(full ? { agent } : shortAgentReply(agent)),
                resolution: compactTaskToolContext(resolution),
              }),
            };
          // An enabled agent starts runs on every matching task right away.
          const createRefusal = agent.enabled
            ? runStartRefusal(context, agentRunModes(agent.config), "Creating an enabled agent")
            : null;
          if (createRefusal !== null) return { isError: true, text: createRefusal };
          const { created, agent: saved } = yield* repository.insertAgent(agent);
          if (!created) return { isError: true, text: yield* agentExistsRefusal(saved) };
          yield* taskAgents.scheduleAgentChanged({ agent: saved, reason: "upserted" });
          yield* recordFirstUse("app.first_agent_created", { via: "agent" });
          return {
            isError: false,
            text: json({
              ...(full ? { agent: saved } : shortAgentReply(saved)),
              resolution: compactTaskToolContext(resolution),
            }),
          };
        }
        case "agent_update": {
          const input = yield* decoders.agent_update(args);
          const existing = yield* repository.getAgentById({ id: input.id });
          if (Option.isNone(existing))
            return { isError: true, text: `Agent '${input.id}' was not found.` };
          const existingBot = (yield* bots.list).find(
            (item) => item.agent.id === existing.value.id,
          );
          if (existingBot !== undefined) {
            const writeRefusal = yield* botWriteAccess("agent_update", context);
            if (writeRefusal !== null) return { isError: true, text: writeRefusal };
          }
          const { startTags } = existing.value;
          if (input.archived === true && existingBot !== undefined)
            return {
              isError: true,
              text: `Agent '${input.id}' is the bot ${existingBot.agent.name}. Archive it with bot_update and archived: true.`,
            };
          if (
            existingBot !== undefined &&
            (input.startTags !== undefined ||
              input.startStatuses !== undefined ||
              input.startRunStatuses !== undefined ||
              input.projectId !== undefined ||
              input.workspaceRoot !== undefined)
          )
            return {
              isError: true,
              text: "A bot uses its own task triggers and project settings. Use bot_update to change its project.",
            };
          // A bot agent without its bot shows in no list, so it could never be unarchived.
          if (
            input.archived === true &&
            startTags.length === 1 &&
            startTags[0] === `bot:${input.id}`
          )
            return {
              isError: true,
              text: `Agent '${input.id}' belongs to a bot and can't be archived. Remove the bot in the app instead.`,
            };
          const explicitProject = Object.prototype.hasOwnProperty.call(input, "projectId");
          const needsResolution =
            input.workspaceRoot !== undefined ||
            input.modelSelection !== undefined ||
            input.modelAlias !== undefined ||
            (explicitProject && input.projectId !== null);
          const resolution = needsResolution
            ? yield* resolver.resolve({
                args: {
                  ...(input.projectId ? { projectId: input.projectId } : {}),
                  ...(input.workspaceRoot ? { workspaceRoot: input.workspaceRoot } : {}),
                  ...(input.modelSelection ? { modelSelection: input.modelSelection } : {}),
                  ...(input.modelAlias ? { modelAlias: input.modelAlias } : {}),
                },
                invocationContext: context,
              })
            : null;
          const projectId = explicitProject
            ? (input.projectId ?? null)
            : input.workspaceRoot
              ? resolution?.resolvedProject?.project.id
              : existing.value.projectId;
          if (projectId === undefined)
            return {
              isError: true,
              text: json({
                error:
                  "Couldn't tell which project this agent belongs to. Name the project, or start from a chat inside it.",
                resolution,
              }),
            };
          const name = input.name ?? existing.value.name;
          const model = resolveAgentUpdateModelSelection(
            input,
            existing.value.config.modelSelection,
            resolution?.resolvedModel?.modelSelection,
          );
          if (model === undefined)
            return {
              isError: true,
              text: json({
                error: "Unable to resolve the explicit agent model selection or alias.",
                resolution,
              }),
            };
          const timestamp = yield* now;
          const agent: TaskAgent = {
            ...existing.value,
            projectId,
            name,
            ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
            ...(input.startStatuses !== undefined ? { startStatuses: input.startStatuses } : {}),
            ...(input.startTags !== undefined ? { startTags: input.startTags } : {}),
            ...(input.startRunStatuses !== undefined
              ? { startRunStatuses: input.startRunStatuses }
              : {}),
            ...(hasAgentConfigPatch(input)
              ? {
                  config: buildAgentConfig({
                    name,
                    existing: existing.value.config,
                    modelSelection: model,
                    patch: input,
                  }),
                }
              : {}),
            updatedAt: timestamp,
            archivedAt: nextAgentArchivedAt(existing.value.archivedAt, input.archived, timestamp),
          };
          if (isDryRun)
            return {
              isError: false,
              text: json({
                dryRun: true,
                ...(full
                  ? { agent }
                  : shortAgentReply(agent, changedAgentFields(existing.value, agent))),
                resolution: resolution && compactTaskToolContext(resolution),
              }),
            };
          // Any edit of an enabled, unarchived agent lets it run again on its matching
          // tasks (see runsAgain); disabling or archiving it starts nothing. A bot's permanent
          // chat stays callable regardless of enabled, so bots always enforce the mode ceiling.
          const updateRefusal =
            existingBot !== undefined
              ? yield* botEditRefusal(context, existingBot, existing.value.config, agent.config)
              : agentWorks(agent)
                ? runStartRefusal(context, agentRunModes(agent.config), "Changing an enabled agent")
                : null;
          if (updateRefusal !== null) return { isError: true, text: updateRefusal };
          const saved = yield* repository.upsertAgent(agent);
          yield* taskAgents.scheduleAgentChanged({ agent: saved, reason: "upserted" });
          if (saved.name !== existing.value.name) yield* bots.nameChat(saved.id);
          return {
            isError: false,
            text: json({
              ...(full
                ? { agent: saved }
                : shortAgentReply(saved, changedAgentFields(existing.value, saved))),
              resolution: resolution && compactTaskToolContext(resolution),
            }),
          };
        }
        case "agent_delete": {
          const input = yield* decoders.agent_delete(args);
          const existing = yield* repository.getAgentById(input);
          if (Option.isNone(existing))
            return { isError: true, text: `Agent '${input.id}' was not found.` };
          // Deleting a bot's agent would silently take its memory too; the person decides.
          const bot = yield* bots.removal(existing.value.id);
          if (bot !== null)
            return {
              isError: true,
              text: `${bot.name} is a bot. Deleting it also deletes its ${bot.memories} ${bot.memories === 1 ? "memory" : "memories"}, and its chat becomes a normal chat. Ask the user to remove it in the bot's settings if they want that.`,
            };
          if (isDryRun)
            return {
              isError: false,
              text: json({ dryRun: true, deleted: true, agent: existing.value }),
            };
          yield* repository.deleteAgent(input);
          yield* taskAgents.scheduleAgentChanged({ agent: existing.value, reason: "deleted" });
          return { isError: false, text: json({ deleted: true, id: input.id }) };
        }
        case "bot_create": {
          const input = yield* decoders.bot_create(args);
          const writeRefusal = yield* botWriteAccess("bot_create", context);
          if (writeRefusal !== null) return { isError: true, text: writeRefusal };
          if (input.id !== undefined && (yield* bots.removal(input.id)) !== null)
            return { isError: true, text: botExistsRefusal(input.id) };
          const resolution = yield* resolver.resolve({
            args: {
              ...(input.projectId ? { projectId: input.projectId } : {}),
              ...(input.workspaceRoot ? { workspaceRoot: input.workspaceRoot } : {}),
              ...(input.modelSelection ? { modelSelection: input.modelSelection } : {}),
              ...(input.modelAlias ? { modelAlias: input.modelAlias } : {}),
            },
            invocationContext: context,
          });
          const modelDecision = resolveAgentCreateModelDecision(
            input,
            resolution.resolvedModel?.modelSelection,
          );
          if (!modelDecision.ok)
            return {
              isError: true,
              text: json({
                error:
                  modelDecision.reason === "missing-explicit-selection"
                    ? "Bot creation requires an explicit model decision. Pass modelSelection or modelAlias (use modelAlias: 'project' to intentionally select the project default)."
                    : "Unable to resolve the explicit bot model selection or alias.",
                resolution,
              }),
            };
          const projectId = input.projectId ?? resolution.resolvedProject?.project.id;
          if (projectId === undefined)
            return {
              isError: true,
              text: json({
                error:
                  "Couldn't tell which project this bot works in. Name the project, or start from a chat inside it.",
                resolution,
              }),
            };
          const bot: BotWriteInput = {
            id: input.id ?? TaskAgentId.make(`bot:${yield* crypto.uuidV4()}`),
            projectId,
            allowedProjectIds: [projectId],
            name: input.name,
            config: buildAgentConfig({
              name: input.name,
              modelSelection: modelDecision.modelSelection,
              patch: input,
            }),
            ...(input.appearance !== undefined ? { appearance: input.appearance } : {}),
            ...(input.memoryMode !== undefined ? { memoryMode: input.memoryMode } : {}),
          };
          if (isDryRun) return { isError: false, text: json({ dryRun: true, bot }) };
          // The bot's own tag starts it on tasks right away, as an enabled agent's would.
          const refusal = runStartRefusal(context, agentRunModes(bot.config), "Creating a bot");
          if (refusal !== null) return { isError: true, text: refusal };
          return { isError: false, text: json({ bot: yield* bots.create(bot) }) };
        }
        case "bot_update": {
          const input = yield* decoders.bot_update(args);
          const writeRefusal = yield* botWriteAccess("bot_update", context);
          if (writeRefusal !== null) return { isError: true, text: writeRefusal };
          const existing = (yield* bots.list).find((item) => item.agent.id === input.id);
          if (existing === undefined) return { isError: true, text: yield* notABot(input.id) };
          const resolution =
            input.workspaceRoot !== undefined ||
            input.modelSelection !== undefined ||
            input.modelAlias !== undefined
              ? yield* resolver.resolve({
                  args: {
                    ...(input.projectId ? { projectId: input.projectId } : {}),
                    ...(input.workspaceRoot ? { workspaceRoot: input.workspaceRoot } : {}),
                    ...(input.modelSelection ? { modelSelection: input.modelSelection } : {}),
                    ...(input.modelAlias ? { modelAlias: input.modelAlias } : {}),
                  },
                  invocationContext: context,
                })
              : null;
          const projectId =
            input.projectId ??
            (input.workspaceRoot ? resolution?.resolvedProject?.project.id : existing.projectId);
          if (projectId === undefined)
            return {
              isError: true,
              text: json({
                error:
                  "Couldn't tell which project this bot works in. Name the project, or start from a chat inside it.",
                resolution,
              }),
            };
          const model = resolveAgentUpdateModelSelection(
            input,
            existing.agent.config.modelSelection,
            resolution?.resolvedModel?.modelSelection,
          );
          if (model === undefined)
            return {
              isError: true,
              text: json({
                error: "Unable to resolve the explicit bot model selection or alias.",
                resolution,
              }),
            };
          const name = input.name ?? existing.agent.name;
          const bot: BotWriteInput = {
            id: existing.agent.id,
            projectId,
            allowedProjectIds: [projectId],
            name,
            config: hasAgentConfigPatch(input)
              ? buildAgentConfig({
                  name,
                  existing: existing.agent.config,
                  modelSelection: model,
                  patch: input,
                })
              : existing.agent.config,
            ...(input.appearance !== undefined ? { appearance: input.appearance } : {}),
            ...(input.memoryMode !== undefined ? { memoryMode: input.memoryMode } : {}),
          };
          if (isDryRun)
            return {
              isError: false,
              text: json({
                dryRun: true,
                bot,
                ...(input.archived === undefined ? {} : { archived: input.archived }),
              }),
            };
          const refusal = yield* botEditRefusal(
            context,
            existing,
            existing.agent.config,
            bot.config,
          );
          if (refusal !== null) return { isError: true, text: refusal };
          const saved = yield* bots.save(bot);
          return {
            isError: false,
            text: json({
              bot:
                input.archived === undefined
                  ? saved
                  : yield* bots.setArchived(saved.agent.id, input.archived),
            }),
          };
        }
        case "agent_run_get": {
          const input = yield* decoders.agent_run_get(args);
          const run = yield* repository.getAgentRunById(input);
          return Option.isSome(run)
            ? { isError: false, text: json({ run: run.value }) }
            : { isError: true, text: `Agent run '${input.id}' was not found.` };
        }
        case "agent_run_search": {
          return {
            isError: false,
            text: json({
              runs: yield* repository.searchAgentRuns(yield* decoders.agent_run_search(args)),
            }),
          };
        }
        case "agent_run_transcript": {
          const input = yield* decoders.agent_run_transcript(args);
          if ((input.runId === undefined) === (input.threadId === undefined))
            return { isError: true, text: "Pass exactly one of runId or threadId." };
          const run = input.runId
            ? yield* repository.getAgentRunById({ id: input.runId })
            : input.threadId
              ? yield* repository.findLatestAgentRunByThreadId({ threadId: input.threadId })
              : Option.none<TaskAgentRun>();
          if (Option.isNone(run))
            return {
              isError: true,
              text:
                input.runId !== undefined
                  ? `Agent run '${input.runId}' was not found.`
                  : `Thread '${input.threadId}' does not belong to a task-agent run.`,
            };
          const thread = yield* threads
            .getThreadRecords(run.value.threadId, ["messages", "turnItems", "runs"])
            .pipe(Effect.option);
          return Option.isSome(thread)
            ? {
                isError: false,
                text: json(buildAgentRunTranscript(run.value, thread.value, input)),
              }
            : {
                isError: true,
                text: json({
                  error: `Thread '${run.value.threadId}' was not found.`,
                  run: run.value,
                }),
              };
        }
        case "agent_run_stop": {
          const input = yield* decoders.agent_run_stop(args);
          const existing = yield* repository.getAgentRunById(input);
          if (Option.isNone(existing))
            return { isError: true, text: `Agent run '${input.id}' was not found.` };
          if (existing.value.completedAt !== null)
            return {
              isError: true,
              text: json({ error: "The run has already ended.", run: existing.value }),
            };
          if (isDryRun)
            return { isError: false, text: json({ dryRun: true, run: existing.value }) };
          const run = yield* taskAgents.stopRun(input);
          return { isError: false, text: json({ run: Option.getOrNull(run) }) };
        }
        case "agent_run_message": {
          const input = yield* decoders.agent_run_message(args);
          if (isDryRun) {
            const existing = yield* repository.getAgentRunById({ id: input.runId });
            return Option.isSome(existing)
              ? {
                  isError: false,
                  text: json({ dryRun: true, run: existing.value, text: input.text }),
                }
              : { isError: true, text: `Agent run '${input.runId}' was not found.` };
          }
          const target = yield* repository.getAgentRunById({ id: input.runId });
          if (Option.isNone(target))
            return { isError: true, text: `Agent run '${input.runId}' was not found.` };
          // The message runs in the run's thread, in that thread's modes.
          const targetThread = yield* threads
            .getThreadShell(target.value.threadId)
            .pipe(Effect.orElseSucceed(() => null));
          const messageRefusal = runStartRefusal(
            context,
            // A missing thread is refused by messageRun; until then, fail closed.
            targetThread ?? { runtimeMode: "full-access", interactionMode: "default" },
            "Messaging an agent run",
          );
          if (messageRefusal !== null) return { isError: true, text: messageRefusal };
          const result = yield* taskAgents.messageRun({ id: input.runId, text: input.text });
          return result.ok
            ? {
                isError: false,
                text: json({
                  run: result.run,
                  continued: result.continued,
                  ...(result.continued ? { continuesRunId: input.runId } : {}),
                }),
              }
            : {
                isError: true,
                text: json({
                  error: result.error,
                  ...(result.activeRunId !== undefined ? { activeRunId: result.activeRunId } : {}),
                }),
              };
        }
        case "automation_get": {
          const input = yield* decoders.automation_get(args);
          const automation = yield* repository.getAutomationById(input);
          return Option.isSome(automation)
            ? { isError: false, text: json({ automation: automation.value }) }
            : { isError: true, text: `Automation '${input.id}' was not found.` };
        }
        case "automation_search": {
          return {
            isError: false,
            text: json({
              automations: yield* repository.searchAutomations(
                yield* decoders.automation_search(args),
              ),
            }),
          };
        }
        case "automation_create": {
          const input = yield* decoders.automation_create(args);
          const resolution = yield* resolver.resolve({
            args: {
              ...(input.projectId ? { projectId: input.projectId } : {}),
              ...(input.workspaceRoot ? { workspaceRoot: input.workspaceRoot } : {}),
            },
            invocationContext: context,
          });
          if (!resolution.resolvedProject)
            return {
              isError: true,
              text: json({
                error:
                  "Couldn't tell which project this belongs to. Name the project, or start from a chat inside it.",
                resolution,
              }),
            };
          const projectId = resolution.resolvedProject.project.id;
          const schedule = {
            cron: input.cron,
            timezone: input.timezone ?? DEFAULT_AUTOMATION_TIMEZONE,
          };
          const parsed = parseAutomationCron(schedule);
          if (Result.isFailure(parsed)) return { isError: true, text: parsed.failure };
          const drafts = yield* repository.countAutomationDrafts({ projectId });
          if (drafts >= AUTOMATION_DRAFT_LIMIT_PER_PROJECT)
            return {
              isError: true,
              text: `This project already has ${drafts} automation drafts awaiting review. Ask the user to review or delete some before proposing more.`,
            };
          const timestamp = yield* now;
          const automation: TaskAutomation = {
            id: TaskAutomationId.make(yield* randomId("task-automation")),
            projectId,
            name: input.name,
            // Not derived from input: tools cannot arm an automation.
            status: "draft",
            schedule,
            template: normalizeAutomationTemplate(input.template),
            catchUpPolicy: input.catchUpPolicy ?? DEFAULT_AUTOMATION_CATCH_UP_POLICY,
            skipIfOpen: input.skipIfOpen ?? true,
            createdBy: "agent",
            sourceThreadId: context.threadId ?? null,
            nextRunAt: null,
            lastFiredAt: null,
            lastFiredSlot: null,
            lastTaskId: null,
            lastError: null,
            failureCount: 0,
            createdAt: timestamp,
            updatedAt: timestamp,
          };
          if (isDryRun)
            return {
              isError: false,
              text: json({
                dryRun: true,
                automation,
                resolution: compactTaskToolContext(resolution),
              }),
            };
          // A plain insert, not an upsert: the tool path must never be able to
          // write over an automation a person has already reviewed.
          const saved = yield* repository.insertAutomation(automation);
          yield* recordFirstUse("app.first_automation_created", { via: "agent" });
          return {
            isError: false,
            text: json({
              automation: saved,
              review:
                "Saved as a draft. It will not run until the user enables it in the Automations tab.",
            }),
          };
        }
        case "automation_update": {
          const input = yield* decoders.automation_update(args);
          const existing = yield* repository.getAutomationById({ id: input.id });
          if (Option.isNone(existing))
            return { isError: true, text: `Automation '${input.id}' was not found.` };
          const refusal = automationToolWriteRefusal(existing.value);
          if (refusal) return { isError: true, text: refusal };
          const schedule = {
            cron: input.cron ?? existing.value.schedule.cron,
            timezone: input.timezone ?? existing.value.schedule.timezone,
          };
          const parsed = parseAutomationCron(schedule);
          if (Result.isFailure(parsed)) return { isError: true, text: parsed.failure };
          const automation: TaskAutomation = {
            ...existing.value,
            ...(input.name !== undefined ? { name: input.name } : {}),
            schedule,
            ...(input.template !== undefined
              ? {
                  template: normalizeAutomationTemplate(input.template, existing.value.template),
                }
              : {}),
            ...(input.catchUpPolicy !== undefined ? { catchUpPolicy: input.catchUpPolicy } : {}),
            ...(input.skipIfOpen !== undefined ? { skipIfOpen: input.skipIfOpen } : {}),
            updatedAt: yield* now,
          };
          if (isDryRun) return { isError: false, text: json({ dryRun: true, automation }) };
          return {
            isError: false,
            text: json({ automation: yield* repository.upsertAutomation(automation) }),
          };
        }
        case "automation_delete": {
          const input = yield* decoders.automation_delete(args);
          const existing = yield* repository.getAutomationById(input);
          if (Option.isNone(existing))
            return { isError: true, text: `Automation '${input.id}' was not found.` };
          const refusal = automationToolWriteRefusal(existing.value);
          if (refusal) return { isError: true, text: refusal };
          if (isDryRun)
            return {
              isError: false,
              text: json({ dryRun: true, deleted: true, automation: existing.value }),
            };
          yield* repository.deleteAutomation(input);
          return { isError: false, text: json({ deleted: true, id: input.id }) };
        }
        case "instructions_get": {
          const input = yield* decoders.instructions_get(args);
          const { project, error } = yield* instructionsProject(input.projectId);
          if (error !== null) return { isError: true, text: error };
          const state = yield* promptSettings.getState;
          if (project !== null) {
            const projectState = yield* promptSettings.getProject(project.id);
            return {
              isError: false,
              text: json({
                project,
                revision: projectState.revision,
                fields: Object.fromEntries(
                  TASK_PROMPT_FIELDS.map((field) => {
                    const text = projectState.settings[field];
                    return [
                      field,
                      {
                        text,
                        length: text.length,
                        use: `${INSTRUCTION_FIELD_USE[field]} ${PROJECT_FIELD_NOTE}`,
                      },
                    ];
                  }),
                ),
                global: {
                  note: "The global texts these are added to, for context. Edit them without projectId.",
                  revision: state.revision,
                  fields: state.settings,
                },
                triggerRules: {
                  editable: false,
                  note: "Server behavior, listed for reference. Not part of the instructions and cannot be edited.",
                  rules: TASK_TRIGGER_RULES,
                },
              }),
            };
          }
          return {
            isError: false,
            text: json({
              revision: state.revision,
              fields: Object.fromEntries(
                INSTRUCTIONS_FIELDS.map((field) => {
                  const text = field === "allChats" ? state.allChats : state.settings[field];
                  return [field, { text, length: text.length, use: INSTRUCTION_FIELD_USE[field] }];
                }),
              ),
              triggerRules: {
                editable: false,
                note: "Server behavior, listed for reference. Not part of the instructions and cannot be edited.",
                rules: TASK_TRIGGER_RULES,
              },
            }),
          };
        }
        case "instructions_update": {
          const input = yield* decoders.instructions_update(args);
          const access = yield* instructionsWriteAccess(name, context);
          if (access.refusal !== null) return { isError: true, text: access.refusal };
          if (input.projectId !== undefined && input.field === "allChats")
            return { isError: true, text: ALL_CHATS_IS_GLOBAL };
          const { project, error } = yield* instructionsProject(input.projectId);
          if (error !== null) return { isError: true, text: error };
          if (
            input.field === "allChats" &&
            input.text.trim().length > CUSTOM_INSTRUCTIONS_MAX_CHARS
          )
            return {
              isError: true,
              text: `allChats is limited to ${CUSTOM_INSTRUCTIONS_MAX_CHARS} characters. Shorten the text.`,
            };
          const result = yield* promptSettings.updateField({
            ...input,
            projectId: project?.id ?? null,
            origin: access.origin,
            dryRun: isDryRun,
          });
          if (!result.ok)
            return {
              isError: true,
              text: json({
                error: `The instructions changed since revision ${input.expectedRevision}. Call instructions_get again, redo your edit on the current text, and retry with the new revision.`,
                currentRevision: result.currentRevision,
              }),
            };
          return {
            isError: false,
            text: json({
              ...(isDryRun ? { dryRun: true } : {}),
              ...(project === null ? {} : { project }),
              revision: result.state.revision,
              ...(result.change === null
                ? { changed: false, note: "The text is already identical; nothing was recorded." }
                : {
                    changed: true,
                    ...(isDryRun ? {} : { changeId: result.change.id }),
                    summary: describeInstructionsChange(
                      input.field,
                      result.change.previousText,
                      result.change.newText,
                    ),
                  }),
            }),
          };
        }
        case "instructions_history": {
          const input = yield* decoders.instructions_history(args);
          if (input.projectId !== undefined && input.field === "allChats")
            return { isError: true, text: ALL_CHATS_IS_GLOBAL };
          const { project, error } = yield* instructionsProject(input.projectId);
          if (error !== null) return { isError: true, text: error };
          const changes = yield* promptSettings.history({
            projectId: project?.id ?? null,
            field: input.field,
            limit: input.limit ?? 20,
          });
          return { isError: false, text: json({ changes: changes.map(instructionsChangeView) }) };
        }
        case "instructions_revert": {
          const input = yield* decoders.instructions_revert(args);
          const access = yield* instructionsWriteAccess(name, context);
          if (access.refusal !== null) return { isError: true, text: access.refusal };
          const { project, error } = yield* instructionsProject(input.projectId);
          if (error !== null) return { isError: true, text: error };
          const result = yield* promptSettings.revert({
            projectId: project?.id ?? null,
            changeId: input.changeId,
            reason: input.reason ?? null,
            origin: access.origin,
            dryRun: isDryRun,
          });
          if (!result.ok)
            return result.reason === "not-found"
              ? {
                  isError: true,
                  text: `Instructions change '${input.changeId}' was not found in ${project === null ? "the global instructions" : `project '${project.id}'`}. Use instructions_history with the same projectId to find change ids.`,
                }
              : {
                  isError: true,
                  text: json({
                    error: `${result.reverted.field} changed after this change, so reverting it would also undo the later changes below. Revert those first, newest first, or edit the field with instructions_update.`,
                    laterChanges: result.laterChanges.map(
                      ({ id, revision, reason, createdAt }) => ({
                        changeId: id,
                        revision,
                        reason,
                        createdAt,
                      }),
                    ),
                  }),
                };
          return {
            isError: false,
            text: json({
              ...(isDryRun ? { dryRun: true } : {}),
              revertedChangeId: result.reverted.id,
              revision: result.state.revision,
              ...(result.change === null
                ? {
                    changed: false,
                    note: "The field already has the text from before this change; nothing was recorded.",
                  }
                : {
                    changed: true,
                    ...(isDryRun ? {} : { changeId: result.change.id }),
                    summary: describeInstructionsChange(
                      result.change.field,
                      result.change.previousText,
                      result.change.newText,
                    ),
                  }),
            }),
          };
        }
        default:
          if (isInstructionUpdateTool(name))
            return yield* callInstructionUpdateTool(
              {
                updates: instructionUpdates,
                repository,
                bots,
                writeRefusal: (tool, caller) =>
                  Effect.map(instructionsWriteAccess(tool, caller), ({ refusal }) => refusal),
                caller: taskCaller,
              },
              { name, args, context, dryRun: isDryRun },
            );
          return { isError: true, text: `Unknown task tool: ${name}` };
      }
    },
    (effect, { name, context }) =>
      effect.pipe(
        Effect.map((result) => (dryRun(context) ? withDryRunNotice(result, context) : result)),
        Effect.catch((cause) =>
          Effect.succeed({
            isError: true,
            // The person reads the first line; the agent also gets the exact reason.
            text: isTaskWriteRefused(cause)
              ? `${cause.reason} ${name === "task_update" ? "The task was not changed." : "No task was created."}`
              : `Couldn't run ${name}, so nothing was changed.${
                  cause instanceof Error && cause.message.trim().length > 0
                    ? `\n\nDetails: ${cause.message}`
                    : ""
                }`,
          }),
        ),
      ),
  );

  return { call } satisfies TaskToolServiceShape;
});

export const TaskToolServiceLive = Layer.effect(TaskToolService, make);
