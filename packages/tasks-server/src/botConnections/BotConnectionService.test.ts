import { assert, it } from "@effect/vitest";
import {
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
  AuthSessionId,
  EnvironmentId,
  MessageId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import {
  BOT_CONNECTIONS_RPC_METHODS as M,
  BotConnectionsRpcGroup,
  BotConnectionId,
  BotConnectionOutboxId,
  type Bot,
  TaskError,
  type BotConnectionPermissions,
  type BotConnectionWriteInput,
  TaskAgentId,
} from "@t3tools/tasks-contracts/v1";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as RpcTest from "effect/rpc/RpcTest";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import {
  AgentToolPolicyRegistry,
  AgentToolPolicyRegistryLive,
  McpInvocationContext,
  runExperimentalFeatureMigrations,
  ServerConfig,
  ProviderRegistry,
  ServerSettingsService,
  ThreadManagementService,
} from "../../../../apps/server/src/extensionApi.ts";
import { CloudManagedEndpointRuntime } from "../../../../apps/server/src/cloud/ManagedEndpointRuntime.ts";
import { DirectEndpoints } from "../../../../apps/server/src/environment/DirectEndpoints.ts";
import {
  gated,
  registerToolCallGate,
  sandboxToolNames,
} from "../../../../apps/server/src/mcp/ToolCallGate.ts";
import { ServerActivation } from "../../../../apps/server/src/serverActivation.ts";
import {
  type ThreadManagementSendInput,
  type ThreadManagementSendResult,
  ThreadManagementThreadNotFoundError,
} from "../../../../apps/server/src/orchestration-v2/ThreadManagementService.ts";
import { BotService } from "../bots/BotService.ts";
import { TASK_MIGRATION_CONTRIBUTION } from "../persistence/migrations/index.ts";
import { BotConnectionBroker } from "./BotConnectionBroker.ts";
import { BotConnectionIngress } from "./BotConnectionIngress.ts";
import { BotSafeHttpClient, type SafeHttpRequest } from "./BotConnectionNetwork.ts";
import * as Owner from "./BotConnectionOwner.ts";
import { BotConnectionRecovery } from "./BotConnectionRecovery.ts";
import { BotConnectionRepository } from "./BotConnectionRepository.ts";
import { BotSecretBackend } from "./BotConnectionSecrets.ts";
import { BotConnectionService } from "./BotConnectionService.ts";
import {
  BOT_CONNECTIONS_RPC_CONTRIBUTION,
  BotConnectionsActivationLive,
  BotConnectionsCoreLive,
} from "./contributions.ts";
import { BotDriverRegistry } from "./drivers/registry.ts";
import { BotOAuthCallbackHttpHandler } from "./httpRoutes.ts";
import { BotMcpClientPool, makeBotMcpClientPoolLive } from "./mcp/BotMcpClientPool.ts";
import { botMcpError, type BotMcpConnectionHandle } from "./mcp/BotMcpTypes.ts";

const agentId = TaskAgentId.make("bot-a");
const other = TaskAgentId.make("bot-b");
const projectId = ProjectId.make("project");
const threadId = ThreadId.make("chat-a");
const providerInstanceId = ProviderInstanceId.make("codex");
const caller = {
  threadId,
  runId: RunId.make("run:chat-a"),
  providerInstanceId,
  clientKind: "thread",
} as const;
const token = "xoxb-bot-A-sentinel";
const accessToken = "xoxb-bot-oauth-sentinel";
const permissions: BotConnectionPermissions = {
  scopes: ["chat", "inbound"],
  operations: ["slack.list_channels", "slack.send_message"],
  allowedGroupIds: [],
  allowedDestinations: [],
  writes: "ask",
};
const slack = {
  agentId,
  kind: "app",
  name: "Team",
  driver: "slack",
  config: { workspaceId: "T1" },
  permissions,
} satisfies BotConnectionWriteInput;
const mcp = {
  agentId,
  driver: "custom-mcp",
  kind: "mcp",
  name: "Research",
  config: { transport: "http", url: "https://93.184.216.34/mcp" },
  permissions: { ...permissions, operations: ["lookup"] },
} satisfies BotConnectionWriteInput;
const credentials = [{ _tag: "replace", slot: "bot-token", value: token }] as const;
const read = (connectionId: BotConnectionId) => ({
  connectionId,
  operation: "slack.list_channels",
  arguments: {},
});

const database = Layer.effectDiscard(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`PRAGMA foreign_keys = ON`;
    yield* runExperimentalFeatureMigrations([TASK_MIGRATION_CONTRIBUTION]);
    const now = "2026-01-02T03:04:05.000Z";
    for (const [agent, thread] of [
      [agentId, threadId],
      [other, "chat-b"],
    ] as const) {
      yield* sql`INSERT INTO task_agents (id,name,enabled,start_statuses_json,start_tags_json,config_json,created_at,updated_at)
        VALUES (${agent},${agent},1,'[]','[]','{}',${now},${now})`;
      yield* sql`INSERT INTO bots (agent_id,thread_id,project_id,allowed_projects_json)
        VALUES (${agent},${thread},${projectId},'["project"]')`;
    }
  }),
).pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })));

function threadHistory(delivered: ThreadManagementSendInput[], unavailable: () => boolean) {
  const history: Pick<
    ThreadManagementService["Service"],
    "getThreadShell" | "getThreadRecords" | "getMessagesById" | "hasReceipt" | "sendToThread"
  > = {
    hasReceipt: (commandId) =>
      Effect.succeed(delivered.some((input) => input.commandId === commandId)),
    sendToThread: (input) =>
      Effect.gen(function* () {
        if (unavailable())
          return yield* new ThreadManagementThreadNotFoundError({
            threadId: input.threadId,
            projectId: input.projectId,
          });
        delivered.push(input);
        return { run: { id: RunId.make(`run:${input.threadId}`) } } as ThreadManagementSendResult;
      }),
    getThreadShell: (id) =>
      Effect.succeed({
        id,
        projectId,
        archivedAt: null,
        deletedAt: null,
        activeRunId: null,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
        forkedFrom: null,
        interactionMode: "default",
        runtimeMode: "full-access",
      } as OrchestrationV2ThreadShell),
    getThreadRecords: (id) =>
      Effect.succeed({
        runs: [
          {
            threadId: id,
            id: RunId.make(`run:${id}`),
            userMessageId:
              delivered.findLast((input) => input.threadId === id)?.messageId ??
              MessageId.make(`user:${id}`),
            status: "running",
            providerInstanceId,
          } as OrchestrationV2Run,
        ] as ReadonlyArray<OrchestrationV2Run>,
      } as OrchestrationV2ThreadProjection),
    getMessagesById: (id, ids) =>
      Effect.succeed(
        new Map(
          ids.map((messageId) => [
            messageId,
            {
              id: messageId,
              threadId: id,
              runId: RunId.make(`run:${id}`),
              role: "user",
              createdBy: messageId.startsWith("bot-inbound:") ? "agent" : "user",
              creationSource: messageId.startsWith("bot-inbound:") ? "server" : "web",
            } as OrchestrationV2ConversationMessage,
          ]),
        ),
      ),
  };
  return Layer.succeed(ThreadManagementService, history as ThreadManagementService["Service"]);
}
const bots: Pick<BotService["Service"], "get"> = {
  get: (id) =>
    Effect.succeed({
      agent: {
        id,
        enabled: true,
        archivedAt: null,
        config: {
          modelSelection: {
            instanceId: id === other ? ProviderInstanceId.make("legacy") : providerInstanceId,
          },
        },
      },
      threadId,
      projectId,
    } as Bot),
};

const response = (request: SafeHttpRequest, payload: unknown) => {
  const bodyText = JSON.stringify(payload);
  return {
    status: 200,
    statusText: "OK",
    headers: {},
    url: request.url,
    bodyText,
    body: new TextEncoder().encode(bodyText),
  };
};
const defaultResponse = (request: SafeHttpRequest) =>
  Effect.succeed(
    response(
      request,
      request.url.includes("oauth.v2.access")
        ? { ok: true, access_token: accessToken, refresh_token: "oauth-refresh", expires_in: 3600 }
        : { ok: true, team_id: "T1", team: "Team", channels: [], ts: "123.45" },
    ),
  );

// The SQL repository, owner, policy registry, broker, secret staging, drivers and MCP
// pool are live. Only the server boundaries (thread history, storage and transports) are fakes.
const fixture = Effect.fn("BotConnectionService.test.fixture")(function* (
  respond: BotSafeHttpClient["Service"]["request"] = defaultResponse,
  options: {
    readonly callbackOrigin?: string;
    readonly devUrl?: URL;
    readonly serveUrl?: string;
    readonly inspectConnector?: CloudManagedEndpointRuntime["Service"]["inspectConnector"];
  } = {},
) {
  const stored = new Map<string, string>();
  const requests: SafeHttpRequest[] = [];
  const handles: BotMcpConnectionHandle[] = [];
  const tools: string[] = [];
  const mcpServer = { online: true };
  const inbox = { unavailable: false, delivered: [] as ThreadManagementSendInput[] };
  const dependencies = Layer.mergeAll(
    database,
    threadHistory(inbox.delivered, () => inbox.unavailable),
    Layer.succeed(BotService, bots as BotService["Service"]),
    Layer.succeed(ProviderRegistry, {
      getProviders: Effect.succeed([
        { instanceId: providerInstanceId, driver: "codex", enabled: true },
        { instanceId: "legacy", driver: "opencode", enabled: true, version: "1.19.0" },
        { instanceId: "modern", driver: "opencode", enabled: true, version: "2.3.0" },
      ]),
    } as unknown as ProviderRegistry["Service"]),
    AgentToolPolicyRegistryLive,
    Digest.layerWebCrypto,
    SecureRandom.layerWebCrypto,
    Layer.succeed(ServerActivation, Effect.never),
    ConfigProvider.layer(
      ConfigProvider.fromEnv({
        env: { T3CODE_BOT_OAUTH_CALLBACK_ORIGIN: options.callbackOrigin ?? "" },
      }),
    ),
    Layer.succeed(CloudManagedEndpointRuntime, {
      applyConfig: () => Effect.succeed({ status: "disabled" }),
      inspectConnector: options.inspectConnector ?? Effect.succeed(null),
      readinessChanged: Stream.empty,
      recoveryRequests: Stream.empty,
      requestRecovery: () => Effect.void,
      restartConnector: () => Effect.succeed(false),
      tunnelConnected: Stream.empty,
      withLinkStateLock: (effect) => effect,
    }),
    Layer.succeed(DirectEndpoints, {
      resolve: () => Effect.die("Unexpected endpoint discovery"),
      resolveAvailable: () =>
        Effect.succeed(
          options.serveUrl ? [{ kind: "tailnet", httpBaseUrl: options.serveUrl }] : [],
        ),
    }),
    Layer.succeed(ServerConfig, {
      host: "127.0.0.1",
      port: 4312,
      devUrl: options.devUrl,
      tailscaleServeEnabled: !!options.serveUrl,
    } as ServerConfig["Service"]),
    ServerSettingsService.layerTest({
      mcpServers: {
        wiki: {
          enabled: true,
          transport: { type: "http", url: "https://wiki.example/mcp", headers: [] },
        },
      },
    }),
    Layer.succeed(BotSecretBackend, {
      get: (key) => Effect.sync(() => stored.get(key) ?? null),
      set: (key, value) =>
        Effect.sync(() => {
          stored.set(key, value);
        }),
      remove: (key) =>
        Effect.sync(() => {
          stored.delete(key);
        }),
      resolveReference: () => Effect.succeed(null),
    }),
    Layer.succeed(BotSafeHttpClient, {
      request: (request) =>
        Effect.suspend(() => {
          requests.push(request);
          return respond(request);
        }),
      requestStream: () => Effect.die("Unexpected streaming request"),
    }),
    makeBotMcpClientPoolLive({
      createClient: (config, handle) =>
        Effect.sync(() => {
          handles.push(handle);
          return {
            transport: config.transport,
            listTools: () => {
              if (!mcpServer.online) {
                return Effect.fail(botMcpError("not_connected", "MCP server is offline."));
              }
              return Effect.succeed([
                {
                  name: "lookup",
                  inputSchema: { type: "object" },
                  annotations: { readOnlyHint: true },
                },
              ]);
            },
            callTool: (name) =>
              Effect.sync(() => {
                tools.push(name);
                return { isError: false, content: [{ type: "text", text: "found" }] };
              }),
            close: () => Effect.void,
          };
        }),
    }),
  );
  const runtime = BotConnectionsActivationLive.pipe(
    Layer.provideMerge(BotConnectionsCoreLive),
    Layer.provideMerge(Owner.layer),
    Layer.provideMerge(dependencies),
  );
  const services = yield* Layer.build(runtime);
  return {
    sql: Context.get(services, SqlClient.SqlClient),
    service: Context.get(services, BotConnectionService),
    inbox,
    registry: Context.get(services, AgentToolPolicyRegistry),
    settings: Context.get(services, ServerSettingsService),
    broker: Context.get(services, BotConnectionBroker),
    repository: Context.get(services, BotConnectionRepository),
    pool: Context.get(services, BotMcpClientPool),
    callback: Context.get(services, BotOAuthCallbackHttpHandler),
    drivers: Context.get(services, BotDriverRegistry),
    ingress: Context.get(services, BotConnectionIngress),
    recovery: Context.get(services, BotConnectionRecovery),
    stored,
    requests,
    handles,
    tools,
    mcpServer,
  };
});

it.effect("activates all ten drivers with exactly five read-scoped RPC methods", () =>
  Effect.gen(function* () {
    const { service, drivers } = yield* fixture();
    const client = yield* RpcTest.makeClient(BotConnectionsRpcGroup).pipe(
      Effect.provide(
        BOT_CONNECTIONS_RPC_CONTRIBUTION.handlers({ currentSessionId: AuthSessionId.make("test") }),
      ),
      Effect.provideService(BotConnectionService, service),
    );
    const entries = yield* client[M.catalog]({});
    assert.lengthOf(entries, 10);
    assert.sameMembers(
      drivers.list().map((driver) => driver.id),
      entries.map((entry) => entry.id),
    );
    for (const entry of entries) {
      const driver = yield* drivers.require(entry.id);
      assert.equal(driver.capabilities.supportsOAuth, entry.authModes.includes("oauth"), entry.id);
      assert.equal(
        driver.capabilities.supportsToolDiscovery,
        entry.supportsToolDiscovery,
        entry.id,
      );
      if (entry.kind !== "app") continue;
      const config =
        entry.id === "slack"
          ? slack.config
          : entry.id === "jira"
            ? { siteUrl: "https://example.atlassian.net" }
            : {};
      const { id } = yield* client[M.save]({
        ...slack,
        name: entry.name,
        driver: entry.id,
        config,
      });
      const operations = yield* client[M.discoverTools]({ id });
      const names = operations
        .map((op) => op.name)
        .filter((name) => name.startsWith(entry.id + "."));
      assert.sameMembers(names, [...entry.defaultOperations], entry.id);
    }
    const reads = new Set<string>([M.availability, M.list, M.status, M.activity, M.subscribe]);
    assert.lengthOf(Object.keys(BOT_CONNECTIONS_RPC_CONTRIBUTION.requiredScopes), 27);
    for (const method of Object.values(M)) {
      assert.equal(
        BOT_CONNECTIONS_RPC_CONTRIBUTION.requiredScopes[method],
        reads.has(method) ? AuthOrchestrationReadScope : AuthProvidersManageScope,
      );
    }
    assert.isNull((yield* client[M.availability]({})).webhookBaseUrl);
    assert.deepStrictEqual((yield* client[M.availability]({})).strictIsolationSupportedProviders, [
      "codex",
      "modern",
    ]);
    assert.lengthOf((yield* client[M.status]({ agentId })).connections, 8);
  }),
);

it.effect("rejects strict policy on an OpenCode 1 instance even when version 2 is available", () =>
  Effect.gen(function* () {
    const { service } = yield* fixture();
    const before = (yield* service.status({ agentId: other })).policy;
    const failure = yield* Effect.flip(service.setPolicy({ agentId: other, mode: "selected" }));
    assert.equal(failure.code, "INVALID_INPUT");
    assert.include(failure.message, "OpenCode 2");
    assert.deepStrictEqual((yield* service.status({ agentId: other })).policy, before);
    yield* service.setPolicy({ agentId: other, mode: "inherit" });
  }),
);

it.effect("rejects one of two concurrent policy edits based on the same revision", () =>
  Effect.gen(function* () {
    const { service } = yield* fixture();
    const { revision: expectedRevision } = (yield* service.status({ agentId })).policy;
    const results = yield* Effect.forEach(
      ["selected", "inherit"] as const,
      (mode) => Effect.result(service.setPolicy({ agentId, mode, expectedRevision })),
      { concurrency: "unbounded" },
    );
    const saved = results.find(Result.isSuccess);
    const conflict = results.find(Result.isFailure);
    assert.isDefined(saved);
    assert.isDefined(conflict);
    assert.equal(conflict.failure.code, "CONFLICT");
    assert.equal(saved.success.revision, expectedRevision + 1);
    assert.deepStrictEqual((yield* service.status({ agentId })).policy, saved.success);
  }),
);

it.effect(
  "resolves policy switches immediately and rejects drift in a selected workspace server",
  () =>
    Effect.gen(function* () {
      const { service, registry, settings } = yield* fixture();
      const resolve = registry.resolve({ threadId, projectId, providerInstanceId });
      assert.equal((yield* service.status({ agentId })).policy.mode, "dedicated");
      const dedicated = yield* resolve;
      assert.isTrue(dedicated.requireStrictIsolation);
      assert.deepStrictEqual(dedicated.allowedConfiguredServerNames, []);
      const [server] = yield* service.listLinkableServers({ agentId });
      assert.isDefined(server);
      assert.equal(server.serverName, "wiki");
      assert.equal(server.sourceScope, "environment");
      assert.notInclude(JSON.stringify(server), "https://wiki.example");
      assert.deepStrictEqual(yield* service.listLinkableServers({ agentId }), [server]);
      const approval = {
        agentId,
        serverName: server.serverName,
        sourceScope: server.sourceScope,
        sourceProjectId: server.sourceProjectId,
        approvedConfigDigest: server.configDigest,
        permissions,
      };
      const link = yield* service.linkServer(approval);
      yield* service.setPolicy({ agentId, mode: "selected" });
      const selected = yield* resolve;
      assert.notEqual(selected.revision, dedicated.revision);
      assert.deepStrictEqual(selected.allowedConfiguredServerNames, ["wiki"]);
      assert.isTrue(selected.suppressNativeServers);
      yield* settings.updateProjectMcpServer(projectId, "wiki", {
        enabled: true,
        transport: { type: "http", url: "https://override.example/mcp", headers: [] },
      });
      const drifted = yield* resolve;
      assert.notEqual(drifted.revision, selected.revision);
      assert.deepStrictEqual(drifted.allowedConfiguredServerNames, []);
      assert.equal((yield* Effect.flip(service.linkServer(approval))).code, "CONFIG_CHANGED");
      yield* settings.updateProjectMcpServer(projectId, "wiki", null);
      assert.deepStrictEqual((yield* resolve).allowedConfiguredServerNames, ["wiki"]);
      yield* service.unlinkServer({ id: link.id });
      assert.deepStrictEqual((yield* resolve).allowedConfiguredServerNames, []);
      yield* service.setPolicy({ agentId, mode: "inherit" });
      const inherited = yield* resolve;
      assert.isFalse(inherited.suppressNativeServers);
      assert.isNull(inherited.allowedConfiguredServerNames);
      assert.isFalse(
        (yield* registry.resolve({
          threadId: ThreadId.make("ordinary"),
          projectId,
          providerInstanceId,
        })).requireStrictIsolation,
      );
    }),
);

it.effect(
  "publishes scoped changes, redacts Slack secrets, isolates callers and revokes an in-flight call",
  () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const { service, broker, requests } = yield* fixture((request) =>
        request.url.includes("conversations.list")
          ? Effect.andThen(Deferred.succeed(started, undefined), Effect.never)
          : defaultResponse(request),
      );
      const changes = yield* service
        .subscribe({ agentId })
        .pipe(Stream.take(4), Stream.runCollect, Effect.forkChild({ startImmediately: true }));
      const { id: otherId } = yield* service.save({ ...slack, agentId: other, credentials });
      const { id } = yield* service.save(slack);
      const updated = yield* service.setCredentials({ id, credentials });
      assert.isTrue(
        updated.credentials.some((slot) => slot.slot === "bot-token" && slot.configured),
      );
      const tested = yield* service.test({ id });
      assert.isTrue(tested.ok);
      assert.equal(tested.connection.status, "connected");
      assert.isNotNull(tested.connection.lastCheckedAt);
      assert.isNull(tested.connection.lastErrorCode);
      assert.equal(requests[0]?.headers?.Authorization, `Bearer ${token}`);
      const listed = yield* service.list({ agentId });
      assert.deepStrictEqual(listed, [yield* service.get({ id })]);
      assert.notInclude(JSON.stringify(listed), token);
      assert.notInclude(JSON.stringify(listed), "storeKey");
      assert.deepStrictEqual(
        (yield* broker.listConnections(caller)).map((row) => row.id),
        [id],
      );
      assert.equal(
        (yield* Effect.flip(broker.invokeOperation(caller, read(otherId)))).code,
        "CONNECTION_DENIED",
      );
      assert.equal((yield* Effect.flip(service.save({ ...slack, id: otherId }))).code, "NOT_FOUND");
      assert.lengthOf(requests, 1);
      const running = yield* broker
        .invokeOperation(caller, read(id))
        .pipe(Effect.flip, Effect.forkChild);
      yield* Deferred.await(started);
      yield* service.setEnabled({ id, enabled: false });
      assert.equal((yield* Fiber.join(running)).code, "LEASE_REVOKED");
      assert.equal(
        (yield* Effect.flip(broker.invokeOperation(caller, read(id)))).code,
        "CONNECTION_DISABLED",
      );
      assert.deepStrictEqual(yield* broker.listConnections(caller), []);
      const received = yield* Fiber.join(changes);
      assert.deepStrictEqual(
        received.map((event) => event.kind),
        ["connection", "credentials", "connection", "connection"],
      );
      assert.isTrue(
        received.every((event) => event.agentId === agentId && event.connectionId === id),
      );
      yield* service.setEnabled({ id, enabled: true });
      assert.deepStrictEqual(
        (yield* broker.listConnections(caller)).map((row) => row.id),
        [id],
      );
      yield* service.clearCredentials({ id });
      const missing = yield* service.test({ id });
      assert.equal(missing.connection.status, "needs-auth");
      yield* service.remove({ id });
      assert.isNull(yield* service.get({ id }));
      assert.lengthOf(yield* service.list({}), 1);
    }),
);

it.effect("rolls back staged secrets on SQL conflicts and serializes rotations", () =>
  Effect.gen(function* () {
    const { service, stored, requests } = yield* fixture();
    const { id } = yield* service.save({ ...slack, credentials });
    const before = [...stored];
    const duplicate = yield* Effect.flip(service.save({ ...slack, credentials }));
    assert.equal(duplicate.code, "CONFLICT");
    assert.deepStrictEqual([...stored], before);
    const rotated = yield* Effect.forEach(
      ["new-A", "new-B"],
      (value) =>
        service.setCredentials({
          id,
          credentials: [{ _tag: "replace", slot: "bot-token", value }],
        }),
      { concurrency: "unbounded" },
    );
    const latest = yield* service.get({ id });
    assert.isNotNull(latest);
    assert.notEqual(rotated[0]?.revision, rotated[1]?.revision);
    assert.isTrue((yield* service.test({ id })).ok);
    assert.equal(
      requests[0]?.headers?.Authorization,
      rotated[0]?.revision === latest.revision ? "Bearer new-A" : "Bearer new-B",
    );
  }),
);

it.effect(
  "keeps a slow probe from overwriting a disabled connection and drops provider error text",
  () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const { service } = yield* fixture((request) =>
        Effect.gen(function* () {
          yield* Deferred.succeed(started, undefined);
          yield* Deferred.await(release);
          return response(request, { ok: false, error: token });
        }),
      );
      const { id } = yield* service.save({ ...slack, credentials });
      const probe = yield* service.test({ id }).pipe(Effect.flip, Effect.forkChild);
      yield* Deferred.await(started);
      yield* service.setEnabled({ id, enabled: false });
      yield* Deferred.succeed(release, undefined);
      assert.equal((yield* Fiber.join(probe)).code, "CONFLICT");
      assert.equal((yield* service.get({ id }))?.status, "disabled");
      yield* service.setEnabled({ id, enabled: true });
      const result = yield* service.test({ id });
      assert.isFalse(result.ok);
      assert.isNotNull(result.errorCode);
      assert.notInclude(JSON.stringify(result), token);
      assert.notInclude(JSON.stringify(yield* service.status({ agentId })), token);
    }),
);

it.effect("fails explicit discovery when an MCP server goes offline with tools still cached", () =>
  Effect.gen(function* () {
    const { service, pool, mcpServer } = yield* fixture();
    const { id } = yield* service.save(mcp);
    assert.deepStrictEqual(
      (yield* service.discoverTools({ id })).map((tool) => tool.name),
      ["lookup"],
    );
    assert.equal(yield* pool.cachedToolListCount, 1);
    assert.equal((yield* service.get({ id }))?.status, "connected");

    mcpServer.online = false;
    const error = yield* Effect.flip(service.discoverTools({ id }));
    assert.instanceOf(error, TaskError);
    assert.equal(error.code, "DRIVER_ERROR");
    const connection = yield* service.get({ id });
    assert.equal(connection?.status, "error");
    assert.equal(connection?.lastErrorCode, error.code);
    assert.equal(yield* pool.cachedToolListCount, 0);
  }),
);

it.effect(
  "shares one live MCP session across health, discovery and broker calls until invalidation",
  () =>
    Effect.gen(function* () {
      const { service, pool, broker, handles, tools } = yield* fixture();
      const saved = yield* service.save(mcp);
      const { id } = saved;
      assert.isTrue((yield* service.test({ id })).ok);
      assert.deepStrictEqual(
        (yield* service.discoverTools({ id })).map((tool) => tool.name),
        ["lookup"],
      );
      const lookup = broker.invokeOperation(caller, {
        connectionId: id,
        operation: "lookup",
        arguments: {},
      });
      yield* lookup;
      assert.deepStrictEqual(tools, ["lookup"]);
      assert.lengthOf(handles, 1);
      assert.deepInclude(handles[0], {
        agentId,
        connectionId: id,
        revision: saved.revision,
        secretRevision: saved.secretRevision,
      });
      assert.equal(yield* pool.liveClientCount, 1);
      yield* service.setCredentials({
        id,
        credentials: [{ _tag: "replace", slot: "token", value: token }],
      });
      assert.equal(yield* pool.liveClientCount, 0);
      yield* lookup;
      assert.lengthOf(handles, 2);
      yield* service.setPolicy({ agentId, mode: "selected" });
      assert.equal(yield* pool.liveClientCount, 0);
      yield* lookup;
      const [approved] = yield* service.listLinkableServers({ agentId });
      assert.isDefined(approved);
      yield* service.linkServer({
        agentId,
        sourceScope: approved.sourceScope,
        serverName: approved.serverName,
        approvedConfigDigest: approved.configDigest,
        permissions,
      });
      assert.equal(yield* pool.liveClientCount, 0);
      yield* lookup;
      yield* service.remove({ id });
      assert.equal(yield* pool.liveClientCount, 0);
      yield* Effect.flip(lookup);
    }),
);

it.effect(
  "executes a configured HTTP read through the broker and prevents inline credentials",
  () =>
    Effect.gen(function* () {
      const { service, broker, requests } = yield* fixture();
      const config = {
        baseUrl: "https://api.example.com/v1",
        authType: "none",
        operations: [
          {
            name: "weather",
            description: "Weather",
            method: "GET",
            pathTemplate: "/weather",
            readOnly: true,
          },
        ],
      };
      const input = {
        agentId,
        driver: "custom-http",
        kind: "http",
        name: "Weather",
        config,
        permissions: { ...permissions, operations: ["weather"] },
      } as const;
      yield* Effect.flip(
        service.save({ ...input, config: { ...config, defaultHeaders: { Authorization: token } } }),
      );
      const { id } = yield* service.save(input);
      assert.deepStrictEqual(
        (yield* service.discoverTools({ id })).map((op) => op.name),
        ["weather"],
      );
      yield* broker.invokeOperation(caller, {
        connectionId: id,
        operation: "weather",
        arguments: {},
      });
      assert.equal(requests[0]?.url, "https://api.example.com/v1/weather");
    }),
);

it.effect(
  "uses trusted OAuth callback state, commits only a grant reference and disconnects it",
  () =>
    Effect.gen(function* () {
      const { service, callback, requests, broker, stored, sql, repository } = yield* fixture();
      const session = AuthSessionId.make("session");
      const { id } = yield* service.save({
        ...slack,
        credentials: [
          { _tag: "replace", slot: "oauth-client-id", value: "client-id" },
          { _tag: "replace", slot: "oauth-client-secret", value: "secret-client-value" },
        ],
      });
      const oauth = { connectionId: id };
      assert.equal((yield* service.availability()).oauthCallbackBaseUrl, "http://127.0.0.1:4312");
      const unreachable = yield* Effect.flip(
        service.startOAuth({ id, remoteClient: true }, session),
      );
      assert.equal(unreachable.code, "OAUTH_CALLBACK_NOT_REACHABLE");
      assert.include(unreachable.message, "HTTPS");
      assert.equal((yield* service.oauthStatus(oauth)).state, "idle");
      yield* Effect.flip(
        service.startOAuth({ id, redirectUri: "https://another.example/callback" }, session),
      );
      const begin = service.startOAuth({ id, scopes: ["channels:read"] }, session);
      const attempt = yield* begin;
      assert.isNotNull(attempt.authorizationUrl);
      const url = new URL(attempt.authorizationUrl);
      const state = url.searchParams.get("state");
      assert.isNotNull(state);
      assert.equal(
        url.searchParams.get("redirect_uri"),
        "http://127.0.0.1:4312/api/extensions/upcomputer.tasks/bot-oauth/slack/callback",
      );
      assert.isNull((yield* service.oauthStatus(oauth)).authorizationUrl);
      const finish = callback.handleCallback({ driver: "slack", state, code: "oauth-code" });
      yield* finish;
      assert.isTrue(Result.isFailure(yield* Effect.result(finish)));
      assert.equal((yield* service.oauthStatus(oauth)).state, "connected");
      yield* broker.invokeOperation(caller, read(id));
      assert.equal(requests.at(-1)?.headers?.Authorization, `Bearer ${accessToken}`);
      const original = (yield* repository.getConnection(id))!.secrets.find(
        (slot) => slot.sourceKind === "oauth",
      )!;
      const before = stored.get(original.storeKey);
      assert.isDefined(before);
      const replaceGrant = Effect.gen(function* () {
        const next = yield* begin;
        const state = new URL(next.authorizationUrl!).searchParams.get("state")!;
        yield* callback.handleCallback({ driver: "slack", state, code: "new-code" });
      });
      yield* sql`CREATE TRIGGER reject_grant BEFORE INSERT ON bot_connection_secrets
        WHEN NEW.source_kind = 'oauth' BEGIN SELECT RAISE(FAIL, 'refused'); END`;
      yield* Effect.flip(replaceGrant);
      assert.equal(stored.get(original.storeKey), before);
      yield* broker.invokeOperation(caller, read(id));
      assert.equal(requests.at(-1)?.headers?.Authorization, `Bearer ${accessToken}`);
      yield* sql`DROP TRIGGER reject_grant`;
      yield* replaceGrant;
      const replacement = (yield* repository.getConnection(id))!.secrets.find(
        (slot) => slot.sourceKind === "oauth",
      )!;
      assert.notEqual(replacement.storeKey, original.storeKey);
      assert.isFalse(stored.has(original.storeKey));
      assert.isTrue(stored.has(replacement.storeKey));
      const status = JSON.stringify(yield* service.status({ agentId }));
      for (const value of [accessToken, "oauth-refresh", "secret-client-value", "storeKey"])
        assert.notInclude(status, value);
      assert.equal((yield* service.disconnectOAuth(oauth)).state, "idle");
      assert.isFalse((yield* service.test({ id })).ok);
      const retry = yield* begin;
      assert.isNotNull(retry.authorizationUrl);
      assert.equal((yield* service.cancelOAuth(oauth)).state, "idle");
      assert.isTrue(
        Result.isFailure(
          yield* Effect.result(
            callback.handleCallback({
              driver: "slack",
              state: new URL(retry.authorizationUrl).searchParams.get("state")!,
              code: "stale",
            }),
          ),
        ),
      );
    }),
);

it.effect("uses only the configured HTTPS callback origin for remote OAuth", () =>
  Effect.gen(function* () {
    const origin = "https://bots.example.com:8443";
    const { service } = yield* fixture(defaultResponse, { callbackOrigin: origin + "/" });
    const session = AuthSessionId.make("remote");
    const { id } = yield* service.save({
      ...slack,
      credentials: [{ _tag: "replace", slot: "oauth-client-id", value: "client-id" }],
    });
    assert.equal((yield* service.availability()).oauthCallbackBaseUrl, origin);
    const path = "/api/extensions/upcomputer.tasks/bot-oauth/slack/callback";
    const rejected = yield* Effect.flip(
      service.startOAuth(
        {
          id,
          remoteClient: true,
          redirectUri: `https://another.example.com${path}`,
        },
        session,
      ),
    );
    assert.equal(rejected.code, "INVALID_CONFIG");
    const redirectUri = origin + path;
    const result = yield* service.startOAuth({ id, remoteClient: true, redirectUri }, session);
    assert.isNotNull(result.authorizationUrl);
    assert.equal(new URL(result.authorizationUrl).searchParams.get("redirect_uri"), redirectUri);
  }),
);

it.effect("pins the active Puku Connect callback through the OAuth token exchange", () =>
  Effect.gen(function* () {
    let hostname = "bot-tunnel.example.com";
    let readyConnections = 0;
    const serveUrl = "https://server.tailnet.ts.net";
    const { service, callback, requests } = yield* fixture(defaultResponse, {
      devUrl: new URL("http://localhost:3000"),
      serveUrl,
      inspectConnector: Effect.sync(() => ({
        pid: 1,
        readyConnections,
        hostname,
        origin: "http://localhost:3000",
        protocol: null,
      })),
    });
    const { id } = yield* service.save({
      ...slack,
      credentials: [{ _tag: "replace", slot: "oauth-client-id", value: "client-id" }],
    });
    const origin = `https://${hostname}`;
    assert.equal((yield* service.availability()).oauthCallbackBaseUrl, serveUrl);
    readyConnections = 1;
    assert.equal((yield* service.availability()).oauthCallbackBaseUrl, origin);
    const start = yield* service.startOAuth(
      { id, remoteClient: true },
      AuthSessionId.make("remote"),
    );
    assert.isNotNull(start.authorizationUrl);
    const params = new URL(start.authorizationUrl).searchParams;
    const state = params.get("state");
    assert.isNotNull(state);
    const redirectUri = `${origin}/api/extensions/upcomputer.tasks/bot-oauth/slack/callback`;
    assert.equal(params.get("redirect_uri"), redirectUri);
    hostname = "new-tunnel.example.com";
    assert.equal((yield* service.availability()).oauthCallbackBaseUrl, `https://${hostname}`);
    yield* callback.handleCallback({ driver: "slack", state, code: "oauth-code" });
    assert.equal(new URLSearchParams(String(requests[0]?.body)).get("redirect_uri"), redirectUri);
  }),
);

it.effect("refuses loopback, insecure or misconfigured callbacks for remote sign-in", () =>
  Effect.gen(function* () {
    for (const options of [
      { devUrl: new URL("http://localhost:3000") },
      { devUrl: new URL("https://[::1]:4000") },
      { devUrl: new URL("http://remote.example.com") },
      { callbackOrigin: "http://remote.example.com" },
      { callbackOrigin: "https://user:password@remote.example.com" },
      { callbackOrigin: "https://remote.example.com/?token=private" },
    ]) {
      const { service } = yield* fixture(defaultResponse, options);
      if (options.callbackOrigin)
        assert.isNull((yield* service.availability()).oauthCallbackBaseUrl);
      const { id } = yield* service.save(slack);
      const error = yield* Effect.flip(
        service.startOAuth({ id, remoteClient: true }, AuthSessionId.make("remote")),
      );
      assert.equal(error.code, "OAUTH_CALLBACK_NOT_REACHABLE");
    }
  }),
);

it.effect("cancels a pending token exchange without waiting on the issuer", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const { service, callback, stored } = yield* fixture((request) =>
      Effect.gen(function* () {
        yield* Deferred.succeed(started, undefined);
        yield* Deferred.await(release);
        return yield* defaultResponse(request);
      }),
    );
    const { id } = yield* service.save({
      ...slack,
      credentials: [{ _tag: "replace", slot: "oauth-client-id", value: "client-id" }],
    });
    const attempt = yield* service.startOAuth({ id }, AuthSessionId.make("session"));
    assert.isNotNull(attempt.authorizationUrl);
    const state = new URL(attempt.authorizationUrl).searchParams.get("state");
    assert.isNotNull(state);
    const exchange = yield* callback
      .handleCallback({ driver: "slack", state, code: "oauth-code" })
      .pipe(Effect.result, Effect.forkChild);
    yield* Deferred.await(started);
    yield* service.setEnabled({ id, enabled: false });
    yield* Deferred.succeed(release, undefined);
    assert.isTrue(Result.isFailure(yield* Fiber.join(exchange)));
    assert.equal((yield* service.oauthStatus({ connectionId: id })).state, "idle");
    assert.notInclude(JSON.stringify([...stored]), accessToken);
  }),
);

it.effect("recovery reauthorizes approved writes and denies stale revisions before dispatch", () =>
  Effect.gen(function* () {
    const { service, broker, requests, repository, recovery } = yield* fixture();
    const { id: connectionId } = yield* service.save({ ...slack, credentials });
    const prepare = Effect.fnUntraced(function* (requestId: string) {
      const queued = yield* broker.invokeOperation(caller, {
        connectionId,
        requestId,
        operation: "slack.send_message",
        arguments: { channel: "C1", text: "send once" },
      });
      if (!("status" in queued)) return assert.fail("Expected an approval");
      // Simulate process exit between a durable approval and the actual send.
      yield* repository.transitionOutbox({
        connectionId,
        outboxId: queued.outboxId,
        expectedStatus: "awaiting-approval",
        status: "approved",
        now: "2026-01-02T03:04:05.000Z",
      });
      return queued.outboxId;
    });
    const first = yield* prepare("first");
    yield* recovery.sweep;
    assert.equal((yield* repository.getOutbox(first))?.status, "sent");
    assert.lengthOf(requests, 1);
    const stale = yield* prepare("stale");
    yield* service.clearCredentials({ id: connectionId });
    yield* recovery.sweep;
    assert.equal((yield* repository.getOutbox(stale))?.status, "failed");
    assert.lengthOf(requests, 1);
  }),
);

it.effect(
  "routes a verified webhook through delivery, retries once and isolates the inbound turn",
  () =>
    Effect.gen(function* () {
      const { service, ingress, inbox, registry } = yield* fixture();
      const resolve = registry.resolve({ threadId, projectId, providerInstanceId });
      yield* service.setPolicy({ agentId, mode: "inherit" });
      assert.isFalse((yield* resolve).requireStrictIsolation);
      const { id: connectionId } = yield* service.save({
        agentId,
        kind: "app",
        driver: "telegram",
        name: "Inbox",
        config: {},
        permissions,
        credentials: [{ _tag: "replace", slot: "webhook-secret", value: "inbound-sentinel" }],
      });
      const binding = yield* service.saveBinding({
        connectionId,
        externalChannelId: "42",
        replyPolicy: "inbox",
      });
      const webhook = {
        hookId: binding.publicHookId,
        headers: { "x-telegram-bot-api-secret-token": "inbound-sentinel" },
        query: {},
        rawBody: new TextEncoder().encode(
          JSON.stringify({
            update_id: 111,
            message: {
              message_id: 123,
              chat: { id: 42 },
              from: { id: 8 },
              text: "private message",
            },
          }),
        ),
      };
      const nextDelivery = service.subscribe({ agentId }).pipe(
        Stream.filter((change) => change.kind === "delivery"),
        Stream.take(2),
        Stream.runCollect,
      );
      inbox.unavailable = true;
      const failed = yield* nextDelivery.pipe(Effect.forkChild({ startImmediately: true }));
      assert.equal((yield* ingress.handleInboundWebhook(webhook)).status, 202);
      yield* Fiber.join(failed);
      const [delivery] = (yield* service.activity({ agentId })).deliveries;
      assert.isDefined(delivery);
      assert.equal(delivery.state, "failed");
      inbox.unavailable = false;
      const retried = yield* nextDelivery.pipe(Effect.forkChild({ startImmediately: true }));
      const queued = yield* service.retryDelivery({ id: delivery.id });
      assert.equal(queued.state, "queued");
      assert.notProperty(queued, "payload");
      yield* Fiber.join(retried);
      assert.equal((yield* ingress.handleInboundWebhook(webhook)).status, 200);
      assert.lengthOf(inbox.delivered, 1);
      assert.include(inbox.delivered[0]?.text, "private message");
      const result = yield* service.activity({ connectionId });
      assert.equal(result.deliveries[0]?.state, "completed");
      assert.notInclude(JSON.stringify(result), "private message");
      const inbound = yield* resolve;
      assert.isTrue(inbound.requireStrictIsolation);
      assert.include(inbound.revision, "bot-inbound");
      assert.deepStrictEqual(inbound.allowedConfiguredServerNames, []);
      assert.equal(
        (yield* Effect.flip(service.retryDelivery({ id: delivery.id }))).code,
        "CONFLICT",
      );
      yield* service.removeBinding({ id: binding.id });
      assert.lengthOf((yield* service.status({ agentId })).bindings, 0);
      assert.equal((yield* ingress.handleInboundWebhook(webhook)).status, 404);
    }),
);

const insertSentWrites = Effect.fn("BotConnectionService.test.insertSentWrites")(function* (
  repository: BotConnectionRepository["Service"],
  connectionId: BotConnectionId,
  count: number,
  now: string,
) {
  for (let i = 0; i < count; i++) {
    yield* repository.insertOutboxIfNew({
      connectionId,
      operation: "slack.send_message",
      requestArgs: { text: "private body" },
      id: BotConnectionOutboxId.make(`sent-${i}`),
      idempotencyKey: `sent-${i}`,
      status: "sent",
      now,
    });
  }
});

it.effect("prepends every pending approval outside the activity history limit", () =>
  Effect.gen(function* () {
    const { service, repository } = yield* fixture();
    const { id: connectionId } = yield* service.save(slack);
    const write = {
      connectionId,
      operation: "slack.send_message",
      requestArgs: { text: "private body" },
      status: "awaiting-approval",
      id: BotConnectionOutboxId.make("oldest"),
      idempotencyKey: "oldest",
      now: "2026-01-02T03:04:05.000Z",
    } as const;
    yield* repository.insertOutboxIfNew(write);
    yield* insertSentWrites(repository, connectionId, 205, "2026-01-02T04:04:05.000Z");
    for (const limit of [30, 200]) {
      const activity = yield* service.activity({ agentId, limit });
      assert.deepStrictEqual(
        activity.pendingApprovals?.map((row) => row.id),
        [write.id],
      );
      assert.equal(activity.outbox[0]?.id, write.id);
      assert.lengthOf(activity.outbox, limit + 1);
      assert.notInclude(JSON.stringify(activity), "private body");
    }
    yield* repository.insertOutboxIfNew({
      ...write,
      id: BotConnectionOutboxId.make("newest"),
      idempotencyKey: "newest",
      now: "2026-01-02T05:04:05.000Z",
    });
    for (const query of [{}, { agentId }, { connectionId }, { connectionId, agentId }]) {
      const activity = yield* service.activity({ ...query, limit: 1 });
      assert.deepStrictEqual(
        activity.pendingApprovals?.map((row) => row.id),
        ["oldest", "newest"],
      );
      assert.deepStrictEqual(
        activity.outbox.map((row) => row.status),
        ["awaiting-approval", "awaiting-approval", "sent"],
      );
    }
    const unrelated = yield* service.activity({ agentId: other, connectionId });
    assert.isEmpty(unrelated.outbox);
    assert.deepStrictEqual(unrelated.pendingApprovals, []);
  }),
);

it.effect("shows an old approval first in activity when its send becomes ambiguous", () =>
  Effect.gen(function* () {
    const { service, broker, repository } = yield* fixture((request) =>
      Effect.succeed({ ...response(request, { ok: false }), status: 503 }),
    );
    const { id: connectionId } = yield* service.save({ ...slack, credentials });
    const queued = yield* broker.invokeOperation(caller, {
      connectionId,
      operation: "slack.send_message",
      requestId: "oldest",
      arguments: { channel: "C1", text: "private body" },
    });
    if (!("status" in queued)) return assert.fail("Expected an approval");
    assert.equal(queued.status, "awaiting-approval");
    yield* TestClock.adjust("1 second");
    yield* insertSentWrites(repository, connectionId, 205, DateTime.formatIso(yield* DateTime.now));
    yield* TestClock.adjust("1 second");
    const error = yield* Effect.flip(service.approveAction({ id: queued.outboxId }));
    assert.equal(error.code, "WRITE_AMBIGUOUS");

    for (const limit of [30, 200]) {
      const activity = yield* service.activity({ agentId, limit });
      assert.deepStrictEqual(activity.pendingApprovals, []);
      assert.lengthOf(activity.outbox, limit);
      assert.deepInclude(activity.outbox[0], { id: queued.outboxId, status: "ambiguous" });
      assert.notInclude(JSON.stringify(activity), "private body");
    }
  }),
);

it.effect("executes approvals once and keeps request bodies out of every activity view", () =>
  Effect.gen(function* () {
    const { service, broker, requests } = yield* fixture();
    const { id: connectionId } = yield* service.save({ ...slack, credentials });
    const queue = (requestId: string) =>
      broker.invokeOperation(caller, {
        connectionId,
        operation: "slack.send_message",
        requestId,
        arguments: { channel: "C1", text: "private body" },
      });
    const first = yield* queue("first");
    if (!("status" in first)) return assert.fail("Expected an approval");
    assert.equal(first.status, "awaiting-approval");
    assert.lengthOf(requests, 0);
    assert.equal((yield* service.approveAction({ id: first.outboxId })).status, "sent");
    const second = yield* queue("second");
    if (!("status" in second)) return assert.fail("Expected a second approval");
    assert.equal((yield* service.rejectAction({ id: second.outboxId })).status, "rejected");
    assert.lengthOf(requests, 1);
    for (const query of [{}, { agentId }, { connectionId }, { connectionId, agentId }]) {
      const activity = yield* service.activity(query);
      assert.lengthOf(activity.outbox, 2);
      assert.notInclude(JSON.stringify(activity), "private body");
      assert.notInclude(JSON.stringify(activity), token);
    }
    assert.lengthOf((yield* service.activity({ agentId: other, connectionId })).outbox, 0);
  }),
);

it.effect("combines independent write gates, short-circuits denials and cleans up each scope", () =>
  Effect.gen(function* () {
    const calls: string[] = [];
    const write = gated({}, { write: () => Effect.sync(() => calls.push("write")) }).write as (
      params: unknown,
    ) => Effect.Effect<unknown, Error, McpInvocationContext>;
    const invoke = Effect.asVoid(write({}));
    const initial = sandboxToolNames();
    let denyFirst = false;
    let denySecond = false;
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* registerToolCallGate(
          () =>
            Effect.sync(() => {
              calls.push("bots");
              return denyFirst ? "first" : null;
            }),
          ["bot_write"],
        );
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* registerToolCallGate(
              () =>
                Effect.sync(() => {
                  calls.push("connections");
                  return denySecond ? "second" : null;
                }),
              ["connection_write", "invalid name"],
            );
            assert.sameMembers(sandboxToolNames(), [...initial, "bot_write", "connection_write"]);
            yield* invoke;
            assert.deepStrictEqual(calls.splice(0), ["bots", "connections", "write"]);
            denySecond = true;
            assert.equal((yield* Effect.flip(invoke)).message, "second");
            assert.deepStrictEqual(calls.splice(0), ["bots", "connections"]);
            denyFirst = true;
            assert.equal((yield* Effect.flip(invoke)).message, "first");
            assert.deepStrictEqual(calls.splice(0), ["bots"]);
          }),
        );
        assert.sameMembers(sandboxToolNames(), [...initial, "bot_write"]);
        denyFirst = false;
        yield* invoke;
        assert.deepStrictEqual(calls.splice(0), ["bots", "write"]);
        yield* registerToolCallGate(() =>
          Effect.fail(new TaskError({ code: "UNAVAILABLE", message: "gate unavailable" })),
        );
        yield* Effect.flip(invoke);
        assert.deepStrictEqual(calls.splice(0), ["bots"]);
      }),
    );
    assert.sameMembers(sandboxToolNames(), initial);
    yield* invoke;
    assert.deepStrictEqual(calls, ["write"]);
  }).pipe(
    Effect.provideService(McpInvocationContext, {
      environmentId: EnvironmentId.make("environment"),
      requestNamespace: "session",
      thread: { threadId, providerInstanceId, providerSessionId: "session" },
      client: undefined,
      capabilities: new Set(["orchestration"] as const),
      issuedAt: 0,
    }),
  ),
);
