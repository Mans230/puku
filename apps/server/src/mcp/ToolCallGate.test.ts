import { assert, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { Tool } from "effect/ai";

import { McpInvocationContext } from "./McpInvocationContext.ts";
import { gated, registerToolCallGate, sandboxToolNames } from "./ToolCallGate.ts";
import { OrchestratorToolkit } from "./toolkits/orchestrator/tools.ts";
import { ProjectToolkit } from "./toolkits/project/tools.ts";
import { ThreadToolkit } from "./toolkits/thread/tools.ts";

it.effect("a closed gate refuses thread, delegation, schedule and newly added tools", () =>
  Effect.gen(function* () {
    const tools: Record<string, Tool.Any> = {
      ...OrchestratorToolkit.tools,
      ...ProjectToolkit.tools,
      ...ThreadToolkit.tools,
      added_later: Tool.make("added_later"),
    };
    const ran: Array<string> = [];
    const handlers = gated(
      tools,
      Object.fromEntries(
        Object.keys(tools).map((name) => [name, () => Effect.sync(() => ran.push(name))]),
      ),
    ) as Record<string, (params: unknown) => Effect.Effect<unknown, Error, McpInvocationContext>>;
    const reads = ["t3_thread_list", "list_scheduled_tasks", "t3_project_read"];
    const changes = [
      "added_later",
      "t3_thread_send",
      "t3_thread_launch",
      "create_threads",
      "delegate_task",
      "schedule_task",
      "run_scheduled_task_now",
      "t3_project_update",
    ];
    const callAll = Effect.forEach([...reads, ...changes], (name) =>
      Effect.exit(handlers[name]!({})),
    );
    yield* Effect.scoped(
      Effect.andThen(
        registerToolCallGate(() => Effect.succeed("Only reading.")),
        callAll,
      ),
    );
    assert.deepStrictEqual(ran.splice(0), reads);
    yield* callAll;
    assert.deepStrictEqual(ran, [...reads, ...changes]);
  }).pipe(
    Effect.provideService(McpInvocationContext, {
      environmentId: EnvironmentId.make("environment"),
      requestNamespace: "session",
      thread: {
        threadId: ThreadId.make("bot-chat:b"),
        providerSessionId: "session",
        providerInstanceId: ProviderInstanceId.make("codex"),
      },
      client: undefined,
      capabilities: new Set(["orchestration"] as const),
      issuedAt: 0,
    }),
  ),
);

it.effect("multiple registered gates compose refusals and sandbox tool names", () =>
  Effect.gen(function* () {
    const tools: Record<string, Tool.Any> = {
      orchestrator_handoff_plan: Tool.make("orchestrator_handoff_plan"),
      bot_message: Tool.make("bot_message"),
      t3_thread_send: Tool.make("t3_thread_send"),
    };
    const ran: Array<string> = [];
    const handlers = gated(
      tools,
      Object.fromEntries(
        Object.keys(tools).map((name) => [name, () => Effect.sync(() => ran.push(name))]),
      ),
    ) as Record<string, (params: unknown) => Effect.Effect<unknown, Error, McpInvocationContext>>;
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* registerToolCallGate(
          (_caller, name) => Effect.succeed(name === "t3_thread_send" ? "Bot refused." : null),
          ["bot_message"],
        );
        yield* registerToolCallGate(
          (_caller, name) => Effect.succeed(name === "bot_message" ? "Planner refused." : null),
          ["orchestrator_handoff_plan"],
        );
        const sandbox = sandboxToolNames();
        assert.include(sandbox, "bot_message");
        assert.include(sandbox, "orchestrator_handoff_plan");
        yield* Effect.exit(handlers.orchestrator_handoff_plan!({}));
        yield* Effect.exit(handlers.bot_message!({}));
        yield* Effect.exit(handlers.t3_thread_send!({}));
      }),
    );
    assert.deepStrictEqual(ran, ["orchestrator_handoff_plan"]);
  }).pipe(
    Effect.provideService(McpInvocationContext, {
      environmentId: EnvironmentId.make("environment"),
      requestNamespace: "session",
      thread: {
        threadId: ThreadId.make("thread:1"),
        providerSessionId: "session",
        providerInstanceId: ProviderInstanceId.make("codex"),
      },
      client: undefined,
      capabilities: new Set(["orchestration"] as const),
      issuedAt: 0,
    }),
  ),
);
