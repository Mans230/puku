import { OrchestratorMcpFailure } from "@t3tools/contracts";
import { TaskError } from "@t3tools/tasks-contracts/v1";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
// oxlint-disable-next-line t3code/no-raw-mcp-registration -- registers nothing: only hides orchestrator tools and sends tools/list_changed
import { McpSchema, McpServer, Tool, Toolkit } from "effect/ai";

import {
  hiddenFromOutsideClients,
  McpInvocationContext,
  McpToolAccess,
  registerToolCallGate,
  registerToolSearchFilter,
  resultToolkitRegistration,
  ThreadManagementService,
} from "../../../../apps/server/src/extensionApi.ts";
import { PlanOrchestratorService } from "./PlanOrchestratorService.ts";

const isTaskError = Schema.is(TaskError);

export const PlanOrchestratorToolkit = Toolkit.make(
  Tool.make("orchestrator_handoff_plan", {
    description:
      "Hand off your finished, self-contained plan to the paired execution model. Use only when changes or commands are needed. Call this once at the end of a planning or review turn, then immediately end your turn without making edits.",
    parameters: Schema.Struct({
      plan: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64_000)),
      summary: Schema.optional(
        Schema.NullOr(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300))),
      ),
    }),
    success: McpSchema.CallToolResult,
    failure: OrchestratorMcpFailure,
  })
    .addDependency(McpInvocationContext)
    .addDependency(ThreadManagementService)
    .annotate(McpSchema.EnabledWhen, hiddenFromOutsideClients),
  Tool.make("orchestrator_handback", {
    description:
      "Hand control back to the paired planning model during an execution turn with a concise status and verification report. Call this when finished (if review is enabled), when blocked, when a verification fails twice, or when a design decision is needed.",
    parameters: Schema.Struct({
      reason: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(16_000)),
      status: Schema.optional(
        Schema.NullOr(Schema.Literals(["completed", "blocked", "needs_decision"])),
      ),
    }),
    success: McpSchema.CallToolResult,
    failure: OrchestratorMcpFailure,
  })
    .addDependency(McpInvocationContext)
    .addDependency(ThreadManagementService)
    .annotate(McpSchema.EnabledWhen, hiddenFromOutsideClients),
);

const ORCHESTRATOR_TOOLS = new Set(["orchestrator_handoff_plan", "orchestrator_handback"]);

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
                : `Puku couldn't update the orchestrator state.${cause instanceof Error ? `\nDetails: ${cause.message}` : ""}`,
            },
          ],
        }),
      onSuccess: (value) =>
        new McpSchema.CallToolResult({
          content: [{ type: "text", text: JSON.stringify(value) }],
        }),
    }),
  );

const handlers = McpToolAccess.toLayer(
  PlanOrchestratorToolkit,
  Effect.gen(function* () {
    const orchestrator = yield* PlanOrchestratorService;
    return {
      orchestrator_handoff_plan: McpToolAccess.actsAsCaller((input) =>
        toToolResult(
          Effect.gen(function* () {
            const invocation = yield* McpInvocationContext;
            if (!invocation.thread) {
              return yield* new TaskError({ message: "This tool needs a calling thread." });
            }
            return yield* orchestrator.recordHandoffPlan(invocation.thread.threadId, input);
          }),
        ),
      ),
      orchestrator_handback: McpToolAccess.actsAsCaller((input) =>
        toToolResult(
          Effect.gen(function* () {
            const invocation = yield* McpInvocationContext;
            if (!invocation.thread) {
              return yield* new TaskError({ message: "This tool needs a calling thread." });
            }
            return yield* orchestrator.recordHandback(invocation.thread.threadId, input);
          }),
        ),
      ),
    };
  }),
);

const toolShown = (orchestrator: PlanOrchestratorService["Service"]) =>
  // Untraced: runs once per tool on every tools/list request.
  Effect.fnUntraced(function* (target: string) {
    if (!ORCHESTRATOR_TOOLS.has(target)) return true;
    const scope = yield* Effect.serviceOption(McpInvocationContext);
    const thread = Option.getOrUndefined(scope)?.thread;
    if (thread === undefined) return false;
    return yield* orchestrator.isToolVisible(thread.threadId, target);
  });

const PlanOrchestratorToolVisibility = Layer.mergeAll(
  McpServer.visibility(
    Effect.map(PlanOrchestratorService, (orchestrator) => {
      const shown = toolShown(orchestrator);
      return ({ target }: McpServer.MiddlewareOptions) => shown(target);
    }),
    { global: true },
  ),
  Layer.effectDiscard(
    Effect.flatMap(PlanOrchestratorService, (orchestrator) =>
      registerToolSearchFilter(toolShown(orchestrator)),
    ),
  ),
  Layer.effectDiscard(
    Effect.gen(function* () {
      const orchestrator = yield* PlanOrchestratorService;
      const server = yield* McpServer.McpServer;
      yield* orchestrator.changes.pipe(
        Stream.filter((change) => change.kind === "changed" && change.threadIds.length > 0),
        Stream.runForEach(() =>
          server.notifications["notifications/tools/list_changed"]({}).pipe(Effect.ignore),
        ),
        Effect.forkScoped,
      );
    }),
  ),
);

const PlanOrchestratorGate = Layer.effectDiscard(
  Effect.gen(function* () {
    const orchestrator = yield* PlanOrchestratorService;
    yield* registerToolCallGate(
      ({ threadId }, name) => orchestrator.toolCallRefusal(threadId, name),
      ["orchestrator_handoff_plan"],
    );
  }),
);

export const PlanOrchestratorMcpToolsLive = Layer.mergeAll(
  resultToolkitRegistration(PlanOrchestratorToolkit, handlers),
  PlanOrchestratorToolVisibility,
  PlanOrchestratorGate,
);
