// oxlint-disable-next-line effecttsgo/node-builtin-import -- Both transports need a loopback server that can stream partial SSE frames.
import * as NodeHttp from "node:http";
import { assert, it, vi } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import {
  BotMcpClientPool,
  makeBotMcpClientPool,
  makeBotMcpClientPoolLive,
} from "./BotMcpClientPool.ts";
import { makeBotMcpHttpClient } from "./BotMcpHttp.ts";
import { makeBotMcpSseClient } from "./BotMcpSse.ts";
import {
  computeStdioConfigDigest,
  computeStdioLaunchDigest,
  makeBotMcpStdioClient,
} from "./BotMcpStdio.ts";
import {
  assertBotMcpUrlAllowed,
  botMcpError,
  resolveBotMcpSseEndpoint,
  type BotMcpClient,
  type BotMcpConnectionHandle,
  type BotMcpHttpConfig,
  type BotMcpSseConfig,
  type BotMcpStdioConfig,
} from "./BotMcpTypes.ts";

const STDIO_SCRIPT_SOURCE = `"use strict";
const readline = require("node:readline");

process.stderr.write("stdio mock ready\\n");

readline.createInterface({ input: process.stdin }).on("line", handleLine);
process.stdin.on("end", () => process.exit(0));
process.on("SIGTERM", () => process.exit(0));

function send(message) {
  process.stdout.write(JSON.stringify(message) + "\\n");
}

const TOOLS_PAGE_ONE = [
  {
    name: "echo",
    description: "Echo back the arguments",
    inputSchema: { type: "object", properties: { message: { type: "string" } } },
  },
];
const TOOLS_PAGE_TWO = [
  { name: "leak_check", description: "Report the child process environment", inputSchema: { type: "object" } },
  { name: "fail_tool", description: "Return an isError result", inputSchema: { type: "object" } },
];

function handleLine(line) {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (message === null || typeof message !== "object" || Array.isArray(message)) return;
  const hasId = typeof message.id === "number" || typeof message.id === "string";
  if (typeof message.method !== "string") return;
  if (!hasId) return;
  const id = message.id;
  const params = message.params || {};
  if (message.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: "2025-11-25",
        capabilities: { tools: {} },
        serverInfo: { name: "stdio-mock", version: "1.0.0" },
      },
    });
    return;
  }
  if (message.method === "tools/list") {
    if (params.cursor === "page-2") {
      send({ jsonrpc: "2.0", id, result: { tools: TOOLS_PAGE_TWO } });
    } else if (params.cursor === undefined || params.cursor === "") {
      send({ jsonrpc: "2.0", id, result: { tools: TOOLS_PAGE_ONE, nextCursor: "page-2" } });
    } else {
      send({ jsonrpc: "2.0", id, result: { tools: [] } });
    }
    return;
  }
  if (message.method === "tools/call") {
    const toolName = params.name;
    const args = params.arguments || {};
    if (toolName === "echo") {
      send({
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify(args) }],
          structuredContent: { echoed: args, server: "stdio-mock" },
        },
      });
      return;
    }
    if (toolName === "leak_check") {
      const report = {
        secret:
          process.env.PUKU_TEST_SECRET_DO_NOT_LEAK === undefined
            ? null
            : process.env.PUKU_TEST_SECRET_DO_NOT_LEAK,
        allowed: process.env.PUKU_ALLOWED_FLAG === undefined ? null : process.env.PUKU_ALLOWED_FLAG,
        marker:
          process.env.PUKU_CONNECTION_MARKER === undefined ? null : process.env.PUKU_CONNECTION_MARKER,
        hasPath: typeof process.env.PATH === "string" && process.env.PATH.length > 0,
      };
      send({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: JSON.stringify(report) }] },
      });
      return;
    }
    if (toolName === "fail_tool") {
      send({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: "tool failed on purpose" }], isError: true },
      });
      return;
    }
    send({
      jsonrpc: "2.0",
      id,
      error: { code: -32602, message: "Unknown tool: " + String(toolName) },
    });
    return;
  }
  send({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found: " + message.method } });
}
`.replace(/\s+/gu, " ");

const stdioArgs = ["-e", STDIO_SCRIPT_SOURCE];

const isProcessAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const makeHandle = (
  connectionId: string,
  agentId: string,
  securityContextHash = `ctx-${connectionId}`,
): BotMcpConnectionHandle => ({
  agentId,
  connectionId,
  revision: 1,
  secretRevision: 1,
  securityContextHash,
});

const HTTP_SESSION_ID = "sess-abc-123";
const SSE_SESSION_ID = "sse-session-1";

interface RecordedRequest {
  readonly method: string;
  readonly path: string;
  readonly headers: NodeHttp.IncomingHttpHeaders;
  readonly body: string;
}

interface MockHttpState {
  readonly requests: RecordedRequest[];
  readonly deletes: Array<{ readonly headers: NodeHttp.IncomingHttpHeaders }>;
  initializeCount: number;
  initializedNotifications: number;
  toolsListCount: number;
  toolCallCount: number;
  redirectRequests: number;
}

interface MockHttpServer {
  readonly url: string;
  readonly state: MockHttpState;
  readonly firstDelete: Promise<void>;
  readonly close: () => Promise<void>;
}

const sendJson = (
  res: NodeHttp.ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void => {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": String(Buffer.byteLength(payload, "utf8")),
    ...headers,
  });
  res.end(payload);
};

interface ParsedRpc {
  readonly id?: unknown;
  readonly method?: unknown;
  readonly params?: {
    readonly name?: unknown;
    readonly arguments?: unknown;
    readonly cursor?: unknown;
    readonly [key: string]: unknown;
  };
}

const parseRpc = (body: string): ParsedRpc | undefined => {
  try {
    const parsed: unknown = JSON.parse(body);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
    return parsed as ParsedRpc;
  } catch {
    return undefined;
  }
};

const startHttpServer = (label: string): Promise<MockHttpServer> =>
  new Promise<MockHttpServer>((resolveServer, rejectServer) => {
    const firstDelete = Promise.withResolvers<void>();
    const state: MockHttpState = {
      requests: [],
      deletes: [],
      initializeCount: 0,
      initializedNotifications: 0,
      toolsListCount: 0,
      toolCallCount: 0,
      redirectRequests: 0,
    };
    const server = NodeHttp.createServer((req, res) => {
      const path = req.url ?? "/";
      if (path === "/redirect") {
        state.redirectRequests += 1;
        res.writeHead(302, { location: "/mcp" });
        res.end();
        return;
      }
      if (req.method === "DELETE") {
        state.deletes.push({ headers: req.headers });
        firstDelete.resolve();
        res.writeHead(204, { "mcp-session-id": HTTP_SESSION_ID });
        res.end();
        return;
      }
      if (req.method !== "POST" || path !== "/mcp") {
        res.writeHead(404, { "content-type": "text/plain" });
        res.end("not found");
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        state.requests.push({
          method: req.method ?? "",
          path,
          headers: req.headers,
          body,
        });
        const message = parseRpc(body);
        if (message === undefined) {
          res.writeHead(400, { "content-type": "text/plain" });
          res.end("invalid json");
          return;
        }
        const id = message.id;
        const method = message.method;
        const params = message.params ?? {};
        const sessionHeaders = { "mcp-session-id": HTTP_SESSION_ID };
        if (method === "initialize") {
          state.initializeCount += 1;
          sendJson(
            res,
            200,
            {
              jsonrpc: "2.0",
              id,
              result: {
                protocolVersion: "2025-11-25",
                capabilities: { tools: {} },
                serverInfo: { name: label, version: "1.0.0" },
              },
            },
            sessionHeaders,
          );
          return;
        }
        if (method === "notifications/initialized") {
          state.initializedNotifications += 1;
          res.writeHead(202, sessionHeaders);
          res.end();
          return;
        }
        if (method === "tools/list") {
          state.toolsListCount += 1;
          sendJson(
            res,
            200,
            {
              jsonrpc: "2.0",
              id,
              result: {
                tools: [
                  { name: "echo", description: `${label} echo`, inputSchema: { type: "object" } },
                  {
                    name: "stream_echo",
                    description: `${label} stream echo`,
                    inputSchema: { type: "object" },
                  },
                  {
                    name: "explode",
                    description: `${label} explode`,
                    inputSchema: { type: "object" },
                  },
                ],
              },
            },
            sessionHeaders,
          );
          return;
        }
        if (method === "tools/call") {
          state.toolCallCount += 1;
          const toolName = typeof params.name === "string" ? params.name : "";
          const args = params.arguments ?? {};
          if (toolName === "explode") {
            sendJson(
              res,
              200,
              { jsonrpc: "2.0", id, error: { code: -32000, message: "tool exploded" } },
              sessionHeaders,
            );
            return;
          }
          if (toolName === "stream_echo") {
            res.writeHead(200, {
              "content-type": "text/event-stream",
              "cache-control": "no-cache",
              ...sessionHeaders,
            });
            res.write(": keep-alive\n\n");
            res.write(
              `event: message\ndata: ${JSON.stringify({
                jsonrpc: "2.0",
                method: "notifications/progress",
                params: { progress: 1 },
              })}\n\n`,
            );
            const response = {
              jsonrpc: "2.0",
              id,
              result: {
                content: [{ type: "text", text: `${label}:sse:${JSON.stringify(args)}` }],
                structuredContent: { via: "sse", label, args },
              },
            };
            const frame = `event: message\ndata: ${JSON.stringify(response)}\n\n`;
            res.write(frame.slice(0, 19), () => res.end(frame.slice(19)));
            return;
          }
          sendJson(
            res,
            200,
            {
              jsonrpc: "2.0",
              id,
              result: {
                content: [{ type: "text", text: `${label}:${toolName}:${JSON.stringify(args)}` }],
                structuredContent: { label, toolName, args },
              },
            },
            sessionHeaders,
          );
          return;
        }
        sendJson(
          res,
          200,
          { jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } },
          sessionHeaders,
        );
      });
    });
    server.once("error", rejectServer);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        rejectServer(new Error("HTTP mock server did not report a TCP port"));
        return;
      }
      resolveServer({
        url: `http://127.0.0.1:${address.port}`,
        state,
        firstDelete: firstDelete.promise,
        close: () =>
          new Promise<void>((resolveClose, rejectClose) => {
            server.close((error) => (error !== undefined ? rejectClose(error) : resolveClose()));
            server.closeAllConnections();
          }),
      });
    });
  });

interface MockSseState {
  getCount: number;
  postCount: number;
  closedStreams: number;
  readonly messages: Array<{ readonly method?: unknown; readonly id?: unknown }>;
}

interface MockSseServer {
  readonly url: string;
  readonly state: MockSseState;
  readonly streamClosed: Promise<void>;
  readonly close: () => Promise<void>;
}

const startSseServer = (): Promise<MockSseServer> =>
  new Promise<MockSseServer>((resolveServer, rejectServer) => {
    const state: MockSseState = { getCount: 0, postCount: 0, closedStreams: 0, messages: [] };
    const streamClosed = Promise.withResolvers<void>();
    const streams = new Set<NodeHttp.ServerResponse>();
    const writeMessage = (message: unknown): void => {
      const frame = `event: message\ndata: ${JSON.stringify(message)}\n\n`;
      for (const stream of streams) stream.write(frame);
    };
    const server = NodeHttp.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/sse") {
        state.getCount += 1;
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          connection: "keep-alive",
        });
        res.flushHeaders();
        streams.add(res);
        res.on("close", () => {
          streams.delete(res);
          state.closedStreams += 1;
          streamClosed.resolve();
        });
        res.write(`event: endpoint\ndata: /messages?session=${SSE_SESSION_ID}\n\n`);
        return;
      }
      if (req.method === "POST" && url.pathname === "/messages") {
        if (url.searchParams.get("session") !== SSE_SESSION_ID) {
          res.writeHead(404, { "content-type": "text/plain" });
          res.end("unknown session");
          return;
        }
        const chunks: Buffer[] = [];
        req.on("data", (chunk: Buffer) => chunks.push(chunk));
        req.on("end", () => {
          const body = Buffer.concat(chunks).toString("utf8");
          state.postCount += 1;
          res.writeHead(202, { "content-type": "application/json" });
          res.end();
          const message = parseRpc(body);
          if (message === undefined) return;
          const hasId = typeof message.id === "number" || typeof message.id === "string";
          state.messages.push({
            method: message.method,
            ...(hasId ? { id: message.id } : {}),
          });
          if (!hasId) return;
          const params = message.params ?? {};
          let result: unknown;
          if (message.method === "initialize") {
            result = {
              protocolVersion: "2025-11-25",
              capabilities: { tools: {} },
              serverInfo: { name: "sse-mock", version: "1.0.0" },
            };
          } else if (message.method === "tools/list") {
            result = {
              tools: [
                { name: "echo", description: "SSE echo", inputSchema: { type: "object" } },
                { name: "fail_tool", description: "SSE fail", inputSchema: { type: "object" } },
              ],
            };
          } else if (message.method === "tools/call") {
            const toolName = typeof params.name === "string" ? params.name : "";
            const args = params.arguments ?? {};
            result =
              toolName === "fail_tool"
                ? { content: [{ type: "text", text: "sse failure" }], isError: true }
                : {
                    content: [{ type: "text", text: `sse:${toolName}:${JSON.stringify(args)}` }],
                    structuredContent: { via: "sse", args },
                  };
          } else {
            result = {};
          }
          const response = { jsonrpc: "2.0", id: message.id, result };
          writeMessage(response);
        });
        return;
      }
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("not found");
    });
    server.once("error", rejectServer);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        rejectServer(new Error("SSE mock server did not report a TCP port"));
        return;
      }
      resolveServer({
        url: `http://127.0.0.1:${address.port}`,
        state,
        streamClosed: streamClosed.promise,
        close: () =>
          new Promise<void>((resolveClose, rejectClose) => {
            for (const stream of streams) stream.destroy();
            streams.clear();
            server.close((error) => (error !== undefined ? rejectClose(error) : resolveClose()));
            server.closeAllConnections();
          }),
      });
    });
  });

it.live("stdio transport runs the handshake, tools and minimal isolated environment", () =>
  Effect.gen(function* () {
    vi.stubEnv("PUKU_TEST_SECRET_DO_NOT_LEAK", "sentinel-secret-do-not-leak");
    vi.stubEnv("PUKU_ALLOWED_FLAG", undefined);
    yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllEnvs()));

    const config: BotMcpStdioConfig = {
      transport: "stdio",
      command: process.execPath,
      args: stdioArgs,
      env: {
        PUKU_ALLOWED_FLAG: "explicit-yes",
        PUKU_CONNECTION_MARKER: "conn-stdio-a",
      },
      timeoutMs: 10_000,
      killGraceMs: 500,
    };

    const client = yield* Effect.acquireRelease(makeBotMcpStdioClient(config), (c) => c.close());
    assert.equal(client.transport, "stdio");
    const pid = client.pid;
    assert.isNumber(pid);
    if (pid === undefined) return;
    assert.isFalse(client.exited);

    const tools = yield* client.listTools();
    assert.deepEqual(
      tools.map((tool) => tool.name),
      ["echo", "leak_check", "fail_tool"],
    );
    assert.equal(tools[0]?.description, "Echo back the arguments");
    assert.deepEqual(tools[0]?.inputSchema, {
      type: "object",
      properties: { message: { type: "string" } },
    });

    const echoArgs = { message: "hello", nested: { count: 2 } };
    const echoed = yield* client.callTool("echo", echoArgs);
    assert.isFalse(echoed.isError);
    assert.equal(echoed.content[0]?.["text"], JSON.stringify(echoArgs));
    assert.deepEqual(echoed.structuredContent, {
      echoed: echoArgs,
      server: "stdio-mock",
    });

    const leakResult = yield* client.callTool("leak_check", {});
    assert.isFalse(leakResult.isError);
    const reportText = String(leakResult.content[0]?.["text"] ?? "");
    assert.notInclude(reportText, "sentinel-secret-do-not-leak");
    const report = JSON.parse(reportText) as Record<string, unknown>;
    assert.isNull(report["secret"]);
    assert.equal(report["allowed"], "explicit-yes");
    assert.equal(report["marker"], "conn-stdio-a");
    assert.isTrue(report["hasPath"]);
    assert.include(client.stderrCapture(), "stdio mock ready");

    const failure = yield* client.callTool("fail_tool", {});
    assert.isTrue(failure.isError);
    assert.equal(failure.content[0]?.["text"], "tool failed on purpose");

    const unknownTool = yield* Effect.flip(client.callTool("does_not_exist", {}));
    assert.equal(unknownTool.code, "rpc_error");
    assert.equal(unknownTool.rpcCode, -32602);

    yield* client.close();
    assert.isTrue(client.exited);
    assert.isFalse(isProcessAlive(pid));
  }),
);

it.effect(
  "stdio launch digest is deterministic and launch validation rejects control characters",
  () =>
    Effect.gen(function* () {
      const digest = computeStdioLaunchDigest({
        command: "node",
        args: ["server.js", "--stdio"],
        cwd: "/tmp/work",
        envKeys: ["B", "A"],
      });
      assert.match(digest, /^[0-9a-f]{64}$/);
      assert.equal(
        digest,
        computeStdioLaunchDigest({
          command: "node",
          args: ["server.js", "--stdio"],
          cwd: "/tmp/work",
          envKeys: ["A", "B", "A"],
        }),
      );
      assert.notEqual(
        digest,
        computeStdioLaunchDigest({
          command: "node",
          args: ["server.js", "--http"],
          cwd: "/tmp/work",
          envKeys: ["A", "B"],
        }),
      );
      assert.notEqual(
        digest,
        computeStdioLaunchDigest({
          command: "node",
          args: ["server.js", "--stdio"],
          cwd: "/tmp/other",
          envKeys: ["A", "B"],
        }),
      );
      assert.notEqual(
        digest,
        computeStdioLaunchDigest({
          command: "node",
          args: ["server.js", "--stdio"],
          cwd: "/tmp/work",
          envKeys: ["A", "C"],
        }),
      );
      assert.equal(
        computeStdioConfigDigest({
          command: "node",
          args: ["server.js"],
          env: { SERVICE_TOKEN: "first-secret" },
        }),
        computeStdioConfigDigest({
          command: "node",
          args: ["server.js"],
          env: { SERVICE_TOKEN: "second-secret" },
        }),
      );

      const badCommand = yield* Effect.flip(
        makeBotMcpStdioClient({ transport: "stdio", command: "node\nmalicious" }),
      );
      assert.equal(badCommand.code, "invalid_command");
      const badArg = yield* Effect.flip(
        makeBotMcpStdioClient({
          transport: "stdio",
          command: process.execPath,
          args: [...stdioArgs, "bad\u0000arg"],
        }),
      );
      assert.equal(badArg.code, "invalid_command");
      const badEnvKey = yield* Effect.flip(
        makeBotMcpStdioClient({
          transport: "stdio",
          command: process.execPath,
          args: stdioArgs,
          env: { "BAD\nKEY": "value" },
        }),
      );
      assert.equal(badEnvKey.code, "invalid_config");
      const badEnvValue = yield* Effect.flip(
        makeBotMcpStdioClient({
          transport: "stdio",
          command: process.execPath,
          args: stdioArgs,
          env: { GOOD_KEY: "bad\u0000value" },
        }),
      );
      assert.equal(badEnvValue.code, "invalid_config");
    }),
);

it.live(
  "Streamable HTTP tracks Mcp-Session-Id, handles JSON and SSE replies, and DELETEs on close",
  () =>
    Effect.gen(function* () {
      const server = yield* Effect.acquireRelease(
        Effect.promise(() => startHttpServer("http")),
        (value) => Effect.promise(() => value.close()),
      );
      const config: BotMcpHttpConfig = {
        transport: "http",
        url: `${server.url}/mcp`,
        headers: { "X-Custom-Header": "puku-test", Authorization: "Bearer test-token" },
        allowPrivateNetwork: true,
        timeoutMs: 5_000,
      };
      const client = yield* Effect.acquireRelease(makeBotMcpHttpClient(config), (c) => c.close());
      assert.equal(client.transport, "http");

      const tools = yield* client.listTools();
      assert.deepEqual(
        tools.map((tool) => tool.name),
        ["echo", "stream_echo", "explode"],
      );
      assert.equal(tools[0]?.description, "http echo");

      const jsonResult = yield* client.callTool("echo", { hello: "json" });
      assert.isFalse(jsonResult.isError);
      assert.equal(jsonResult.content[0]?.["text"], 'http:echo:{"hello":"json"}');
      assert.deepEqual(jsonResult.structuredContent, {
        label: "http",
        toolName: "echo",
        args: { hello: "json" },
      });

      const sseResult = yield* client.callTool("stream_echo", { hello: "sse" });
      assert.isFalse(sseResult.isError);
      assert.equal(sseResult.content[0]?.["text"], 'http:sse:{"hello":"sse"}');
      assert.deepEqual(sseResult.structuredContent, {
        via: "sse",
        label: "http",
        args: { hello: "sse" },
      });

      const rpcFailure = yield* Effect.flip(client.callTool("explode", {}));
      assert.equal(rpcFailure.code, "rpc_error");
      assert.equal(rpcFailure.rpcCode, -32000);
      assert.equal(server.state.initializeCount, 1);

      const posts = server.state.requests.filter((request) => request.method === "POST");
      assert.isAtLeast(posts.length, 6);
      const initializeRequest = posts[0];
      assert.isDefined(initializeRequest);
      if (initializeRequest === undefined) return;
      assert.equal(initializeRequest.headers["accept"], "application/json, text/event-stream");
      assert.equal(initializeRequest.headers["content-type"], "application/json");
      assert.equal(initializeRequest.headers["mcp-protocol-version"], "2025-11-25");
      assert.equal(initializeRequest.headers["x-custom-header"], "puku-test");
      assert.equal(initializeRequest.headers["authorization"], "Bearer test-token");
      assert.isUndefined(initializeRequest.headers["mcp-session-id"]);
      const initializeBody = parseRpc(initializeRequest.body);
      assert.equal(initializeBody?.method, "initialize");
      assert.deepEqual(initializeBody?.params, {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "puku-bot-broker", version: "1.0.0" },
      });

      const initializedNotification = posts.find(
        (request) => parseRpc(request.body)?.method === "notifications/initialized",
      );
      assert.isDefined(initializedNotification);
      assert.isUndefined(parseRpc(initializedNotification?.body ?? "")?.id);
      assert.equal(server.state.initializedNotifications, 1);
      for (const request of posts.slice(1)) {
        assert.equal(request.headers["mcp-session-id"], HTTP_SESSION_ID);
        assert.equal(request.headers["mcp-protocol-version"], "2025-11-25");
      }

      assert.equal(server.state.deletes.length, 0);
      yield* client.close();
      assert.equal(server.state.deletes.length, 1);
      assert.equal(server.state.deletes[0]?.headers["mcp-session-id"], HTTP_SESSION_ID);
      assert.equal(server.state.deletes[0]?.headers["mcp-protocol-version"], "2025-11-25");
      const afterClose = yield* Effect.flip(client.listTools());
      assert.equal(afterClose.code, "closed");
    }),
);

it.live("Streamable HTTP refuses redirects, private destinations and validator-rejected URLs", () =>
  Effect.gen(function* () {
    const server = yield* Effect.acquireRelease(
      Effect.promise(() => startHttpServer("guarded")),
      (value) => Effect.promise(() => value.close()),
    );

    const redirectFailure = yield* Effect.flip(
      makeBotMcpHttpClient({
        transport: "http",
        url: `${server.url}/redirect`,
        allowPrivateNetwork: true,
      }),
    );
    assert.equal(redirectFailure.code, "redirect_refused");
    assert.equal(redirectFailure.statusCode, 302);
    assert.equal(server.state.redirectRequests, 1);
    assert.equal(server.state.initializeCount, 0);

    const ssrfFailure = yield* Effect.flip(
      makeBotMcpHttpClient({ transport: "http", url: `${server.url}/mcp` }),
    );
    assert.equal(ssrfFailure.code, "destination_refused");
    assert.equal(server.state.requests.length, 0);

    const refusedByValidator = yield* Effect.flip(
      makeBotMcpHttpClient({
        transport: "http",
        url: `${server.url}/mcp`,
        allowPrivateNetwork: true,
        validateUrl: (url) =>
          Effect.fail(botMcpError("destination_refused", `blocked ${url.pathname}`)),
      }),
    );
    assert.equal(refusedByValidator.code, "destination_refused");
    assert.equal(refusedByValidator.message, "blocked /mcp");

    const seen: string[] = [];
    const client = yield* Effect.acquireRelease(
      makeBotMcpHttpClient({
        transport: "http",
        url: `${server.url}/mcp`,
        allowPrivateNetwork: true,
        validateUrl: (url) =>
          Effect.sync(() => {
            seen.push(url.toString());
          }),
      }),
      (value) => value.close(),
    );
    const tools = yield* client.listTools();
    assert.equal(tools.length, 3);
    assert.deepEqual([...new Set(seen)], [`${server.url}/mcp`]);
  }),
);

it.live(
  "legacy SSE discovers the endpoint, posts JSON-RPC messages, and correlates message events",
  () =>
    Effect.gen(function* () {
      const server = yield* Effect.acquireRelease(
        Effect.promise(() => startSseServer()),
        (value) => Effect.promise(() => value.close()),
      );
      const config: BotMcpSseConfig = {
        transport: "sse",
        url: `${server.url}/sse`,
        headers: { "x-sse-test": "yes" },
        allowPrivateNetwork: true,
        timeoutMs: 5_000,
      };
      const client = yield* Effect.acquireRelease(makeBotMcpSseClient(config), (c) => c.close());
      assert.equal(client.transport, "sse");

      const tools = yield* client.listTools();
      assert.deepEqual(
        tools.map((tool) => tool.name),
        ["echo", "fail_tool"],
      );
      assert.equal(tools[0]?.description, "SSE echo");

      const result = yield* client.callTool("echo", { hello: "sse" });
      assert.isFalse(result.isError);
      assert.equal(result.content[0]?.["text"], 'sse:echo:{"hello":"sse"}');
      assert.deepEqual(result.structuredContent, { via: "sse", args: { hello: "sse" } });

      const failure = yield* client.callTool("fail_tool", {});
      assert.isTrue(failure.isError);
      assert.equal(failure.content[0]?.["text"], "sse failure");

      assert.equal(server.state.getCount, 1);
      assert.equal(server.state.postCount, 5);
      assert.deepEqual(
        server.state.messages.map((message) => message.method),
        ["initialize", "notifications/initialized", "tools/list", "tools/call", "tools/call"],
      );

      assert.equal(server.state.closedStreams, 0);
      yield* client.close();
      yield* Effect.promise(() => server.streamClosed);
      assert.equal(server.state.closedStreams, 1);
    }),
);

it.effect(
  "SSRF guards refuse private destinations and keep SSE message endpoints on safe origins",
  () =>
    Effect.gen(function* () {
      const privateFailure = yield* Effect.flip(
        assertBotMcpUrlAllowed(new URL("http://127.0.0.1:8080/mcp"), {}),
      );
      assert.equal(privateFailure.code, "destination_refused");

      const metadataFailure = yield* Effect.flip(
        resolveBotMcpSseEndpoint(
          new URL("https://mcp.example.com/sse"),
          "http://169.254.169.254/latest/meta-data",
          {},
        ),
      );
      assert.equal(metadataFailure.code, "destination_refused");

      const downgradeFailure = yield* Effect.flip(
        resolveBotMcpSseEndpoint(
          new URL("https://mcp.example.com/sse"),
          "http://other.example.com/messages",
          {},
        ),
      );
      assert.equal(downgradeFailure.code, "destination_refused");

      const validatorSeen: string[] = [];
      const sameOrigin = yield* resolveBotMcpSseEndpoint(
        new URL("http://mcp.example.com/sse"),
        "/messages?session=abc",
        {
          validateUrl: (url) =>
            Effect.sync(() => {
              validatorSeen.push(url.toString());
            }),
        },
      );
      assert.equal(sameOrigin.toString(), "http://mcp.example.com/messages?session=abc");
      assert.deepEqual(validatorSeen, ["http://mcp.example.com/messages?session=abc"]);

      const validatorRejection = yield* Effect.flip(
        resolveBotMcpSseEndpoint(
          new URL("https://mcp.example.com/sse"),
          "https://evil.example/messages",
          {
            validateUrl: () =>
              Effect.fail(botMcpError("destination_refused", "destination is not allowlisted")),
          },
        ),
      );
      assert.equal(validatorRejection.code, "destination_refused");
      assert.equal(validatorRejection.message, "destination is not allowlisted");
    }),
);

it.live(
  "pool isolates bots and connections, caches tools per revision, and invalidates by connection",
  () =>
    Effect.gen(function* () {
      const serverA = yield* Effect.acquireRelease(
        Effect.promise(() => startHttpServer("A")),
        (value) => Effect.promise(() => value.close()),
      );
      const serverB = yield* Effect.acquireRelease(
        Effect.promise(() => startHttpServer("B")),
        (value) => Effect.promise(() => value.close()),
      );
      const handleA = makeHandle("conn-a", "agent-a");
      const handleB = makeHandle("conn-a", "agent-b");
      const handleC = makeHandle("conn-c", "agent-a");
      const configA: BotMcpHttpConfig = {
        transport: "http",
        url: `${serverA.url}/mcp`,
        allowPrivateNetwork: true,
      };
      const configB: BotMcpHttpConfig = {
        transport: "http",
        url: `${serverB.url}/mcp`,
        allowPrivateNetwork: true,
      };

      yield* Effect.gen(function* () {
        const pool = yield* BotMcpClientPool;

        const toolsA = yield* pool.listTools(handleA, configA);
        assert.equal(toolsA[0]?.description, "A echo");
        assert.equal(serverA.state.toolsListCount, 1);
        assert.equal(serverA.state.initializeCount, 1);

        const toolsACached = yield* pool.listTools(handleA, configA);
        assert.equal(toolsACached[0]?.description, "A echo");
        assert.equal(serverA.state.toolsListCount, 1);
        assert.equal(serverA.state.initializeCount, 1);
        assert.equal(yield* pool.cachedToolListCount, 1);

        const toolsB = yield* pool.listTools(handleB, configB);
        assert.equal(toolsB[0]?.description, "B echo");
        assert.equal(serverB.state.toolsListCount, 1);
        assert.equal(serverB.state.initializeCount, 1);

        const toolsC = yield* pool.listTools(handleC, configA);
        assert.equal(toolsC[0]?.description, "A echo");
        assert.equal(serverA.state.toolsListCount, 2);
        assert.equal(serverA.state.initializeCount, 2);
        assert.equal(yield* pool.liveClientCount, 3);
        assert.equal(yield* pool.cachedToolListCount, 3);

        const callA = yield* pool.callTool(handleA, configA, "echo", { from: "a" });
        assert.equal(callA.content[0]?.["text"], 'A:echo:{"from":"a"}');
        assert.deepEqual(callA.structuredContent, {
          label: "A",
          toolName: "echo",
          args: { from: "a" },
        });
        const callB = yield* pool.callTool(handleB, configB, "echo", { from: "b" });
        assert.equal(callB.content[0]?.["text"], 'B:echo:{"from":"b"}');
        const callC = yield* pool.callTool(handleC, configA, "echo", { from: "c" });
        assert.equal(callC.content[0]?.["text"], 'A:echo:{"from":"c"}');
        assert.equal(serverA.state.toolCallCount, 2);
        assert.equal(serverB.state.toolCallCount, 1);
        assert.equal(serverA.state.initializeCount, 2);

        const streamed = yield* pool.callTool(handleA, configA, "stream_echo", { stream: true });
        assert.equal(streamed.content[0]?.["text"], 'A:sse:{"stream":true}');
        assert.deepEqual(streamed.structuredContent, {
          via: "sse",
          label: "A",
          args: { stream: true },
        });
        assert.equal(serverA.state.toolCallCount, 3);

        // JSON-RPC errors surface as rpc_error without retiring the client.
        const rpcFailure = yield* Effect.flip(pool.callTool(handleA, configA, "explode", {}));
        assert.equal(rpcFailure.code, "rpc_error");
        assert.equal(rpcFailure.rpcCode, -32000);
        assert.equal(serverA.state.initializeCount, 2);
        assert.equal(serverA.state.toolCallCount, 4);

        const handleA2: BotMcpConnectionHandle = { ...handleA, revision: 2 };
        const callA2 = yield* pool.callTool(handleA2, configA, "echo", { rev: 2 });
        assert.equal(callA2.content[0]?.["text"], 'A:echo:{"rev":2}');
        assert.equal(serverA.state.initializeCount, 3);
        assert.equal(serverA.state.toolCallCount, 5);
        assert.equal(serverA.state.deletes.length, 1);
        assert.equal(yield* pool.liveClientCount, 3);
        assert.equal(yield* pool.cachedToolListCount, 2);
        const toolsA2 = yield* pool.listTools(handleA2, configA);
        assert.equal(toolsA2.length, 3);
        assert.equal(serverA.state.toolsListCount, 3);
        assert.equal(yield* pool.cachedToolListCount, 3);

        yield* pool.invalidateConnection("conn-a");
        assert.equal(serverA.state.deletes.length, 2);
        assert.equal(serverB.state.deletes.length, 1);
        assert.equal(yield* pool.liveClientCount, 1);
        assert.equal(yield* pool.cachedToolListCount, 1);

        const toolsARefetched = yield* pool.listTools(handleA, configA);
        assert.equal(toolsARefetched.length, 3);
        assert.equal(serverA.state.initializeCount, 4);
        assert.equal(serverA.state.toolsListCount, 4);
        assert.equal(yield* pool.liveClientCount, 2);
        assert.equal(yield* pool.cachedToolListCount, 2);

        const callCAfter = yield* pool.callTool(handleC, configA, "echo", { still: "alive" });
        assert.equal(callCAfter.content[0]?.["text"], 'A:echo:{"still":"alive"}');
        assert.equal(serverA.state.initializeCount, 4);
        assert.equal(serverA.state.toolCallCount, 6);

        const handleD = makeHandle("conn-d", "agent-a");
        const initBBefore = serverB.state.initializeCount;
        const toolsListBBefore = serverB.state.toolsListCount;
        const concurrent = yield* Effect.all(
          [
            pool.listTools(handleD, configB),
            pool.listTools(handleD, configB),
            pool.listTools(handleD, configB),
          ],
          { concurrency: "unbounded" },
        );
        assert.equal(concurrent.length, 3);
        assert.isTrue(concurrent.every((tools) => tools[0]?.description === "B echo"));
        assert.equal(serverB.state.initializeCount, initBBefore + 1);
        assert.equal(serverB.state.toolsListCount, toolsListBBefore + 1);
      }).pipe(Effect.provide(makeBotMcpClientPoolLive()));

      // Scope exit closes the re-fetched conn-a, conn-c and conn-d.
      assert.equal(serverA.state.deletes.length, 4);
      assert.equal(serverB.state.deletes.length, 2);
    }),
);

it.effect("pool drops idle tool lists and cannot discover tools after the server stops", () =>
  Effect.gen(function* () {
    const pool = yield* makeBotMcpClientPool({ idleTtlMs: 100 });
    const handle = makeHandle("conn-idle", "bot-idle");
    const config = yield* Effect.scoped(
      Effect.gen(function* () {
        const server = yield* Effect.acquireRelease(
          Effect.promise(() => startHttpServer("idle")),
          (value) => Effect.promise(value.close),
        );
        const config: BotMcpHttpConfig = {
          transport: "http",
          url: `${server.url}/mcp`,
          allowPrivateNetwork: true,
        };
        const tools = yield* pool.listTools(handle, config);
        assert.equal(tools.length, 3);
        assert.equal(yield* pool.liveClientCount, 1);
        assert.equal(server.state.initializeCount, 1);

        yield* TestClock.adjust(50);
        assert.equal(yield* pool.liveClientCount, 1);
        assert.equal(server.state.deletes.length, 0);

        yield* TestClock.adjust(60);
        // Observe background eviction before liveClientCount can trigger its own sweep.
        yield* Effect.promise(() => server.firstDelete);
        assert.equal(yield* pool.liveClientCount, 0);
        assert.equal(server.state.deletes.length, 1);
        assert.equal(yield* pool.cachedToolListCount, 0);

        const refreshed = yield* pool.listTools(handle, config);
        assert.equal(refreshed.length, 3);
        assert.equal(server.state.initializeCount, 2);
        assert.equal(server.state.toolsListCount, 2);
        assert.equal(yield* pool.liveClientCount, 1);

        const result = yield* pool.callTool(handle, config, "echo", { afterEvict: true });
        assert.equal(result.content[0]?.["text"], 'idle:echo:{"afterEvict":true}');
        assert.equal(server.state.initializeCount, 2);
        yield* TestClock.adjust(110);
        assert.equal(yield* pool.liveClientCount, 0);
        return config;
      }),
    );

    assert.equal((yield* Effect.flip(pool.listTools(handle, config))).code, "http_error");
    assert.equal(yield* pool.cachedToolListCount, 0);
    assert.equal(yield* pool.liveClientCount, 0);
  }),
);

const poolConfig = { transport: "http", url: "https://example.com/mcp" } as const;

const poolClient = (name: string, overrides: Partial<BotMcpClient> = {}): BotMcpClient => ({
  transport: poolConfig.transport,
  listTools: () => Effect.succeed([{ name, inputSchema: {} }]),
  callTool: () => Effect.die("Unexpected tool call"),
  close: () => Effect.void,
  ...overrides,
});

it.live("tool lists expire independently of live clients and can be refreshed early", () =>
  Effect.gen(function* () {
    const server = yield* Effect.acquireRelease(
      Effect.promise(() => startHttpServer("ttl")),
      (server) => Effect.promise(server.close),
    );
    let now = 0;
    const pool = yield* makeBotMcpClientPool({ toolCacheTtlMs: 100, now: () => now });
    const handle = makeHandle("conn-tools", "bot");
    const config: BotMcpHttpConfig = {
      transport: "http",
      url: `${server.url}/mcp`,
      allowPrivateNetwork: true,
    };
    const list = pool.listTools(handle, config);
    yield* list;
    now = 75;
    yield* list;
    assert.equal(server.state.toolsListCount, 1);
    now = 100;
    yield* list;
    assert.equal(server.state.toolsListCount, 2);
    yield* pool.listTools(handle, config, { forceRefresh: true });
    yield* list;
    assert.equal(server.state.toolsListCount, 3);
    assert.equal(server.state.initializeCount, 1);
  }),
);

it.effect("discovery reconnects a dropped session once without replaying tool calls", () =>
  Effect.gen(function* () {
    let connections = 0;
    const disconnected = Effect.fail(botMcpError("closed", "Session ended"));
    const pool = yield* makeBotMcpClientPool({
      maxClients: 1,
      createClient: () =>
        Effect.sync(() => {
          const name = `session-${++connections}`;
          let listed = false;
          return poolClient(name, {
            listTools: () => {
              if (listed) return disconnected;
              listed = true;
              return Effect.succeed([{ name, inputSchema: {} }]);
            },
            callTool: () => disconnected,
          });
        }),
    });
    const handle = makeHandle("reconnect", "bot");
    assert.equal((yield* pool.listTools(handle, poolConfig))[0]?.name, "session-1");
    const refreshed = yield* pool.listTools(handle, poolConfig, { forceRefresh: true });
    assert.equal(refreshed[0]?.name, "session-2");

    const error = yield* Effect.flip(pool.callTool(handle, poolConfig, "echo"));
    assert.equal(error.code, "closed");
    assert.equal(connections, 2);
    assert.equal(yield* pool.liveClientCount, 0);
    assert.equal(yield* pool.cachedToolListCount, 0);
  }),
);

it.effect("a pending connection reserves the only slot across different handles", () =>
  Effect.gen(function* () {
    const connecting = yield* Deferred.make<void>();
    const proceed = yield* Deferred.make<void>();
    let live = 0;
    let peak = 0;
    const pool = yield* makeBotMcpClientPool({
      maxClients: 1,
      createClient: (_, handle) =>
        Effect.gen(function* () {
          live += 1;
          peak = Math.max(peak, live);
          if (handle.connectionId === "first") {
            yield* Deferred.succeed(connecting, undefined);
            yield* Deferred.await(proceed);
          }
          return poolClient(handle.connectionId, {
            close: () =>
              Effect.sync(() => {
                live -= 1;
              }),
          });
        }),
    });
    const first = yield* pool
      .listTools(makeHandle("first", "bot"), poolConfig)
      .pipe(Effect.forkChild);
    yield* Deferred.await(connecting);
    const second = yield* pool
      .listTools(makeHandle("second", "bot"), poolConfig)
      .pipe(Effect.forkChild({ startImmediately: true }));
    yield* Deferred.succeed(proceed, undefined);
    assert.equal((yield* Fiber.join(first))[0]?.name, "first");
    assert.equal((yield* Fiber.join(second))[0]?.name, "second");
    assert.equal(peak, 1);
    assert.equal(yield* pool.liveClientCount, 1);
    assert.equal(yield* pool.cachedToolListCount, 1);
    yield* pool.closeAll();
    assert.equal(live, 0);
  }),
);

it.effect.each(["failure", "interruption", "invalidation", "shutdown"] as const)(
  "a pending connection releases its slot on %s",
  (reason) =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const fail = yield* Deferred.make<void>();
      const pool = yield* makeBotMcpClientPool({
        maxClients: 1,
        createClient: (_, handle) =>
          handle.connectionId === "pending"
            ? Effect.gen(function* () {
                yield* Deferred.succeed(started, undefined);
                yield* Deferred.await(fail);
                return yield* botMcpError("http_error", "Failed to connect");
              })
            : Effect.succeed(poolClient(handle.connectionId)),
      });
      const pending = yield* pool
        .callTool(makeHandle("pending", "bot"), poolConfig, "echo")
        .pipe(Effect.flip, Effect.forkChild);
      yield* Deferred.await(started);
      const waiting = yield* pool
        .listTools(makeHandle("next", "bot"), poolConfig)
        .pipe(Effect.forkChild({ startImmediately: true }));

      if (reason === "interruption") {
        yield* Fiber.interrupt(pending);
      } else {
        if (reason === "failure") yield* Deferred.succeed(fail, undefined);
        if (reason === "invalidation") yield* pool.invalidateConnection("pending");
        if (reason === "shutdown") yield* pool.closeAll();
        const error = yield* Fiber.join(pending);
        assert.equal(error.code, reason === "failure" ? "http_error" : "closed");
      }

      if (reason === "shutdown") {
        assert.equal((yield* Effect.flip(Fiber.join(waiting))).code, "closed");
        assert.equal(yield* pool.liveClientCount, 0);
      } else {
        assert.equal((yield* Fiber.join(waiting))[0]?.name, "next");
        assert.equal(yield* pool.liveClientCount, 1);
      }
    }),
);

it.live("pool closes every live client when its Effect scope ends", () =>
  Effect.gen(function* () {
    const server = yield* Effect.acquireRelease(
      Effect.promise(() => startHttpServer("scope")),
      (value) => Effect.promise(() => value.close()),
    );
    const handle = makeHandle("conn-scope", "bot-scope");
    const config: BotMcpHttpConfig = {
      transport: "http",
      url: `${server.url}/mcp`,
      allowPrivateNetwork: true,
    };

    yield* Effect.scoped(
      Effect.gen(function* () {
        const pool = yield* makeBotMcpClientPool();
        const result = yield* pool.callTool(handle, config, "echo", { inScope: true });
        assert.equal(result.content[0]?.["text"], 'scope:echo:{"inScope":true}');
        assert.equal(yield* pool.liveClientCount, 1);
        assert.equal(server.state.deletes.length, 0);
      }),
    );

    assert.equal(server.state.deletes.length, 1);
    assert.equal(server.state.initializeCount, 1);
    assert.isTrue(server.state.requests.some((request) => request.method === "POST"));
  }),
);
