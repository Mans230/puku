import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { McpSchema, McpServer } from "effect/ai";

import {
  McpInvocationContext,
  ProjectStoreV2,
  ServerConfig,
  ThreadManagementService,
} from "../../../../apps/server/src/extensionApi.ts";
import { layerInProcessMcpServer } from "../../../../apps/server/src/mcp/McpHttpServer.ts";
import { claudeMcpQueryOverrides } from "../../../../apps/server/src/orchestration-v2/Adapters/ClaudeAdapter.ts";
import { readOnlyTurnPolicy } from "../../../../apps/server/src/orchestration-v2/RuntimePolicy.ts";
import { BotWorkOwner } from "./BotWorkOwner.ts";
import { ArtifactMcpToolsLive } from "../artifacts/ArtifactMcpTools.ts";
import { ArtifactService } from "../artifacts/ArtifactService.ts";
import { TaskMcpToolsLive } from "../mcp/TaskMcpTools.ts";
import { TaskRepository } from "../persistence/TaskRepository.ts";
import { TaskToolService } from "../tools/TaskToolServiceTag.ts";
import { BotMcpToolsLive } from "./BotMcpTools.ts";
import { BotMentions } from "./BotMentions.ts";
import { BotService } from "./BotService.ts";

const threadId = ThreadId.make("bot-chat:b");
const codex = ProviderInstanceId.make("codex");
const peer = "bot-peer:question";

interface Turn {
  readonly id: string;
  readonly message: string;
  readonly status?: string;
  readonly notification?: Record<string, unknown>;
  readonly link?: Record<string, unknown>;
}

/** The bot's chat with these turns, oldest first. */
const chatOf = (turns: ReadonlyArray<Turn>, backgroundRunId?: string) => {
  const runs = turns.map((turn, index) => ({
    id: RunId.make(turn.id),
    threadId,
    ordinal: index + 1,
    userMessageId: MessageId.make(turn.message),
    providerInstanceId: codex,
    status: turn.status ?? "completed",
    startedAt: DateTime.makeUnsafe(index),
    completedAt: turn.status === undefined ? DateTime.makeUnsafe(index + 1) : null,
    ...turn.link,
  }));
  return Layer.succeed(ThreadManagementService, {
    getThreadShell: () =>
      Effect.succeed({
        id: threadId,
        archivedAt: null,
        deletedAt: null,
        activeRunId: runs.find((run) => run.status === "running")?.id ?? null,
        providerInstanceId: codex,
        runtimeMode: "full-access",
        interactionMode: "default",
        pendingBackgroundTasks:
          backgroundRunId === undefined
            ? []
            : [
                {
                  taskId: "agent",
                  kind: "subagent",
                  runId: backgroundRunId,
                  providerInstanceId: codex,
                },
              ],
      } as never),
    getThreadRecords: () =>
      Effect.succeed({
        thread: {
          id: threadId,
          archivedAt: null,
          projectId: ProjectId.make("project-bot"),
          modelSelection: { instanceId: codex, model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
        },
        runs,
      } as never),
    getMessagesById: (_: ThreadId, ids: ReadonlyArray<MessageId>) =>
      Effect.succeed(
        new Map(
          turns.flatMap((turn) =>
            ids.includes(MessageId.make(turn.message))
              ? [[turn.message, { id: turn.message, notification: turn.notification }]]
              : [],
          ),
        ),
      ),
  } as never);
};

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "test", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "test", version: "1" },
  },
  getClient: Effect.die("unused"),
});

/** Calls the tools as the agent working in the bot's chat and returns those that ran. */
const toolsThatRun = Effect.fnUntraced(function* (
  threads: ReturnType<typeof chatOf>,
  calls: ReadonlyArray<string> = ["task_search", "task_create"],
  isBot = true,
) {
  const services = Layer.mergeAll(
    threads,
    Layer.succeed(ArtifactService, { directory: () => "" } as never),
    Layer.succeed(BotService, {
      forThread: () => Effect.succeed(isBot ? {} : null),
      senderChat: () => Effect.succeed(isBot ? threadId : undefined),
      memoryModeChanges: Stream.empty,
    } as never),
    Layer.succeed(BotMentions, {} as never),
    Layer.succeed(TaskRepository, {} as never),
    Layer.succeed(TaskToolService, {
      call: ({ name }: { readonly name: string }) =>
        Effect.gen(function* () {
          if (name === "task_create")
            assert.equal(yield* BotWorkOwner, isBot ? threadId : undefined);
          return { isError: false, text: `ran ${name}` };
        }),
    } as never),
    Layer.succeed(ProjectStoreV2, {} as never),
    ServerConfig.layerTest(process.cwd(), { prefix: "bot-turn-origin-test-" }),
  ).pipe(Layer.provideMerge(NodeServices.layer));
  return yield* Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const claude = claudeMcpQueryOverrides({
      readOnlySandbox: true,
      mcpSession: {
        environmentId: EnvironmentId.make("environment"),
        threadId,
        providerSessionId: "session",
        providerInstanceId: codex,
        endpoint: "http://localhost/mcp",
        authorizationHeader: "test",
        browserToolsAvailable: false,
      },
    });
    const openCode = readOnlyTurnPolicy(
      { runtimeMode: "full-access", interactionMode: "default", cwd: null },
      "opencode",
    );
    const reads = (openCode.sandboxPolicy as { t3ReadOnlyTools: string[] }).t3ReadOnlyTools;
    for (const name of [
      "bot_memory",
      "bot_memory_search",
      "bot_history_search",
      "bot_peers",
      "task_search",
      "task_get",
      "task_context",
      "agent_search",
    ]) {
      assert.include(claude.allowedTools ?? [], `mcp__t3-code__${name}`);
      assert.include(reads, name);
    }
    for (const name of ["task_create", "bot_remember"]) {
      assert.notInclude(claude.allowedTools ?? [], `mcp__t3-code__${name}`);
      assert.notInclude(reads, name);
    }
    assert.notInclude(claude.allowedTools ?? [], "Edit");
    assert.notInclude(claude.allowedTools ?? [], "Bash");
    const ran: Array<string> = [];
    for (const name of calls) {
      const result = yield* server.callTool({ name, arguments: {} });
      const text = JSON.stringify(result.content);
      if (text.includes(`ran ${name}`)) ran.push(name);
      else assert.isTrue(result.isError, text);
    }
    return ran;
  }).pipe(
    Effect.provideService(McpSchema.McpServerClient, client),
    Effect.provideService(McpInvocationContext, {
      environmentId: EnvironmentId.make("environment"),
      requestNamespace: "session",
      thread: { threadId, providerSessionId: "session", providerInstanceId: codex },
      client: undefined,
      capabilities: new Set(["orchestration"] as const),
      issuedAt: 0,
    }),
    Effect.provide(
      Layer.mergeAll(TaskMcpToolsLive, BotMcpToolsLive, ArtifactMcpToolsLive).pipe(
        Layer.provideMerge(layerInProcessMcpServer),
        Layer.provide(services),
      ),
    ),
    Effect.scoped,
  );
});

const all = ["task_search", "task_create"];
const readsOnly = ["task_search"];
const wake = { notification: { source: { kind: "command" } } };

it.effect("a turn that answers another bot keeps reads and loses every changing tool", () =>
  Effect.gen(function* () {
    const calls = [
      "task_search",
      "agent_get",
      "task_create",
      "task_update",
      "task_schedule_add",
      "agent_create",
      "agent_run_message",
      "automation_create",
      "instructions_update",
      "bot_create",
      "bot_update",
    ];
    const user = chatOf([{ id: "user", message: "hello", status: "running" }]);
    assert.deepStrictEqual(yield* toolsThatRun(user, calls), calls);
    const answering = chatOf([{ id: "peer", message: peer, status: "running" }]);
    assert.deepStrictEqual(yield* toolsThatRun(answering, calls), ["task_search", "agent_get"]);
    const welcome = chatOf([{ id: "setup", message: "bot-welcome:b", status: "running" }]);
    assert.deepStrictEqual(yield* toolsThatRun(welcome, calls), ["task_search", "agent_get"]);
  }),
);

it.effect("work the peer turn left behind stays restricted, and the user's next turn is not", () =>
  Effect.gen(function* () {
    const ended = { id: "peer", message: peer };
    for (const link of [
      "restartContinuationOfRunId",
      "usageLimitContinuationOfRunId",
      "manualContinuationOfRunId",
    ])
      assert.deepStrictEqual(
        yield* toolsThatRun(
          chatOf([
            ended,
            { id: "middle", message: "resume-1", link: { [link]: "peer" }, ...wake },
            { id: "now", message: "resume-2", status: "running", link: { [link]: "middle" } },
          ]),
        ),
        readsOnly,
        link,
      );
    // Its background command ends and wakes the chat, or its subagent outlives the turn.
    assert.deepStrictEqual(
      yield* toolsThatRun(
        chatOf([ended, { id: "wake", message: "wake", status: "running", ...wake }]),
      ),
      readsOnly,
    );
    // A task or pull request watch is always the user's, even when a peer turn came in between.
    for (const source of [
      { kind: "task_agent_run", tasks: [] },
      { kind: "monitor" },
      { kind: "monitor", pullRequest: {} },
    ]) {
      const result = {
        id: "wake",
        message: "wake",
        status: "running",
        notification: { source },
      };
      assert.deepStrictEqual(yield* toolsThatRun(chatOf([ended, result])), all, source.kind);
    }
    assert.deepStrictEqual(yield* toolsThatRun(chatOf([ended], "peer")), readsOnly);
    const next = { id: "user", message: "hello", status: "running" };
    assert.deepStrictEqual(yield* toolsThatRun(chatOf([ended, next], "peer")), readsOnly);
    assert.deepStrictEqual(yield* toolsThatRun(chatOf([ended, next])), all);
    assert.deepStrictEqual(
      yield* toolsThatRun(
        chatOf([
          ended,
          { id: "user", message: "hello" },
          { id: "wake", message: "wake", status: "running", ...wake },
        ]),
      ),
      all,
    );
  }),
);

it.effect("changing tools are refused while the turn's origin cannot be read", () =>
  Effect.gen(function* () {
    const loop = [
      { id: "a", message: "a", link: { restartContinuationOfRunId: "b" } },
      { id: "b", message: "b", status: "running", link: { restartContinuationOfRunId: "a" } },
    ];
    assert.deepStrictEqual(yield* toolsThatRun(chatOf(loop)), readsOnly);
    // A bot can be removed while a peer turn is still running in its former chat.
    assert.deepStrictEqual(yield* toolsThatRun(chatOf(loop), undefined, false), readsOnly);
    assert.deepStrictEqual(
      yield* toolsThatRun(
        chatOf([{ id: "p", message: peer, status: "running" }]),
        undefined,
        false,
      ),
      readsOnly,
    );
    assert.deepStrictEqual(
      yield* toolsThatRun(
        chatOf([{ id: "u", message: "user", status: "running" }]),
        undefined,
        false,
      ),
      all,
    );
    for (const name of ["bot_memory", "bot_history_search", "bot_introduce"])
      assert.include(
        (yield* toolsThatRun(chatOf([]), [name], false).pipe(Effect.flip)).message,
        `Tool '${name}' not found`,
      );
    const lost = { restartContinuationOfRunId: "gone" };
    assert.deepStrictEqual(
      yield* toolsThatRun(chatOf([{ id: "b", message: "b", status: "running", link: lost }])),
      readsOnly,
    );
  }),
);
