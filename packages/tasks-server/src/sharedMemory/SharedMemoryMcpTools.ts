import { CommandId, OrchestratorMcpFailure } from "@t3tools/contracts";
import { SharedMemorySlot, TaskError } from "@t3tools/tasks-contracts/v1";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
// oxlint-disable-next-line t3code/no-raw-mcp-registration -- registers visibility & list_changed notifications cleanly
import { McpSchema, McpServer, Tool, Toolkit } from "effect/ai";

import {
  hiddenFromOutsideClients,
  isActiveRun,
  McpInvocationContext,
  McpToolAccess,
  ProjectStoreV2,
  registerToolSearchFilter,
  resultToolkitRegistration,
  ThreadManagementService,
} from "../../../../apps/server/src/extensionApi.ts";
import { isInboundTurn, isMemberThread, turnOrigin } from "../bots/BotTurnOrigin.ts";
import { SharedMemoryService } from "./SharedMemoryService.ts";

const isTaskError = Schema.is(TaskError);

export const SharedMemoryToolkit = Toolkit.make(
  Tool.make("shared_memory_history", {
    description:
      "Inspect the Type 2 version history (valid_from, valid_to, choseOver, reason) of a shared user preference, design taste, workflow/skill, or choice to see how it evolved and what was previously tried or rejected.",
    parameters: Schema.Struct({
      slot: SharedMemorySlot,
      subjectKey: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)),
      scope: Schema.optional(Schema.Literals(["global", "project"])),
    }),
    success: McpSchema.CallToolResult,
    failure: OrchestratorMcpFailure,
  })
    .addDependency(McpInvocationContext)
    .addDependency(ThreadManagementService)
    .annotate(Tool.Readonly, true)
    .annotate(McpSchema.EnabledWhen, hiddenFromOutsideClients),

  Tool.make("shared_memory_search", {
    description:
      "Search the user's shared cross-bot Type 2 memory (design tastes, skills, choices/tradeoffs, likes/dislikes, projects, guardrails). Set includeHistory=true to also search superseded past versions and rejected alternatives.",
    parameters: Schema.Struct({
      query: Schema.optional(Schema.String.check(Schema.isMaxLength(200))),
      slot: Schema.optional(SharedMemorySlot),
      includeHistory: Schema.optional(Schema.Boolean),
      limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 }))),
    }),
    success: McpSchema.CallToolResult,
    failure: OrchestratorMcpFailure,
  })
    .addDependency(McpInvocationContext)
    .addDependency(ThreadManagementService)
    .annotate(Tool.Readonly, true)
    .annotate(McpSchema.EnabledWhen, hiddenFromOutsideClients),

  Tool.make("shared_memory_save", {
    description:
      "Save user facts in this turn for immediate recall by other bots and chats. Use global scope for usernames, accounts, tools, CLIs, preferences, designs, workflows and guardrails. Use project only for project-specific choices. Never store secrets or temporary tasks.",
    parameters: Schema.Struct({
      slot: SharedMemorySlot,
      subjectKey: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)),
      scope: Schema.optional(Schema.Literals(["global", "project"])),
      value: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1_000)),
      choseOver: Schema.optional(Schema.NullOr(Schema.String.check(Schema.isMaxLength(400)))),
      reason: Schema.optional(Schema.NullOr(Schema.String.check(Schema.isMaxLength(600)))),
    }),
    success: McpSchema.CallToolResult,
    failure: OrchestratorMcpFailure,
  })
    .addDependency(McpInvocationContext)
    .addDependency(ThreadManagementService)
    .annotate(McpSchema.EnabledWhen, hiddenFromOutsideClients),
);

const SHARED_MEMORY_TOOLS = new Set([
  "shared_memory_history",
  "shared_memory_search",
  "shared_memory_save",
]);

const toToolResult = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.match({
      onFailure: (cause) =>
        new McpSchema.CallToolResult({
          isError: true,
          content: [
            {
              type: "text",
              text: isTaskError(cause)
                ? cause.message
                : `Shared memory operation failed.${cause instanceof Error ? `\nDetails: ${cause.message}` : ""}`,
            },
          ],
        }),
      onSuccess: (value) =>
        new McpSchema.CallToolResult({
          content: [{ type: "text", text: JSON.stringify(value) }],
        }),
    }),
  );

type Caller = McpInvocationContext["Service"]["thread"];

/** The one check behind both the tool list and every call. A subagent uses its chat's id. */
const callerEligibility = Effect.fn("SharedMemoryMcpTools.callerEligibility")(function* (
  sharedMemory: SharedMemoryService["Service"],
  threads: ThreadManagementService["Service"],
  thread: Caller,
) {
  const denied = { eligible: false, botId: null, readOnly: true };
  if (!thread || thread.subagent || thread.threadId.startsWith("bot-ext:")) return denied;
  const { runs } = yield* threads.getThreadRecords(thread.threadId, ["runs"], {
    runStatuses: ["preparing", "starting", "running", "waiting"],
    includeLatestExecutedRun: true,
  });
  const active = runs.filter(isActiveRun);
  const run = active[0] ?? runs.at(-1);
  if (
    active.length > 1 ||
    (run &&
      (yield* isInboundTurn(threads, {
        threadId: thread.threadId,
        messageId: run.userMessageId,
        run,
      })))
  )
    return denied;
  const origin =
    isMemberThread(thread.threadId) && run ? yield* turnOrigin(threads, run) : undefined;
  return yield* sharedMemory.isThreadEligibleForSharedMemory(thread.threadId, origin);
});

const handlers = McpToolAccess.toLayer(
  SharedMemoryToolkit,
  Effect.gen(function* () {
    const sharedMemory = yield* SharedMemoryService;
    const threads = yield* ThreadManagementService;
    const projects = yield* ProjectStoreV2;
    const caller = Effect.fn("SharedMemoryMcpTools.caller")(function* (write = false) {
      const invocation = yield* McpInvocationContext;
      if (!invocation.thread) {
        return yield* new TaskError({ message: "This tool needs a calling thread." });
      }
      const permission = yield* callerEligibility(sharedMemory, threads, invocation.thread);
      if (!permission.eligible || (write && permission.readOnly)) {
        return yield* new TaskError({ message: "Shared memory is disabled for this thread." });
      }
      const { thread } = yield* threads.getThreadRecords(invocation.thread.threadId, []);
      if ("projectId" in permission && permission.projectId !== thread.projectId)
        return yield* new TaskError({ message: "This conversation changed projects." });
      return { thread, botId: permission.botId };
    });
    return {
      shared_memory_history: McpToolAccess.reads((input) =>
        toToolResult(
          Effect.gen(function* () {
            const { thread } = yield* caller();
            return yield* sharedMemory.history({
              slot: input.slot,
              subjectKey: input.subjectKey,
              projectId: input.scope === "project" ? thread.projectId : null,
            });
          }),
        ),
      ),
      shared_memory_search: McpToolAccess.reads((input) =>
        toToolResult(
          Effect.gen(function* () {
            const { thread } = yield* caller();
            const versions = yield* sharedMemory.search({
              query: input.query,
              slot: input.slot,
              projectId: thread.projectId,
              includeHistory: input.includeHistory,
              limit: input.limit,
            });
            return { versions };
          }),
        ),
      ),
      shared_memory_save: McpToolAccess.writes((input) =>
        toToolResult(
          Effect.gen(function* () {
            const { thread, botId } = yield* caller(true);
            const result = yield* sharedMemory.save(
              {
                slot: input.slot,
                subjectKey: input.subjectKey,
                projectId: input.scope === "project" ? thread.projectId : null,
                value: input.value,
                choseOver: input.choseOver,
                reason: input.reason,
              },
              { owner: "system", sourceBotId: botId, sourceThreadId: thread.id },
            );
            if (result.changed) {
              const { current } = result.item;
              const scope =
                current.projectId === null
                  ? "All projects"
                  : yield* projects.getShell(current.projectId).pipe(
                      Effect.map(
                        Option.match({
                          onNone: () => "This project",
                          onSome: (project) => project.title,
                        }),
                      ),
                      Effect.orElseSucceed(() => "This project"),
                    );
              yield* threads
                .dispatch({
                  type: "thread.notification.record",
                  commandId: CommandId.make(`shared-memory:${current.id}`),
                  threadId: thread.id,
                  notification: {
                    source: { kind: "memory" },
                    outcome: "updated",
                    summary: `Saved to Shared Memory · ${scope}: ${current.value.length > 120 ? current.value.slice(0, 119).toWellFormed() + "…" : current.value}`,
                    ...(current.value.length > 120 && { detail: current.value }),
                  },
                })
                .pipe(
                  Effect.catch((cause) =>
                    Effect.logWarning("Could not display Shared Memory receipt", { cause }),
                  ),
                );
            }
            return result;
          }),
        ),
      ),
    };
  }),
);

const toolShown = (
  sharedMemory: SharedMemoryService["Service"],
  threads: ThreadManagementService["Service"],
) =>
  Effect.fnUntraced(function* (target: string) {
    if (!SHARED_MEMORY_TOOLS.has(target)) return true;
    const scope = yield* Effect.serviceOption(McpInvocationContext);
    return yield* callerEligibility(
      sharedMemory,
      threads,
      Option.getOrUndefined(scope)?.thread,
    ).pipe(
      Effect.map(
        (result) => result.eligible && (!result.readOnly || target !== "shared_memory_save"),
      ),
      Effect.orElseSucceed(() => false),
    );
  });

const SharedMemoryToolVisibility = Layer.mergeAll(
  McpServer.visibility(
    Effect.gen(function* () {
      const shown = toolShown(yield* SharedMemoryService, yield* ThreadManagementService);
      return ({ target }: McpServer.MiddlewareOptions) => shown(target);
    }),
    { global: true },
  ),
  Layer.effectDiscard(
    Effect.gen(function* () {
      yield* registerToolSearchFilter(
        toolShown(yield* SharedMemoryService, yield* ThreadManagementService),
      );
    }),
  ),
  Layer.effectDiscard(
    Effect.gen(function* () {
      const sharedMemory = yield* SharedMemoryService;
      const server = yield* McpServer.McpServer;
      yield* sharedMemory.changes.pipe(
        Stream.filter((event) => event.reason === "settings"),
        Stream.runForEach(() =>
          server.notifications["notifications/tools/list_changed"]({}).pipe(Effect.ignore),
        ),
        Effect.forkScoped,
      );
    }),
  ),
);

export const SharedMemoryMcpToolsLive = Layer.mergeAll(
  resultToolkitRegistration(SharedMemoryToolkit, handlers),
  SharedMemoryToolVisibility,
);
