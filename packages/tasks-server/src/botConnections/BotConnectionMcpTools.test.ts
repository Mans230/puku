import { expect, it } from "@effect/vitest";
import { EnvironmentId, MessageId, ProviderInstanceId, RunId, ThreadId } from "@t3tools/contracts";
import { type BotConnectionReplyPolicy, TaskError } from "@t3tools/tasks-contracts/v1";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { McpProtocol, McpSchema, McpServer } from "effect/ai";

import {
  McpInvocationContext,
  ThreadManagementService,
} from "../../../../apps/server/src/extensionApi.ts";
import { layerToolSearch } from "../../../../apps/server/src/mcp/McpHttpServer.ts";
import {
  emptyProjection,
  threadShellFromProjection,
} from "../../../../apps/server/src/orchestration-v2/ProjectionStore.ts";
import {
  makeMessage,
  makeRun,
  makeThread,
} from "../../../../apps/server/testkit/PersistenceFixtures.ts";
import { BotConnectionBrokerError } from "./BotConnectionBroker.ts";
import {
  BotConnectionMcpToolsLive,
  BotConnectionToolBroker,
  type BotConnectionToolContext,
} from "./BotConnectionMcpTools.ts";
import { BOT_APP_TOOL_NAMES, BotConnectionToolkit } from "./BotConnectionToolDefinitions.ts";

const threadId = ThreadId.make("bot-chat:atlas");
const providerInstanceId = ProviderInstanceId.make("codex");
const runId = RunId.make("run:1");
const source = { threadId, providerInstanceId, providerSessionId: "session" };
const bot: McpInvocationContext["Service"] = {
  environmentId: EnvironmentId.make("test"),
  requestNamespace: "session",
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
  thread: source,
  client: undefined,
};
const outside: McpInvocationContext["Service"] = {
  ...bot,
  thread: undefined,
  client: { sessionId: "outside", label: "outside", access: "full-access" },
};
const operation = { connectionId: "slack", operation: "messages.send" };
const inputs = {
  bot_app_list: { kind: "app" },
  bot_app_search: { query: "send", limit: 3 },
  bot_app_describe: operation,
  bot_app_call: { ...operation, arguments: { text: "hello" }, requestId: "send-1" },
  bot_app_reply: { text: "reply", requestId: "reply-1" },
} as const;
const encode = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeList = Schema.decodeUnknownEffect(Schema.Struct({ result: McpSchema.ListToolsResult }));
const decodeCall = Schema.decodeUnknownEffect(Schema.Struct({ result: McpSchema.CallToolResult }));
const decodeSearch = Schema.decodeUnknownEffect(
  Schema.Struct({ tools: Schema.Array(Schema.Struct({ name: Schema.String })) }),
);

const setup = Effect.fnUntraced(function* (
  overrides: Partial<BotConnectionToolBroker["Service"]> = {},
) {
  const turn = {
    eligible: true,
    origin: MessageId.make("user:1"),
    runId: runId as RunId | null,
    replyPolicy: null as BotConnectionReplyPolicy | null,
  };
  const checks: BotConnectionToolContext[] = [];
  const operations: unknown[] = [];
  const record = (caller: BotConnectionToolContext, input: unknown) =>
    Effect.sync(() => operations.push({ caller, input }));
  const broker = BotConnectionToolBroker.of({
    authorize: (caller) =>
      Effect.sync(() => {
        checks.push(caller);
        if (caller.threadId !== threadId) return null;
        return {
          scope: turn.replyPolicy ? ("inbound" as const) : ("chat" as const),
          hasEligibleConnections: turn.eligible,
          replyPolicy: turn.replyPolicy,
        };
      }),
    listConnections: (caller) =>
      record(caller, {}).pipe(
        Effect.as([
          { id: "slack", kind: "app" },
          { id: "docs", kind: "mcp" },
        ] as const),
      ),
    searchOperations: (caller, input) => record(caller, input).pipe(Effect.as([operation])),
    describeOperation: (caller, input) =>
      record(caller, input).pipe(
        Effect.as({ inputSchema: { type: "object" }, readOnly: false, destructive: false }),
      ),
    invokeOperation: (caller, input) =>
      record(caller, input).pipe(Effect.as({ status: "awaiting-approval" })),
    replyInbound: (caller, input) => record(caller, input).pipe(Effect.as({ status: "sent" })),
    ...overrides,
  });
  const now = DateTime.makeUnsafe(0);
  const projection = (id: ThreadId) => ({
    ...emptyProjection({ payload: makeThread(id, now), occurredAt: now }),
    runs: turn.runId
      ? [makeRun(id, turn.runId, now, { status: "running", userMessageId: turn.origin })]
      : [],
    messages: [makeMessage(id, turn.origin, now, { role: "user", runId: turn.runId })],
  });
  const threads: Pick<
    ThreadManagementService["Service"],
    "getThreadShell" | "getThreadRecords" | "getMessagesById"
  > = {
    getThreadShell: (id) => Effect.succeed(threadShellFromProjection(projection(id))),
    getThreadRecords: (id) => Effect.succeed(projection(id)),
    getMessagesById: (id, ids) =>
      Effect.succeed(
        new Map(
          projection(id)
            .messages.filter((message) => ids.includes(message.id))
            .map((message) => [message.id, message]),
        ),
      ),
  };

  const route = yield* HttpRouter.toHttpEffect(
    McpServer.layerHttpRequestScoped({
      name: "test",
      version: "1",
      path: "/mcp",
      protocols: [McpProtocol.v2026_07_28],
      registrations: Layer.merge(BotConnectionMcpToolsLive, layerToolSearch),
    }).pipe(
      Layer.provide([
        Layer.succeed(ThreadManagementService, threads as ThreadManagementService["Service"]),
        Layer.succeed(BotConnectionToolBroker, broker),
      ]),
    ),
  );
  const rpc = Effect.fnUntraced(function* (
    scope: McpInvocationContext["Service"],
    name?: string,
    args: object = {},
  ) {
    const method = name ? "tools/call" : "tools/list";
    const version = "2026-07-28";
    const body = yield* encode({
      jsonrpc: "2.0",
      id: 1,
      method,
      params: {
        _meta: {
          "io.modelcontextprotocol/protocolVersion": version,
          "io.modelcontextprotocol/clientCapabilities": {},
          "io.modelcontextprotocol/clientInfo": { name: "test", version: "1" },
        },
        ...(name && { name, arguments: args }),
      },
    });
    const request = new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        "mcp-method": method,
        "mcp-protocol-version": version,
        ...(name && { "mcp-name": name }),
      },
      body,
    });
    const response = yield* route.pipe(
      Effect.provideService(
        HttpServerRequest.HttpServerRequest,
        HttpServerRequest.fromWeb(request),
      ),
      Effect.provideService(McpInvocationContext, scope),
    );
    return yield* Effect.promise<unknown>(() => HttpServerResponse.toWeb(response).json());
  });
  const list = (scope = bot) =>
    rpc(scope).pipe(
      Effect.flatMap(decodeList),
      Effect.map(({ result }) => result.tools),
    );
  const call = (name: string, args: object = {}, scope = bot) =>
    rpc(scope, name, args).pipe(
      Effect.flatMap(decodeCall),
      Effect.map(({ result }) => result),
    );
  const discover = Effect.fnUntraced(function* (scope = bot) {
    const listed = (yield* list(scope)).map((tool) => tool.name);
    const search = yield* call("tool_search", { query: "bot_app_" }, scope);
    const found = yield* decodeSearch(search.structuredContent);
    expect(found.tools.map((tool) => tool.name)).toEqual(listed);
    return listed;
  });
  return { turn, checks, operations, list, call, discover, rpc };
});

it.effect("registers exactly five fixed tools and rejects caller identity in every schema", () =>
  Effect.gen(function* () {
    const { turn, list, call, operations } = yield* setup();
    turn.replyPolicy = "auto-reply";
    const tools = yield* list();
    expect(tools).toHaveLength(5);
    expect(Object.keys(BotConnectionToolkit.tools)).toEqual(BOT_APP_TOOL_NAMES);
    expect(tools.map((tool) => tool.name)).toEqual(BOT_APP_TOOL_NAMES);
    expect(tools.map((tool) => tool.annotations?.readOnlyHint)).toEqual([
      true,
      true,
      true,
      false,
      false,
    ]);
    for (const name of BOT_APP_TOOL_NAMES) {
      const schema = tools.find((tool) => tool.name === name)?.inputSchema;
      expect(schema?.properties).not.toHaveProperty("agentId");
      expect(schema?.additionalProperties).toBe(false);
      expect((yield* call(name, { ...inputs[name], agentId: "other" })).isError).toBe(true);
    }
    expect((yield* call("bot_app_reply", { text: "hello", channelId: "other" })).isError).toBe(
      true,
    );
    expect(
      (yield* call("bot_app_call", { ...inputs.bot_app_call, approvalReplay: true })).isError,
    ).toBe(true);
    expect(operations).toEqual([]);
  }),
);

it.effect(
  "hides connections from outside clients and refuses direct reads from ordinary chats",
  () =>
    Effect.gen(function* () {
      const { list, discover, call, rpc, operations, checks } = yield* setup();
      expect(yield* list(outside)).toEqual([]);
      for (const [name, args] of [
        ["tool_search", { query: "bot_app_" }],
        ["bot_app_list", {}],
      ] as const) {
        expect(yield* rpc(outside, name, args)).toHaveProperty("error.code", -32602);
      }
      for (const thread of [
        { ...source, subagent: true },
        { ...source, threadId: ThreadId.make("bot-member:atlas") },
        { ...source, providerInstanceId: ProviderInstanceId.make("other") },
      ]) {
        const scope = { ...bot, thread };
        expect(yield* discover(scope)).toEqual([]);
        expect((yield* call("bot_app_list", {}, scope)).isError).toBe(true);
      }
      expect(checks).toEqual([]);
      const chat = { ...bot, thread: { ...source, threadId: ThreadId.make("ordinary") } };
      expect(yield* discover(chat)).toEqual([]);
      const denied = yield* call("bot_app_list", {}, chat);
      expect(denied.isError).toBe(true);
      expect(checks.at(-1)?.threadId).toBe(chat.thread.threadId);
      expect(operations).toEqual([]);
    }),
);

it.effect("refuses writes when access is revoked between the gate and the handler", () =>
  Effect.gen(function* () {
    let authorized = true;
    const { call, operations } = yield* setup({
      authorize: () =>
        Effect.sync(() => {
          if (!authorized) return null;
          authorized = false;
          return {
            scope: "inbound",
            hasEligibleConnections: true,
            replyPolicy: "auto-reply",
          } as const;
        }),
    });
    for (const name of ["bot_app_call", "bot_app_reply"] as const) {
      authorized = true;
      expect((yield* call(name, inputs[name])).isError, name).toBe(true);
    }
    expect(operations).toEqual([]);
  }),
);

it.effect("fails closed on authorization errors and keeps broker errors private", () =>
  Effect.gen(function* () {
    const failure = Effect.fail(new TaskError({ message: "private connection detail" }));
    let available = false;
    const { discover, call, operations } = yield* setup({
      authorize: () =>
        available
          ? Effect.succeed({ scope: "chat", hasEligibleConnections: true } as const)
          : failure,
      searchOperations: () => failure,
    });
    expect(yield* discover()).toEqual([]);
    expect((yield* call("bot_app_list")).isError).toBe(true);
    expect((yield* call("bot_app_call", operation)).isError).toBe(true);
    expect(operations).toEqual([]);
    available = true;
    const result = yield* call("bot_app_search");
    expect(result.isError).toBe(true);
    expect(yield* encode(result)).not.toContain("private connection detail");
    expect((yield* call("bot_app_call", operation)).isError).not.toBe(true);
    expect(operations).toMatchObject([{ input: { ...operation, arguments: {} } }]);
  }),
);

it.effect("warns against duplicate writes when the broker has no final receipt", () =>
  Effect.gen(function* () {
    for (const [code, outcome] of [
      ["WRITE_AMBIGUOUS", "may have succeeded"],
      ["WRITE_IN_PROGRESS", "already pending"],
    ] as const) {
      const { call } = yield* setup({
        invokeOperation: () => Effect.fail(new BotConnectionBrokerError({ code })),
      });
      const result = yield* call("bot_app_call", inputs.bot_app_call);
      expect(result.isError).toBe(true);
      expect(yield* encode(result)).toContain(outcome);
    }
  }),
);

it.effect("rechecks every cached name after revocation and across peer and welcome turns", () =>
  Effect.gen(function* () {
    const { turn, discover, call, operations } = yield* setup();
    turn.replyPolicy = "auto-reply";
    expect(yield* discover()).toEqual(BOT_APP_TOOL_NAMES);
    turn.eligible = false;
    for (const name of BOT_APP_TOOL_NAMES) {
      expect((yield* call(name, inputs[name])).isError, name).toBe(true);
    }
    expect(yield* discover()).toEqual([]);
    turn.eligible = true;
    for (const id of ["bot-peer:question", "bot-welcome:atlas"]) {
      turn.origin = MessageId.make(id);
      expect(yield* discover()).toEqual([]);
      expect((yield* call("bot_app_list")).isError).toBe(true);
    }
    expect(operations).toEqual([]);
  }),
);

it.effect(
  "passes the live thread, run and provider to the broker and confines replies to auto-reply events",
  () =>
    Effect.gen(function* () {
      const { turn, checks, discover, call, operations } = yield* setup();
      const normal = BOT_APP_TOOL_NAMES.slice(0, 4);
      expect(yield* discover()).toEqual(normal);
      expect(checks).toHaveLength(2);
      const caller = { threadId, runId, providerInstanceId, clientKind: "thread" };
      const result = yield* call("bot_app_list", inputs.bot_app_list);
      expect(result.isError).not.toBe(true);
      expect(result.content).toEqual([{ type: "text", text: '[{"id":"slack","kind":"app"}]' }]);
      expect(checks.at(-1)).toEqual(caller);
      expect(operations).toEqual([{ caller, input: {} }]);
      turn.runId = RunId.make("run:2");
      turn.replyPolicy = "inbox";
      expect(yield* discover()).toEqual(normal);
      expect((yield* call("bot_app_reply", inputs.bot_app_reply)).isError).toBe(true);
      turn.replyPolicy = "auto-reply";
      expect(yield* discover()).toEqual(BOT_APP_TOOL_NAMES);
      for (const name of BOT_APP_TOOL_NAMES.slice(1)) {
        const result = yield* call(name, inputs[name]);
        expect(result.isError, name).not.toBe(true);
        if (name === "bot_app_call")
          expect(result.content).toEqual([
            { type: "text", text: '{"status":"awaiting-approval"}' },
          ]);
        expect(operations.at(-1)).toEqual({
          caller: { ...caller, runId: turn.runId },
          input: inputs[name],
        });
      }
      expect(operations).toHaveLength(5);
      turn.runId = null;
      expect((yield* call("bot_app_list")).isError).toBe(true);
    }),
);
