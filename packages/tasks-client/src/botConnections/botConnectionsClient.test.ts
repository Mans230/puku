import {
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
  EnvironmentId,
  type SessionGrantInput,
} from "@t3tools/contracts";
import {
  BOT_CONNECTIONS_RPC_METHODS as methods,
  BOT_CONNECTOR_CATALOG,
  BotConnectionId,
  TASKS_RPC_METHODS,
  TaskAgentId,
  type BotConnectionAvailability,
  type BotConnectionChangeEvent,
  type BotConnectionSummary,
  type BotConnectorDriverId,
  type TaskError,
} from "@t3tools/tasks-contracts/v1";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  TasksWebCapabilityUnavailableError,
  TasksWebRpcGroup,
  createBotConnectionCapabilityGate,
  createBotConnectionChangeSubscription,
  createTasksWebRpcClient,
  resolveTasksWebAccess,
  type BotConnectionChange,
  type CreateTasksWebRpcClientOptions,
  type TasksWebRpcRequest,
  type TasksWsRpcProtocolClient,
} from "../rpc/index.ts";
import {
  BOT_CONNECTION_MODES,
  botConnectionDriver,
  botConnectionHealth,
  buildBotConnectionCredentialWrite,
  buildBotConnectionCredentialWrites,
  buildBotWebhookUrl,
  clearSensitiveDraftState,
  computeStdioLaunchDigest,
  defaultBotConnectionPermissions,
  isStrictIsolationSupported,
  reduceBotConnectionState,
  validateBotConnectionConfig,
  validateBotConnectionForm,
  validateCustomHttpConnectionConfig,
  validateCustomMcpConnectionConfig,
  type BotConnectionCredentialDraft,
  type BotMcpStdioLaunchDigestInput,
} from "./index.ts";

const agentId = TaskAgentId.make("bot-1");
const id = BotConnectionId.make("connection-1");
const environmentId = EnvironmentId.make("office");
const timestamp = "2026-12-29T10:00:00.000Z";
const available: BotConnectionAvailability = {
  available: true,
  canManage: true,
  strictIsolationSupportedProviders: ["codex"],
  webhookBaseUrl: "https://relay.example/v1/hooks/office",
};
const connection: BotConnectionSummary = {
  id,
  agentId,
  projectId: null,
  name: "Team messaging",
  kind: "app",
  driver: "slack",
  permissions: defaultBotConnectionPermissions("app"),
  enabled: true,
  config: { workspaceId: "T123" },
  credentials: [],
  secretRevision: 1,
  revision: 1,
  status: "connected",
  lastCheckedAt: timestamp,
  lastErrorCode: null,
  createdAt: timestamp,
  updatedAt: timestamp,
};
const event: BotConnectionChangeEvent = { kind: "policy", agentId, connectionId: null, timestamp };

function harness(
  options: CreateTasksWebRpcClientOptions = {
    getAccess: () => resolveTasksWebAccess({ availability: "enabled" }),
  },
) {
  const request =
    vi.fn<
      (
        execute: (session: TasksWsRpcProtocolClient) => Effect.Effect<unknown, TaskError>,
        authorization?: Parameters<TasksWebRpcRequest>[1],
      ) => Promise<unknown>
    >();
  const client = createTasksWebRpcClient(request as TasksWebRpcRequest, options);
  return { client, api: client.botConnections, request };
}

describe("environment bot connections", () => {
  it("degrades only the optional namespace on older servers and can probe again after an upgrade", async () => {
    const { api, client, request } = harness();
    request
      .mockRejectedValueOnce(new Error("Unknown request tag: " + methods.availability))
      .mockResolvedValueOnce({ runCounts: [] })
      .mockRejectedValueOnce(new Error("Disconnected"))
      .mockResolvedValueOnce(available)
      .mockResolvedValueOnce([connection]);
    expect(await api.availability({})).toEqual({
      available: false,
      canManage: false,
      webhookBaseUrl: null,
      strictIsolationSupportedProviders: [],
    });
    await expect(api.list({})).rejects.toBeInstanceOf(TasksWebCapabilityUnavailableError);
    expect(await client.tasks.runCounts({})).toEqual({ runCounts: [] });
    await expect(api.availability({})).rejects.toThrow("Disconnected");
    expect(await api.list({ agentId })).toEqual([connection]);
    expect(request.mock.calls.map(([, auth]) => auth?.method)).toEqual([
      methods.availability,
      TASKS_RPC_METHODS.runCounts,
      methods.availability,
      methods.availability,
      methods.list,
    ]);
  });

  it("coalesces concurrent capability probes independently of Tasks and protects every management RPC", async () => {
    const probe = vi.fn(async () => ({ ...available, canManage: false }));
    const gate = createBotConnectionCapabilityGate(probe);
    await Promise.all([gate.requireAccess("list"), gate.requireAccess("status"), gate.probe()]);
    expect(probe).toHaveBeenCalledTimes(1);
    for (const key of Object.keys(methods) as Array<keyof typeof methods>) {
      expect(TasksWebRpcGroup.requests.has(methods[key])).toBe(true);
      if (key === "availability") continue;
      if (key === "list" || key === "status" || key === "activity" || key === "subscribe") {
        await gate.requireAccess(key);
      } else {
        await expect(gate.requireAccess(key)).rejects.toMatchObject({
          operation: "botConnections." + key,
        });
      }
    }
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it("intersects server capability with live read and management grants before sending", async () => {
    let session: SessionGrantInput = {
      authenticated: true,
      permissions: [AuthOrchestrationReadScope],
    };
    const { api, request } = harness({
      getAccess: () => resolveTasksWebAccess({ availability: "unavailable" }),
      getSession: () => session,
    });
    request
      .mockResolvedValueOnce(available)
      .mockResolvedValueOnce({ agentId })
      .mockResolvedValueOnce(connection);
    expect(await api.availability({})).toMatchObject({ available: true, canManage: false });
    expect((await api.status({ agentId })).agentId).toBe(agentId);
    await expect(api.setEnabled({ id, enabled: true })).rejects.toBeInstanceOf(
      TasksWebCapabilityUnavailableError,
    );
    session = {
      authenticated: true,
      permissions: [AuthOrchestrationReadScope, AuthProvidersManageScope],
    };
    expect(await api.setEnabled({ id, enabled: true })).toBe(connection);
    session = { authenticated: true, permissions: [AuthProvidersManageScope] };
    await expect(api.status({ agentId })).rejects.toBeInstanceOf(
      TasksWebCapabilityUnavailableError,
    );
    expect((await api.availability({})).available).toBe(false);
    expect(request.mock.calls.map(([, auth]) => auth?.method)).toEqual([
      methods.availability,
      methods.status,
      methods.setEnabled,
    ]);
  });

  it("sends credentials to the wire method only, keeping values and references out of command metadata", async () => {
    const credentials = [
      { _tag: "replace", slot: "bot-token", value: "private token" },
      { _tag: "reference", slot: "signing-secret", reference: "provider:private-path" },
    ] as const;
    const { api, request } = harness();
    request.mockResolvedValueOnce(available).mockResolvedValue(connection);
    const save = { ...connection, credentials, expectedRevision: 1 };
    await api.save(save);
    await api.setCredentials({ id, credentials });
    const result = Effect.succeed(connection);
    const receive = vi.fn(() => result);
    const session = {
      [methods.save]: receive,
      [methods.setCredentials]: receive,
    } as unknown as TasksWsRpcProtocolClient;
    for (const [execute] of request.mock.calls.slice(1)) expect(execute(session)).toBe(result);
    expect(receive.mock.calls).toEqual([[save], [{ id, credentials }]]);
    const authorizations = request.mock.calls.map(([, auth]) => auth);
    expect(authorizations.map((auth) => auth?.method)).toEqual([
      methods.availability,
      methods.save,
      methods.setCredentials,
    ]);
    expect(JSON.stringify(authorizations)).not.toContain("private");
  });

  it("opens one stream per environment and interrupts it when the last consumer leaves", () => {
    const open = vi.fn((signal: AbortSignal, emit: (change: BotConnectionChangeEvent) => void) => {
      const stream = Promise.withResolvers<void>();
      signal.addEventListener("abort", () => stream.resolve(), { once: true });
      emit(event);
      return stream.promise;
    });
    const subscribe = createBotConnectionChangeSubscription(open);
    const other = createBotConnectionChangeSubscription(open);
    const first = vi.fn();
    const stopFirst = subscribe(first);
    const stopSecond = subscribe(first);
    const stopOther = other(vi.fn());
    expect(first).toHaveBeenCalledExactlyOnceWith(event);
    expect(open).toHaveBeenCalledTimes(2);
    stopFirst();
    expect(open.mock.calls[0]![0].aborted).toBe(false);
    stopSecond();
    expect(open.mock.calls[0]![0].aborted).toBe(true);
    expect(open.mock.calls[1]![0].aborted).toBe(false);
    stopOther();
  });

  it("does not start a subscription if the screen closes during the availability probe", async () => {
    vi.useFakeTimers();
    try {
      const { api, request } = harness();
      const pending = Promise.withResolvers<BotConnectionAvailability>();
      request.mockReturnValueOnce(pending.promise);
      const listener = vi.fn();
      const onError = vi.fn();
      const off = api.subscribe(listener, onError);
      off();
      pending.resolve(available);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(request.mock.calls.map(([, auth]) => auth?.method)).toEqual([methods.availability]);
      expect(listener).not.toHaveBeenCalled();
      expect(onError).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("preserves same-time events, resyncs on replacement and ignores late events from old sessions", async () => {
    vi.useFakeTimers();
    try {
      const opens: Array<{
        signal: AbortSignal;
        emit: (next: BotConnectionChangeEvent) => void;
        close: () => void;
      }> = [];
      const subscribe = createBotConnectionChangeSubscription((signal, emit, ready) => {
        const stream = Promise.withResolvers<void>();
        opens.push({ signal, emit, close: stream.resolve });
        ready();
        return stream.promise;
      }, 20);
      const seen: BotConnectionChange[] = [];
      const onError = vi.fn();
      const off = subscribe((change) => seen.push(change), onError);
      const first = opens[0]!;
      first.emit(event);
      first.emit({ ...event, kind: "outbox", connectionId: id });
      first.close();
      await vi.advanceTimersByTimeAsync(20);
      expect(onError).toHaveBeenCalledTimes(1);
      first.emit({ ...event, kind: "credentials" });
      const second = opens[1]!;
      second.emit({ ...event, kind: "delivery" });
      expect(seen.map((change) => change.kind)).toEqual(["policy", "outbox", "sync", "delivery"]);
      expect(seen[2]).toMatchObject({ agentId: null, connectionId: null });
      off();
      expect(second.signal.aborted).toBe(true);
      second.close();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(opens).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("connection forms", () => {
  it("uses the matching driver schema for each catalog entry and rejects credentials in public config", () => {
    const forms = {
      slack: { workspaceId: "T123" },
      discord: { guildId: "123", allowedChannelIds: ["456"] },
      telegram: { defaultChatId: "789", allowGroups: true },
      github: { owner: "org", allowedRepositories: ["org/*"], defaultRepository: "org/repo" },
      linear: { teamIds: ["dev"], apiBaseUrl: "https://api.linear.app/graphql" },
      jira: { siteUrl: "https://team.atlassian.net", projectKeys: ["UP"] },
      notion: { databaseIds: ["db"] },
      google: { scopes: ["calendar.readonly"] },
      "custom-http": { baseUrl: "https://api.example.com", authType: "bearer" },
      "custom-mcp": { transport: "sse", url: "https://api.example.com/mcp" },
    } satisfies Record<BotConnectorDriverId, unknown>;
    for (const { id: driver, kind, defaultOperations } of BOT_CONNECTOR_CATALOG) {
      const config = forms[driver];
      const permissions = defaultBotConnectionPermissions(kind, defaultOperations);
      expect(
        validateBotConnectionForm({ name: driver, kind, driver, permissions, config }),
        driver,
      ).toBeNull();
      expect(validateBotConnectionConfig(driver, { ...config, token: "raw secret" })).toBe(
        "invalid-config",
      );
      expect(permissions.scopes).toEqual(["chat"]);
      expect(permissions.writes).toBe("ask");
      expect(permissions.operations).toEqual(kind === "app" ? defaultOperations : []);
    }
    expect(botConnectionDriver("unknown")).toBeUndefined();
    expect(validateBotConnectionConfig("unknown", {})).toBe("invalid-driver");
    expect(validateBotConnectionForm({ ...connection, kind: "mcp" })).toBe("invalid-driver");
    expect(validateBotConnectionForm({ ...connection, name: " " })).toBe("invalid-name");
    expect(
      validateBotConnectionForm({
        ...connection,
        permissions: { ...connection.permissions, operations: [""] },
      }),
    ).toBe("invalid-permissions");
    expect(validateBotConnectionConfig("slack", { workspaceId: " " })).toBe("invalid-config");
    expect(validateBotConnectionConfig("github", { defaultRepository: "org/*" })).toBe(
      "invalid-config",
    );
    expect(
      validateBotConnectionConfig("linear", { apiBaseUrl: "https://user:pass@example.com" }),
    ).toBe("invalid-endpoint");
    expect(
      validateBotConnectionConfig("jira", { siteUrl: "https://team.atlassian.net.example.com" }),
    ).toBe("invalid-endpoint");
  });

  it("does not grant strict isolation to an unknown provider or a similarly named instance", () => {
    const providers = available.strictIsolationSupportedProviders;
    expect(isStrictIsolationSupported("codex", providers)).toBe(true);
    expect(isStrictIsolationSupported("codex-custom", providers)).toBe(false);
    expect(isStrictIsolationSupported(null, providers)).toBe(false);
    expect(BOT_CONNECTION_MODES.dedicated.requiresStrictIsolation).toBe(true);
    expect(BOT_CONNECTION_MODES.selected.requiresStrictIsolation).toBe(true);
    expect(BOT_CONNECTION_MODES.inherit.requiresStrictIsolation).toBe(false);
  });

  it("checks custom HTTP destinations, headers and declared operation paths before saving", () => {
    const operation = { name: "lookup", method: "GET", pathTemplate: "/issues/{id}" };
    const http = {
      baseUrl: "https://api.example.com/v1",
      authType: "api-key",
      apiKeyHeader: "X-API-Key",
      defaultHeaders: { Accept: "application/json" },
      operations: [operation],
    };
    const check = (patch: Record<string, unknown>) =>
      validateCustomHttpConnectionConfig({ ...http, ...patch });
    expect(check({})).toBeNull();
    for (const baseUrl of [
      "http://example.com",
      "https://example.com/?token=value",
      "https://user@example.com",
      "file:///tmp/api",
    ]) {
      expect(check({ baseUrl })).toBe("invalid-endpoint");
    }
    expect(check({ apiKeyHeader: undefined })).toBe("invalid-header");
    expect(check({ defaultHeaders: { Authorization: "private token" } })).toBe("invalid-header");
    expect(check({ defaultHeaders: { Accept: "Bearer private" } })).toBe("invalid-header");
    expect(check({ apiKeyHeader: "X-Team", defaultHeaders: { "x-team": "private" } })).toBe(
      "invalid-header",
    );
    expect(check({ defaultHeaders: { Accept: "a", accept: "b" } })).toBe("invalid-header");
    expect(check({ defaultHeaders: { Accept: "a\r\nb" } })).toBe("invalid-header");
    expect(check({ operations: [operation, operation] })).toBe("invalid-operation");
    for (const pathTemplate of [
      "//different.example",
      "/../admin",
      "/%2E%2e/admin",
      "/one%2ftwo",
      "/{bad-id}",
      "/x?a=1",
      "/x#fragment",
    ]) {
      expect(check({ operations: [{ ...operation, pathTemplate }] })).toBe("invalid-operation");
    }
    expect(
      check({ operations: [{ ...operation, queryParams: [{ name: "a" }, { name: "a" }] }] }),
    ).toBe("invalid-operation");
  });

  it("binds stdio approval to the exact launch and never accepts raw environment or header values", () => {
    const launch = {
      command: "node",
      args: ["./mcp.js", "  exact  "],
      cwd: "/tmp",
      envKeys: ["KEY"],
    };
    const approved = {
      transport: "stdio",
      ...launch,
      commandApproved: true,
      commandApprovalDigest: computeStdioLaunchDigest(launch),
    };
    expect(validateCustomMcpConnectionConfig(approved)).toBeNull();
    for (const change of [
      { commandApproved: false },
      { command: "other" },
      { args: ["./mcp.js", "exact"] },
      { cwd: "/elsewhere" },
      { envKeys: ["OTHER"] },
    ]) {
      expect(validateCustomMcpConnectionConfig({ ...approved, ...change })).toBe(
        "approval-required",
      );
    }
    expect(validateCustomMcpConnectionConfig({ ...approved, command: "node\ncmd" })).toBe(
      "invalid-command",
    );
    expect(validateCustomMcpConnectionConfig({ ...approved, envKeys: ["KEY=value"] })).toBe(
      "invalid-env-key",
    );
    expect(validateCustomMcpConnectionConfig({ ...approved, env: { KEY: "value" } })).toBe(
      "invalid-config",
    );
    const remote = { transport: "http", url: "http://localhost:9000/mcp" };
    expect(validateCustomMcpConnectionConfig(remote)).toBe("invalid-endpoint");
    const local = { ...remote, allowPrivateNetwork: true, headerKeys: ["X-API-Key"] };
    expect(validateCustomMcpConnectionConfig(local)).toBeNull();
    for (const headerKeys of [
      ["mcp-session-id"],
      ["Authorization"],
      ["X-ID", "x-id"],
      ["X-Header: value"],
    ]) {
      expect(validateCustomMcpConnectionConfig({ ...local, headerKeys })).toBe("invalid-header");
    }
  });

  it("matches server SHA-256 for UTF-8, block boundaries, omitted fields and canonical environment keys", async () => {
    const digest = async (json: string) =>
      Hex.encode(
        new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(json))),
      );
    const minimal = await digest(
      '{"version":1,"command":"node","args":[],"cwd":null,"envKeys":[]}',
    );
    expect(computeStdioLaunchDigest({ command: "node" })).toBe(minimal);
    expect(computeStdioLaunchDigest({ command: "node", cwd: "", args: [], envKeys: [] })).toBe(
      minimal,
    );
    const envKeys = ["Z", "A", "Z"];
    for (let length = 0; length < 65; length++) {
      const command = "工具" + "x".repeat(length);
      const args = ["🌙", "a", "b", "c\\d"];
      const cwd = "C:\\München";
      const launch: BotMcpStdioLaunchDigestInput = { command, args, cwd, envKeys };
      const expected = await digest(
        JSON.stringify({ version: 1, command, args, cwd, envKeys: ["A", "Z"] }),
      );
      expect(computeStdioLaunchDigest(launch)).toBe(expected);
    }
    expect(envKeys).toEqual(["Z", "A", "Z"]);
  });

  it("builds a direct, relay or relative webhook URL with one bot-hooks suffix", () => {
    const origin = "https://local.example/";
    const direct = "/api/extensions/upcomputer.tasks/bot-hooks";
    const relay = "https://relay.example/v1/hooks/office";
    expect(buildBotWebhookUrl(null, null, "id")).toBe(direct + "/id");
    expect(buildBotWebhookUrl(null, origin, "id")).toBe("https://local.example" + direct + "/id");
    expect(buildBotWebhookUrl("https://host.example///", origin, "id")).toBe(
      "https://host.example" + direct + "/id",
    );
    expect(buildBotWebhookUrl(relay + "/", origin, "id")).toBe(relay + "/bot-hooks/id");
    expect(buildBotWebhookUrl(relay + "/bot-hooks/", origin, "a/b")).toBe(
      relay + "/bot-hooks/a%2Fb",
    );
    expect(buildBotWebhookUrl("https://host.example" + direct, null, "id")).toBe(
      "https://host.example" + direct + "/id",
    );
  });
});

describe("sensitive edits and connection state", () => {
  it("only sends fields for the chosen credential mode and resets every edit without clearing the server", () => {
    const drafts: BotConnectionCredentialDraft[] = [
      { slot: "token", mode: "keep", value: "obsolete" },
      {
        slot: "bot-token",
        mode: "replace",
        value: "  preserve spaces  ",
        reference: "provider:obsolete",
      },
      { slot: "env:KEY", mode: "reference", reference: "  provider:path  ", value: "obsolete" },
      { slot: "header:X-API-Key", mode: "clear", reference: "provider:obsolete" },
    ];
    expect(buildBotConnectionCredentialWrites(drafts)).toEqual([
      { _tag: "keep", slot: "token" },
      { _tag: "replace", slot: "bot-token", value: "  preserve spaces  " },
      { _tag: "reference", slot: "env:KEY", reference: "provider:path" },
      { _tag: "clear", slot: "header:X-API-Key" },
    ]);
    const reset = clearSensitiveDraftState(drafts);
    expect(reset).toEqual(drafts.map(({ slot }) => ({ slot, mode: "keep" })));
    expect(buildBotConnectionCredentialWrites(reset)).toEqual(
      drafts.map(({ slot }) => ({ slot, _tag: "keep" })),
    );
    expect(clearSensitiveDraftState()).toEqual([]);
  });

  it("rejects invalid or ambiguous credentials without returning any partial secret data", () => {
    const replace = { slot: "token", mode: "replace", value: "sensitive" } as const;
    for (const reference of [
      "not-a-reference",
      "env:",
      "provider:path\nvalue",
      "a:" + "x".repeat(511),
    ]) {
      expect(
        buildBotConnectionCredentialWrite({ mode: "reference", slot: "token", reference }),
      ).toBeNull();
    }
    for (const slot of [
      "../token",
      "env:KEY=value",
      "header:bad name",
      "env:__proto__",
      "x".repeat(65),
    ]) {
      expect(buildBotConnectionCredentialWrite({ ...replace, slot })).toBeNull();
    }
    expect(buildBotConnectionCredentialWrite({ ...replace, value: "" })).toBeNull();
    expect(buildBotConnectionCredentialWrite({ ...replace, value: "x".repeat(16385) })).toBeNull();
    expect(
      buildBotConnectionCredentialWrites([replace, { slot: "token", mode: "clear" }]),
    ).toBeNull();
    expect(
      buildBotConnectionCredentialWrites([replace, { slot: "other", mode: "reference" }]),
    ).toBeNull();
  });

  it("isolates updates by environment and bot, retaining only projected metadata across reloads and edits", () => {
    const scope = { agentId, environmentId };
    const otherAgent = TaskAgentId.make("bot-2");
    const untrusted = {
      ...connection,
      config: { defaultHeaders: { Authorization: "private token" } },
      lastErrorCode: "private error",
      authorizationUrl: "https://example.com/?code=private",
      credentials: [
        {
          slot: "bot-token",
          configured: true,
          source: "stored" as const,
          updatedAt: timestamp,
          value: "private token",
          reference: "provider:private-path",
        },
      ],
    };
    const loaded = reduceBotConnectionState(
      { ...scope, connections: [] },
      {
        type: "loaded",
        ...scope,
        connections: [untrusted, { ...connection, agentId: otherAgent }],
      },
    );
    expect(loaded.connections).toHaveLength(1);
    expect(JSON.stringify(loaded)).not.toContain("private");
    const saved = reduceBotConnectionState(loaded, {
      type: "saved",
      ...scope,
      connection: { ...untrusted, revision: 2, enabled: false },
    });
    expect(JSON.stringify(saved)).not.toContain("private");
    expect(botConnectionHealth(saved.connections[0]!)).toEqual({
      status: "disabled",
      label: "Disabled",
      needsAttention: false,
    });
    expect(botConnectionHealth({ ...connection, status: "needs-auth" }).needsAttention).toBe(true);
    expect(reduceBotConnectionState(saved, { ...scope, type: "saved", connection })).toBe(saved);
    expect(
      reduceBotConnectionState(saved, {
        ...scope,
        type: "removed",
        id,
        environmentId: EnvironmentId.make("other"),
      }),
    ).toBe(saved);
    expect(
      reduceBotConnectionState(saved, { ...scope, type: "removed", id, agentId: otherAgent }),
    ).toBe(saved);
    expect(reduceBotConnectionState(saved, { ...scope, type: "removed", id }).connections).toEqual(
      [],
    );
  });
});
