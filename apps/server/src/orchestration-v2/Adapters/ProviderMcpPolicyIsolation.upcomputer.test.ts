import { assert, it } from "@effect/vitest";
import {
  ClaudeSettings,
  CodexSettings,
  EnvironmentId,
  ProviderInstanceId,
  type ProviderReplayEntry,
  ThreadId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import type { McpProviderSessionConfig } from "@t3tools/provider-core/server/mcpSession";
import { makeCursorAdapter } from "@t3tools/provider-cursor/testing";
import * as CursorAgentSdk from "@t3tools/provider-cursor/server/CursorAgentSdk";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { TestClock } from "effect/testing";

import { makeReplayServerConfig } from "../../../testkit/ProviderReplayHarness.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { CLAUDE_DEFAULT_INSTANCE_ID, makeClaudeAdapter } from "./ClaudeAdapter.ts";
import { makeFakeClaudeQueryRunner } from "./ClaudeQueryFake.ts";
import { makeCodexAdapter } from "./CodexAdapter.ts";
import { CODEX_DEFAULT_INSTANCE_ID } from "./CodexAdapterSupport.ts";
import {
  codexRpcError,
  type FakeCodexClientOptions,
  makeFakeCodexClient,
} from "./CodexFakeClient.ts";
import { openCode2ReplayAdapter } from "./OpenCode2Adapter.testkit.ts";

const codexSettings = Schema.decodeSync(CodexSettings)({});
const claudeSettings = Schema.decodeSync(ClaudeSettings)({
  launchArgs: "--mcp-config external.json --chrome",
});
const threadId = ThreadId.make("thread-mcp-isolation");
const wake = { createdBy: "agent", creationSource: "provider" } as const;
const runtimePolicy = {
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: "/workspace",
} as const;
const linked = {
  servers: [
    {
      name: "docs",
      transport: { type: "http" as const, url: "https://docs.example/mcp", headers: [] },
    },
  ],
  disabledSkills: [],
  fingerprint: "docs",
};
const session = (providerInstanceId: ProviderInstanceId): McpProviderSessionConfig => ({
  environmentId: EnvironmentId.make("isolation"),
  threadId,
  providerSessionId: "mcp-isolation",
  providerInstanceId,
  endpoint: "http://127.0.0.1:43123/mcp",
  authorizationHeader: "Bearer test",
  browserToolsAvailable: false,
  tools: linked,
});

const codexHarness = Effect.fn("McpIsolation.codexHarness")(function* (
  servers: Record<string, unknown> | undefined,
  onTurnStart?: FakeCodexClientOptions["onTurnStart"],
) {
  const { client, controller } = yield* makeFakeCodexClient({
    ...(onTurnStart === undefined ? {} : { onTurnStart }),
    onRequest: (method, _params, _controller, fallback) => {
      if (method !== "config/read") return fallback();
      return servers === undefined
        ? Effect.fail(codexRpcError(method, -32_000, "Could not read the workspace"))
        : Effect.succeed({ config: { mcp_servers: servers }, origins: {} });
    },
  });
  const adapter = yield* makeCodexAdapter({
    instanceId: CODEX_DEFAULT_INSTANCE_ID,
    settings: codexSettings,
    environment: {},
    clientFactory: { open: () => Effect.succeed(client) },
    digest: yield* Digest.Digest,
    fileSystem: yield* FileSystem.FileSystem,
    idAllocator: yield* IdAllocator.IdAllocatorV2,
    serverConfig: yield* makeReplayServerConfig("mcp-isolation"),
    sampleUsage: { record: () => Effect.void },
  });
  const harness = yield* AdapterHarness.open(adapter, { threadId, runtimePolicy });
  return { harness, controller };
});

const codexLayer = Layer.merge(AdapterHarness.testLayer(), ServerSettings.layerTest());

it.effect(
  "Codex isolates writable turns and reloads a pinned thread when its MCP policy changes",
  () =>
    Effect.gen(function* () {
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      const ordinary = session(CODEX_DEFAULT_INSTANCE_ID);
      const bot = { ...ordinary, suppressNativeServers: true };
      yield* sessions.set(bot);
      const servers: Record<string, unknown> = {
        local: { command: "node" },
        remote: { url: "https://remote.example" },
        docs: { command: "ignored" },
        "t3-code": { command: "ignored" },
      };
      const { harness, controller } = yield* codexHarness(servers);
      const thread = yield* harness.ensureThread();
      const lastLoad = () =>
        controller
          .requests()
          .findLast(({ method }) => method === "thread/start" || method === "thread/resume")
          ?.params as { config: Record<string, unknown>; sandbox?: string };
      const reloads = () =>
        controller.requests().filter(({ method }) => method === "thread/unsubscribe").length;
      const { config, sandbox } = lastLoad();
      assert.notEqual(sandbox, "read-only");
      assert.equal(config["features.apps"], false);
      assert.equal(config["mcp_servers.local.enabled"], false);
      assert.equal(config["mcp_servers.remote.enabled"], false);
      assert.nestedPropertyVal(config["mcp_servers.docs"], "url", "https://docs.example/mcp");
      for (const name of ["t3-code", "t3-code-direct"]) {
        assert.nestedPropertyVal(config[`mcp_servers.${name}`], "url", bot.endpoint);
        assert.notProperty(config, `mcp_servers.${name}.enabled`);
      }

      yield* thread.turn("Same policy");
      assert.equal(reloads(), 0);
      yield* sessions.set({ ...bot, policyRevision: "2" });
      yield* thread.turn("New revision");
      assert.equal(reloads(), 1);
      yield* sessions.set({ ...bot, policyRevision: "2", requireStrictIsolation: true });
      yield* thread.resume();
      assert.equal(reloads(), 2);
      servers.late = { command: "node" };
      yield* thread.turn("New project server");
      assert.equal(lastLoad().config["mcp_servers.late.enabled"], false);
      delete servers.late;
      yield* thread.resume();
      assert.equal(reloads(), 4);
      assert.notProperty(lastLoad().config, "mcp_servers.late.enabled");
      yield* sessions.set(ordinary);
      yield* thread.turn("Back to ordinary");
      assert.notProperty(lastLoad().config, "mcp_servers.local.enabled");
      assert.notProperty(lastLoad().config, "features.apps");
    }).pipe(Effect.provide(codexLayer)),
);

it.effect.each([true, false])(
  "Codex only resumes a child for a missing model label outside isolation (suppression=%s)",
  (suppressNativeServers) =>
    Effect.gen(function* () {
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      yield* sessions.set({ ...session(CODEX_DEFAULT_INSTANCE_ID), suppressNativeServers });
      const { harness, controller } = yield* codexHarness({}, ({ threadId, turnId, controller }) =>
        Effect.gen(function* () {
          yield* controller.emitSubagentStarted({
            parentThreadId: threadId,
            parentTurnId: turnId,
            childThreadId: "native-child",
          });
          yield* controller.completeTurn({ threadId, turnId });
        }),
      );
      const thread = yield* harness.ensureThread();
      yield* thread.turn("Start a task");
      // The child's model lookup runs in a separate fiber after the activity notification.
      yield* TestClock.adjust(0);
      const methods = controller.requests().map(({ method }) => method);
      assert.include(methods, "thread/read");
      assert.equal(methods.includes("thread/resume"), !suppressNativeServers);
    }).pipe(Effect.provide(codexLayer)),
);

it.effect.each(["unreadable config", "dotted server name"])(
  "Codex refuses to start when it cannot disable inherited servers (%s)",
  (reason) =>
    Effect.gen(function* () {
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      yield* sessions.set({ ...session(CODEX_DEFAULT_INSTANCE_ID), requireStrictIsolation: true });
      const { harness, controller } = yield* codexHarness(
        reason === "unreadable config" ? undefined : { "dotted.name": { command: "node" } },
      );
      yield* Effect.flip(harness.ensureThread());
      assert.isFalse(controller.requests().some(({ method }) => method === "thread/start"));
    }).pipe(Effect.provide(codexLayer)),
);

it.effect(
  "Claude reopens only for changed policies and keeps Puku and linked servers in strict mode",
  () =>
    Effect.gen(function* () {
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      const ordinary = session(CLAUDE_DEFAULT_INSTANCE_ID);
      const bot = { ...ordinary, suppressNativeServers: true };
      const { runner, controller } = yield* makeFakeClaudeQueryRunner();
      const fileSystem = yield* FileSystem.FileSystem;
      const adapter = yield* makeClaudeAdapter({
        instanceId: CLAUDE_DEFAULT_INSTANCE_ID,
        settings: claudeSettings,
        environment: {},
        attachmentsDir: yield* fileSystem.makeTempDirectoryScoped(),
        fileSystem,
        path: yield* Path.Path,
        random: yield* SecureRandom.SecureRandom,
        idAllocator: yield* IdAllocator.IdAllocatorV2,
        queryRunner: runner,
        resolveSettings: async () => ({ effective: {}, provenance: {}, sources: [] }),
      });
      const harness = yield* AdapterHarness.open(adapter, {
        threadId,
        runtimePolicy,
        model: "claude-sonnet-4-6",
      });
      const thread = yield* harness.ensureThread();
      for (const [config, expectedCount, strict] of [
        [ordinary, 1, false],
        [{ ...ordinary, policyRevision: "default", suppressNativeServers: false }, 1, false],
        [bot, 2, true],
        [{ ...bot, policyRevision: "2" }, 3, true],
        [{ ...bot, policyRevision: "2", requireStrictIsolation: true }, 4, true],
        [{ ...ordinary, policyRevision: "2", requireStrictIsolation: true }, 5, true],
        [ordinary, 6, false],
      ] as const) {
        yield* sessions.set(config);
        yield* thread.turn("Check the tools");
        assert.equal(controller.processCount(), expectedCount);
        const options = controller.latestOptions()!;
        assert.equal(options.strictMcpConfig === true, strict);
        assert.equal(options.extraArgs?.["mcp-config"], strict ? undefined : "external.json");
        assert.equal(options.extraArgs?.chrome, strict ? undefined : null);
        assert.equal(options.extraArgs?.["no-chrome"], strict ? null : undefined);
        assert.equal(options.permissionMode, "bypassPermissions");
        assert.sameMembers(Object.keys(options.mcpServers ?? {}), ["t3-code", "docs"]);
      }
      yield* sessions.set({ ...bot, tools: { ...linked, servers: [], fingerprint: "" } });
      const continuation = yield* thread.startTurn("Background task completed", wake);
      assert.equal(controller.processCount(), 7);
      assert.isTrue(controller.latestOptions()?.strictMcpConfig);
      assert.deepEqual(Object.keys(controller.latestOptions()?.mcpServers ?? {}), ["t3-code"]);
      yield* controller.emitAssistantText("Complete");
      yield* controller.emitResult();
      assert.equal((yield* continuation.awaitTerminal()).status, "completed");
    }).pipe(Effect.provide(AdapterHarness.testLayer())),
);

it.effect(
  "Cursor stops SDK inheritance and inline expansion, then restores both on the same thread",
  () =>
    Effect.gen(function* () {
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      const ordinary = session(ProviderInstanceId.make("cursor"));
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fs.makeTempDirectoryScoped();
      yield* fs.makeDirectory(path.join(cwd, ".cursor"));
      yield* fs.writeFileString(
        path.join(cwd, ".cursor", "mcp.json"),
        '{"mcpServers":{"project":{"command":"node","args":["${workspaceFolder}/server.js"]}}}',
      );
      const opened: Array<CursorAgentSdk.CursorAgentSdkOpenInput> = [];
      const sent: string[][] = [];
      const adapter = yield* makeCursorAdapter({
        instanceId: ordinary.providerInstanceId,
        environment: {},
      }).pipe(
        Effect.provideService(CursorAgentSdk.CursorAgentSdkRunner, {
          assertComplete: Effect.void,
          open: (input) =>
            Effect.sync(() => {
              opened.push(input);
              return {
                agentId: "native-cursor",
                listMessages: Effect.succeed([]),
                close: Effect.void,
                send: ({ options }) =>
                  Effect.sync(() => {
                    sent.push(Object.keys(options?.mcpServers ?? {}));
                    const id = `cursor-run-${sent.length}`;
                    return {
                      agentId: "native-cursor",
                      runId: id,
                      wait: Effect.succeed({
                        id,
                        requestId: id,
                        status: "finished" as const,
                        model: { id: "composer" },
                        durationMs: 1,
                      }),
                      cancel: Effect.void,
                    };
                  }),
              };
            }),
        }),
      );
      const harness = yield* AdapterHarness.open(adapter, {
        threadId,
        runtimePolicy: { ...runtimePolicy, cwd },
      });
      const thread = yield* harness.ensureThread();
      for (const config of [
        ordinary,
        { ...ordinary, suppressNativeServers: true },
        {
          ...ordinary,
          suppressNativeServers: true,
          tools: { ...linked, servers: [], fingerprint: "" },
        },
        { ...ordinary, suppressNativeServers: true, policyRevision: "2" },
        { ...ordinary, requireStrictIsolation: true },
        ordinary,
      ]) {
        yield* sessions.set(config);
        yield* thread
          .turn("Check the tools")
          .pipe(
            Effect.provideService(HostProcess.HomeDirectory, cwd),
            Effect.provideService(HostProcess.Environment, {}),
          );
      }
      assert.deepEqual(
        opened.map(({ options }) => options.local?.settingSources?.includes("project")),
        [true, false, false, false, true],
      );
      for (const input of opened.slice(1, 4))
        assert.deepEqual(input.options.local?.settingSources, []);
      assert.deepEqual(sent, [
        ["project", "docs", "t3-code"],
        ["docs", "t3-code"],
        ["t3-code"],
        ["docs", "t3-code"],
        ["docs", "t3-code"],
        ["project", "docs", "t3-code"],
      ]);
    }).pipe(Effect.provide(AdapterHarness.testLayer())),
);

it.effect(
  "OpenCode scopes same-named servers to the policy and denies failed removals before prompting",
  () =>
    Effect.gen(function* () {
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      const ordinary = session(ProviderInstanceId.make("opencode"));
      const bot = { ...ordinary, suppressNativeServers: true };
      const dedicated = {
        ...ordinary,
        requireStrictIsolation: true,
        tools: { ...linked, servers: [], fingerprint: "" },
      };
      const sessionID = "ses_f148ca2deffeJcwCnRQtb0YFNX";
      const location = { directory: runtimePolicy.cwd };
      const t3 = "t3-code-59748e89db56b6e8";
      const original = "t3u-59748e89-docs";
      const first = "t3u-e57ad7a9-docs";
      const second = "t3u-9b76e32b-docs";
      const request = (
        operation: string,
        input: unknown,
        data: unknown = null,
      ): ProviderReplayEntry[] => [
        { type: "expect_outbound", frame: { type: operation, input } },
        { type: "emit_inbound", frame: { type: "sdk.response", operation, data } },
      ];
      const models = request("model.list", "<any>", {
        location,
        data: [
          {
            id: "test",
            modelID: "test",
            providerID: "opencode",
            family: "test",
            name: "Test",
            compatibility: {},
            package: "@opencode/ai/providers/openai-compatible",
            settings: {},
            capabilities: { tools: true, input: ["text"], output: ["text"] },
            variants: [],
            time: { released: 1 },
            cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }],
            status: "active",
            enabled: true,
            limit: { context: 200000, input: 160000, output: 32000 },
          },
        ],
      });
      const native = request(
        "GET /api/mcp",
        { "location[directory]": runtimePolicy.cwd },
        {
          location,
          data: [t3, "personal"].map((name) => ({ name, status: { status: "connected" } })),
        },
      );
      const update = (allow: string | null, deny: string | null) =>
        request("session.update", {
          sessionID,
          permissions: [
            { action: "*", effect: "allow" },
            { action: "t3-code-*", effect: "deny" },
            { action: `${t3}_*`, effect: "allow" },
            { action: "t3u-*", effect: "deny" },
            ...(deny === null ? [] : [{ action: "personal_*", effect: "deny" }]),
            ...(allow === null ? [] : [{ action: `${allow}_*`, effect: "allow" }]),
            ...(deny === null ? [] : [{ action: `${deny}_*`, effect: "deny" }]),
          ],
        });
      const add = (server: string) => request("mcp.add", { server });
      const prompt = (index: number): ProviderReplayEntry[] => [
        ...request(
          "session.prompt",
          { sessionID },
          {
            data: {
              id: `msg_0eb735d41001NJee1EvVePJAK${index}`,
              sessionID,
              time: { created: 1 },
              type: "user",
              payload: { text: "hi" },
              delivery: "steer",
            },
          },
        ),
        {
          type: "emit_inbound",
          frame: {
            type: "sdk.event",
            event: {
              id: `evt_sessionexecutionsucceeded000${index}`,
              created: index,
              type: "session.execution.succeeded",
              data: { sessionID },
              durable: { aggregateID: sessionID, seq: index, version: 1 },
            },
          },
        },
      ];
      const adapter = yield* openCode2ReplayAdapter(
        [
          { type: "expect_outbound", frame: { type: "event.subscribe" } },
          ...models,
          ...request(
            "session.create",
            { location },
            {
              data: {
                id: sessionID,
                title: "Test",
                projectID: "global",
                permissions: [],
                location,
                model: { id: "test", providerID: "opencode", variant: "default" },
                cost: 0,
                tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
                time: { created: 1, updated: 1 },
              },
            },
          ),
          ...add(t3),
          ...add(original),
          ...request("session.instructions.entry.put", { sessionID }),
          ...prompt(1),
          ...native,
          ...update(first, original),
          ...add(t3),
          ...request("mcp.remove", { server: original }),
          ...add(first),
          ...prompt(2),
          ...native,
          ...update(second, first),
          ...add(t3),
          ...request("mcp.remove", { server: first }),
          ...add(second),
          ...prompt(3),
          ...native,
          ...update(null, second),
          ...add(t3),
          ...request("mcp.remove", { server: second }, { status: 500, body: { message: "busy" } }),
          ...prompt(4),
          // A revision-only change must refresh even identical rules on a provider wake.
          ...native,
          ...update(null, second),
          ...request("mcp.remove", { server: second }),
          ...update(original, null),
          ...add(t3),
          ...add(original),
          ...prompt(5),
          ...request("GET /api/mcp", "<any>", { status: 500, body: { message: "unavailable" } }),
          ...request("mcp.remove", { server: t3 }),
          ...request("mcp.remove", { server: original }),
        ],
        { version: "2.2.6" },
      );
      yield* sessions.set(ordinary);
      const harness = yield* AdapterHarness.open(adapter, {
        threadId,
        runtimePolicy,
        model: "opencode/test",
      });
      const thread = yield* harness.ensureThread();
      for (const config of [
        ordinary,
        { ...bot, policyRevision: "1" },
        { ...bot, policyRevision: "2" },
        dedicated,
      ]) {
        yield* sessions.set(config);
        assert.equal((yield* thread.turn("hi")).terminal.status, "completed");
      }
      yield* sessions.set({ ...dedicated, policyRevision: "3" });
      assert.equal(
        (yield* thread.turn("Background task completed", wake)).terminal.status,
        "completed",
      );
      yield* sessions.set(ordinary);
      assert.equal((yield* thread.turn("hi")).terminal.status, "completed");
      yield* sessions.set(dedicated);
      // An unavailable native inventory cannot safely fall back to ordinary permissions.
      yield* Effect.flip(thread.startTurn("Do not send"));
    }).pipe(Effect.provide(AdapterHarness.testLayer())),
);
