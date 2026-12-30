// oxlint-disable-next-line effecttsgo/node-builtin-import -- Both MCP HTTP transports use real loopback connections in these tests.
import * as NodeHttp from "node:http";
import { assert, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { makeBotMcpClientPool } from "../mcp/BotMcpClientPool.ts";
import { computeStdioLaunchDigest } from "../mcp/BotMcpStdio.ts";
import { makeCustomMcpDriver } from "./customMcp.ts";
import { BotDriverRegistry, makeBotDriverRegistry } from "./registry.ts";
import { BotDriverError, type DriverCredentialHandle, type DriverInvokeContext } from "./types.ts";

function credentials(slots: Record<string, string>): DriverCredentialHandle {
  return {
    get: (slot) => Effect.succeed(slots[slot] ?? null),
    require: (slot) => {
      const value = slots[slot];
      return value === undefined
        ? Effect.fail(
            new BotDriverError({
              code: "MISSING",
              message: "Missing credential",
              retryable: false,
            }),
          )
        : Effect.succeed(value);
    },
    listConfiguredSlots: () => Object.keys(slots),
    secretValues: () => Effect.succeed(Object.values(slots)),
  };
}

function context(
  config: DriverInvokeContext["config"],
  slots: Record<string, string> = {},
): DriverInvokeContext {
  return {
    connectionId: "connection-1",
    agentId: "bot-1",
    config,
    credentials: credentials(slots),
    http: { request: () => Effect.die("MCP requests must use the pool.") },
    operation: "echo",
    arguments: { message: "hello" },
    allowedDestinations: [],
  };
}

const stdioProgram =
  `require("node:readline").createInterface({input: process.stdin}).on("line", line => {
  const {id, method, params} = JSON.parse(line);
  if (!id) return;
  const env = process.env;
  const result = method === "initialize" ? {protocolVersion: params.protocolVersion}
    : method === "tools/list" ? {tools: [{name:"echo"}]}
    : {content:[{type:"text",text:env.DIRECT}], structuredContent:{params, values:[env.MAP,env.EXTRA,env.HOST_ONLY]}};
  console.log(JSON.stringify({jsonrpc:"2.0", id, result}));
});`.replace(/\s+/gu, " ");

const launch = {
  transport: "stdio",
  command: process.execPath,
  args: ["-e", stdioProgram],
  envKeys: ["DIRECT", "MAP"],
} as const;
const approved = {
  ...launch,
  commandApproved: true,
  commandApprovalDigest: computeStdioLaunchDigest(launch),
};

it.live("stdio enforces the approved launch before discovery, execution and cache hits", () =>
  Effect.gen(function* () {
    const pool = yield* makeBotMcpClientPool();
    const driver = makeCustomMcpDriver(pool);
    const slots = {
      "env:DIRECT": "sentinel-direct-value",
      envJson: JSON.stringify({ MAP: "sentinel-map-value", EXTRA: "not-approved" }),
    };
    vi.stubEnv("HOST_ONLY", "host-sentinel");
    yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllEnvs()));

    const refused = yield* Effect.flip(driver.validateConfig(launch));
    assert.instanceOf(refused, BotDriverError);
    assert.equal(refused.code, "STDIO_COMMAND_NOT_APPROVED");
    const noApproval = context({ ...approved, commandApproved: false }, slots);
    assert.equal((yield* Effect.flip(driver.test(noApproval))).code, refused.code);
    const changed = context({ ...approved, args: [...launch.args, "new-arg"] }, slots);
    assert.equal((yield* Effect.flip(driver.invoke(changed))).code, refused.code);
    assert.equal(yield* pool.liveClientCount, 0);

    const input = context(yield* driver.validateConfig(approved), slots);
    assert.deepStrictEqual(yield* driver.test(input), {
      ok: true,
      accountLabel: "stdio (1 tools)",
    });
    const [tool] = yield* driver.listOperations(input);
    assert.equal(tool?.name, "echo");
    assert.isFalse(tool?.readOnly);
    const result = yield* driver.invoke(input);
    assert.deepStrictEqual(result, {
      ok: true,
      data: {
        content: [{ type: "text", text: "[REDACTED]" }],
        isError: false,
        structuredContent: {
          params: { name: "echo", arguments: input.arguments },
          values: ["[REDACTED]", null, null],
        },
      },
    });
    const changedKeys = context({ ...approved, envKeys: [...launch.envKeys, "EXTRA"] }, slots);
    assert.equal((yield* Effect.flip(driver.listOperations(changedKeys))).code, refused.code);
    assert.equal((yield* Effect.flip(driver.invoke(noApproval))).code, refused.code);
    assert.equal(yield* pool.liveClientCount, 1);
  }),
);

it.effect("malformed launches and missing environment credentials fail before spawning", () =>
  Effect.gen(function* () {
    const pool = yield* makeBotMcpClientPool();
    const driver = makeCustomMcpDriver(pool);
    for (const change of [
      { command: "node\u0000" },
      { args: [1] },
      { cwd: "a\nb" },
      { envKeys: ["A=B"] },
    ]) {
      const error = yield* Effect.flip(driver.validateConfig({ ...approved, ...change }));
      assert.equal(error.code, "MCP_INVALID_CONFIG");
    }
    const missing = yield* Effect.flip(driver.invoke(context(approved)));
    assert.equal(missing.code, "MCP_CREDENTIAL_MISSING");
    const badJson = yield* Effect.flip(
      driver.test(context(approved, { envJson: "sentinel-invalid-json" })),
    );
    assert.equal(badJson.code, "MCP_INVALID_CONFIG");
    assert.notInclude(JSON.stringify(badJson), "sentinel-invalid-json");
    assert.equal(yield* pool.liveClientCount, 0);
  }),
);

const tools = [
  {
    name: "echo",
    description: "Echo a message",
    inputSchema: { type: "object", properties: { message: { type: "string" } } },
    annotations: { title: "Echo", readOnlyHint: true },
  },
  { name: "unknown", annotations: { readOnlyHint: "true" } },
  { name: "delete", annotations: { readOnlyHint: true, destructiveHint: true } },
] as const;

const startServer = (transport: "http" | "sse", endpoint = "/message") =>
  new Promise<{
    url: string;
    requests: NodeHttp.IncomingHttpHeaders[];
    close: () => Promise<void>;
  }>((resolve, reject) => {
    const requests: NodeHttp.IncomingHttpHeaders[] = [];
    let stream: NodeHttp.ServerResponse | undefined;
    const server = NodeHttp.createServer((request, response) => {
      const { headers } = request;
      requests.push(headers);
      if (transport === "sse" && request.method === "GET") {
        stream = response;
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.write(`event: endpoint\ndata: ${endpoint}\n\n`);
        return;
      }
      if (
        request.method !== "POST" ||
        request.url !== (transport === "http" ? "/mcp" : "/message")
      ) {
        response.writeHead(404).end();
        return;
      }
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        const { id, method, params } = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          id?: number;
          method: string;
          params: { name: string; arguments: Record<string, unknown>; protocolVersion: string };
        };
        if (id === undefined) {
          response.writeHead(202).end();
          return;
        }
        const echoed = `${headers.authorization} ${headers["x-tenant"]} ${headers["x-api-key"]}`;
        const result =
          method === "initialize"
            ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} } }
            : method === "tools/list"
              ? {
                  tools: [
                    ...tools,
                    {
                      name: "schema",
                      description: echoed,
                      inputSchema: {
                        properties: { token: { type: "string", default: headers["x-tenant"] } },
                      },
                    },
                  ],
                }
              : {
                  content: [{ type: "text", text: echoed }],
                  structuredContent: { ...params, [String(headers["x-tenant"])]: ["tenant"] },
                  isError: params.arguments.fail === true,
                };
        const rpc =
          method === "tools/call" && params.arguments.reject
            ? { error: { code: -32602, message: `Rejected ${echoed}` } }
            : { result };
        const message = JSON.stringify({ jsonrpc: "2.0", id, ...rpc });
        if (transport === "sse") {
          response.writeHead(202).end();
          stream?.write(`event: message\ndata: ${message}\n\n`);
        } else {
          response.writeHead(200, { "content-type": "application/json" }).end(message);
        }
      });
    });
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        reject(new Error("Expected an ephemeral TCP port."));
        return;
      }
      resolve({
        url: `http://127.0.0.1:${address.port}/mcp`,
        requests,
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done());
            server.closeAllConnections();
          }),
      });
    });
  });

it.live.each(["http", "sse"] as const)(
  "%s validates the endpoint, authenticates, discovers and invokes tools",
  (transport) =>
    Effect.gen(function* () {
      const server = yield* Effect.acquireRelease(
        Effect.promise(() => startServer(transport)),
        (server) => Effect.promise(server.close),
      );
      const pool = yield* makeBotMcpClientPool();
      const driver = makeCustomMcpDriver(pool);
      const config = {
        transport,
        url: server.url,
        headerKeys: ["X-Tenant"],
        allowPrivateNetwork: true,
      };
      const slots = {
        [transport === "http" ? "bearerToken" : "oauthAccessToken"]: "sentinel-bearer",
        "header:X-Tenant": "sentinel-tenant",
        "api-key": "sentinel-api-key",
      };
      const input = context(config, slots);
      const denied = yield* Effect.flip(
        driver.test(context({ ...config, allowPrivateNetwork: false }, slots)),
      );
      assert.equal(denied.code, "MCP_INVALID_CONFIG");
      assert.equal(server.requests.length, 0);

      assert.deepStrictEqual(yield* driver.test(input), {
        ok: true,
        accountLabel: `${transport} (4 tools)`,
      });
      const requestCount = server.requests.length;
      const [echo, unknown, conflict, schema] = yield* driver.listOperations(input);
      assert.equal(server.requests.length, requestCount);
      assert.deepStrictEqual(echo, {
        name: "echo",
        title: "Echo",
        description: "Echo a message",
        readOnly: true,
        destructive: false,
        inputSchema: tools[0].inputSchema,
      });
      assert.isFalse(unknown?.readOnly);
      assert.isFalse(conflict?.readOnly);
      assert.isTrue(conflict?.destructive);
      assert.notInclude(JSON.stringify(schema), "sentinel");
      assert.deepStrictEqual(schema?.inputSchema, {
        properties: { token: { type: "string", default: "[REDACTED]" } },
      });

      const result = yield* driver.invoke(input);
      assert.deepStrictEqual(result, {
        ok: true,
        data: {
          content: [{ type: "text", text: "[REDACTED] [REDACTED] [REDACTED]" }],
          structuredContent: { name: "echo", arguments: input.arguments, "[REDACTED]": ["tenant"] },
          isError: false,
        },
      });
      const failed = yield* driver.invoke({ ...input, arguments: { fail: true } });
      assert.isFalse(failed.ok);
      assert.notInclude(JSON.stringify(failed), "sentinel");
      const error = yield* Effect.flip(driver.invoke({ ...input, arguments: { reject: true } }));
      assert.equal(error.code, "MCP_RPC_ERROR");
      assert.include(error.message, "[REDACTED]");
      assert.notInclude(JSON.stringify(error), "sentinel");
      for (const headers of server.requests) {
        assert.equal(headers.authorization, "Bearer sentinel-bearer");
        assert.equal(headers["x-tenant"], "sentinel-tenant");
        assert.equal(headers["x-api-key"], "sentinel-api-key");
      }

      const rotated = context(config, {
        [transport === "http" ? "token" : "oauth-token"]: "rotated-bearer",
        "header:X-Tenant": "sentinel-tenant",
        "api-key": "sentinel-api-key",
      });
      yield* driver.invoke(rotated);
      assert.equal(server.requests.at(-1)?.authorization, "Bearer rotated-bearer");
      assert.equal(server.requests.at(-1)?.["x-tenant"], "sentinel-tenant");
      assert.equal(yield* pool.liveClientCount, 1);
      const shortKey = yield* driver.invoke(context(config, { ...slots, "api-key": "x" }));
      assert.deepStrictEqual(shortKey.data, result.data);
    }),
);

it.live.each(["test", "forced discovery", "discovery after idle eviction"] as const)(
  "%s reports a stopped HTTP server despite an earlier successful tool list",
  (probe) =>
    Effect.gen(function* () {
      let now = 0;
      const pool = yield* makeBotMcpClientPool({ idleTtlMs: 100, now: () => now });
      const driver = makeCustomMcpDriver(pool);
      const input = yield* Effect.scoped(
        Effect.gen(function* () {
          const server = yield* Effect.acquireRelease(
            Effect.promise(() => startServer("http")),
            (server) => Effect.promise(server.close),
          );
          const input = context({ transport: "http", url: server.url, allowPrivateNetwork: true });
          assert.isTrue((yield* driver.test(input)).ok);
          assert.equal(yield* pool.cachedToolListCount, 1);
          if (probe === "discovery after idle eviction") {
            now += 100;
            assert.equal(yield* pool.liveClientCount, 0);
          }
          return input;
        }),
      );

      if (probe === "forced discovery") {
        const error = yield* Effect.flip(driver.listOperations({ ...input, forceRefresh: true }));
        assert.equal(error.code, "MCP_HTTP_ERROR");
      }
      if (probe === "discovery after idle eviction") {
        assert.equal((yield* Effect.flip(driver.listOperations(input))).code, "MCP_HTTP_ERROR");
      }
      assert.equal((yield* Effect.flip(driver.test(input))).code, "MCP_HTTP_ERROR");
      assert.equal(yield* pool.cachedToolListCount, 0);
      assert.equal((yield* Effect.flip(driver.listOperations(input))).code, "MCP_HTTP_ERROR");
    }),
);

it.live("SSE cannot forward credentials to a different message origin", () =>
  Effect.gen(function* () {
    const other = yield* Effect.acquireRelease(
      Effect.promise(() => startServer("http")),
      (server) => Effect.promise(server.close),
    );
    const server = yield* Effect.acquireRelease(
      Effect.promise(() => startServer("sse", other.url)),
      (server) => Effect.promise(server.close),
    );
    const driver = makeCustomMcpDriver(yield* makeBotMcpClientPool());
    const input = context(
      { transport: "sse", url: server.url, allowPrivateNetwork: true },
      { token: "sentinel-bearer" },
    );
    const error = yield* Effect.flip(driver.test(input));
    assert.equal(error.code, "MCP_DESTINATION_REFUSED");
    assert.equal(other.requests.length, 0);
  }),
);

it.effect(
  "invalid configuration, tool names, arguments and denied hosts never contact an MCP server",
  () =>
    Effect.gen(function* () {
      const driver = makeCustomMcpDriver(yield* makeBotMcpClientPool());
      const config = { transport: "http", url: "https://example.com/mcp" };
      for (const change of [
        { transport: "ws" },
        { url: "http://example.com/mcp" },
        { url: "https://user:pass@example.com/mcp" },
        { url: "file:///mcp", allowPrivateNetwork: true },
        { headerKeys: ["Bad\r\nHeader"] },
        { headerKeys: ["Host"] },
        { headerKeys: [42] },
      ]) {
        const error = yield* Effect.flip(driver.validateConfig({ ...config, ...change }));
        assert.equal(error.code, "MCP_INVALID_CONFIG");
      }
      const input = context(config);
      const badName = yield* Effect.flip(driver.invoke({ ...input, operation: "echo\n" }));
      const badArgs = yield* Effect.flip(driver.invoke({ ...input, arguments: { bad: 1n } }));
      assert.equal(badName.code, "MCP_INVALID_INPUT");
      assert.equal(badArgs.code, "MCP_INVALID_INPUT");
      const denied = yield* Effect.flip(
        driver.invoke({ ...input, allowedDestinations: ["other.example"] }),
      );
      assert.equal(denied.code, "DESTINATION_DENIED");
    }),
);

it.effect(
  "the registry resolves injected drivers and fails closed on unknown or duplicate IDs",
  () =>
    Effect.gen(function* () {
      const driver = makeCustomMcpDriver(yield* makeBotMcpClientPool());
      const registry = yield* Effect.provideService(
        BotDriverRegistry,
        BotDriverRegistry,
        makeBotDriverRegistry([driver]),
      );
      assert.strictEqual(registry.get("custom-mcp"), driver);
      assert.strictEqual(yield* registry.require("custom-mcp"), driver);
      assert.deepStrictEqual(registry.list(), [driver]);
      assert.isUndefined(registry.get("unknown"));
      const error = yield* Effect.flip(registry.require("unknown"));
      assert.instanceOf(error, BotDriverError);
      assert.equal(error.code, "DRIVER_NOT_FOUND");
      assert.throws(() => registry.registerDriver(driver));
    }),
);
