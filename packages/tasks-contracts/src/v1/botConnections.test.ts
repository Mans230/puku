import { AuthProvidersManageScope, clientRpcRequiredScopes } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { assert, test } from "vite-plus/test";

import {
  BOT_CONNECTOR_CATALOG,
  BotConnectorCatalogEntry,
  CustomHttpConnectionConfig,
  CustomMcpConnectionConfig,
  SlackConnectionConfig,
} from "./botConnectionDrivers.ts";
import {
  BOT_CONNECTIONS_RPC_METHODS,
  BOT_CONNECTIONS_RPC_NAMESPACE,
  BotConnectionActivity,
  BotConnectionStartOAuthInput,
  BotConnectionsRpcGroup,
  BotConnectionsSetPolicyRpc,
} from "./botConnectionRpc.ts";
import {
  BotConnectionAuditEntry,
  BotConnectionAvailability,
  BotConnectionBinding,
  BotConnectionCredentialSummary,
  BotConnectionCredentialWrite,
  BotConnectionDeliverySummary,
  BotConnectionId,
  BotConnectionOperationSchema,
  BotConnectionOutboxSummary,
  BotConnectionPermissions,
  BotConnectionSummary,
} from "./botConnections.ts";

const decodeId = Schema.decodeUnknownSync(BotConnectionId);
const decodeCredentialWrite = Schema.decodeUnknownSync(BotConnectionCredentialWrite);
const encodeCredentialWrite = Schema.encodeSync(BotConnectionCredentialWrite);
const decodeCredentialSummary = Schema.decodeUnknownSync(BotConnectionCredentialSummary);
const encodeCredentialSummary = Schema.encodeSync(BotConnectionCredentialSummary);
const decodeConnection = Schema.decodeUnknownSync(BotConnectionSummary);
const encodeConnection = Schema.encodeSync(BotConnectionSummary);
const decodePermissions = Schema.decodeUnknownSync(BotConnectionPermissions);
const decodeOperation = Schema.decodeUnknownSync(BotConnectionOperationSchema);
const decodeBinding = Schema.decodeSync(BotConnectionBinding);
const encodeBinding = Schema.encodeSync(BotConnectionBinding);
const decodeDelivery = Schema.decodeSync(BotConnectionDeliverySummary);
const encodeDelivery = Schema.encodeSync(BotConnectionDeliverySummary);
const decodeUnknownDelivery = Schema.decodeUnknownSync(BotConnectionDeliverySummary);
const decodeOutbox = Schema.decodeSync(BotConnectionOutboxSummary);
const encodeOutbox = Schema.encodeSync(BotConnectionOutboxSummary);
const decodeUnknownOutbox = Schema.decodeUnknownSync(BotConnectionOutboxSummary);
const decodeActivity = Schema.decodeUnknownSync(BotConnectionActivity);
const encodeActivity = Schema.encodeSync(BotConnectionActivity);
const decodePolicy = Schema.decodeUnknownSync(BotConnectionsSetPolicyRpc.payloadSchema);
const decodeStart = Schema.decodeUnknownSync(BotConnectionStartOAuthInput);
const decodeAvailability = Schema.decodeUnknownSync(BotConnectionAvailability);
const decodeAudit = Schema.decodeSync(BotConnectionAuditEntry);
const encodeAudit = Schema.encodeSync(BotConnectionAuditEntry);
const decodeUnknownAudit = Schema.decodeUnknownSync(BotConnectionAuditEntry);

const timestamp = "2026-12-29T10:00:00.000Z";

const credentialSummary = {
  slot: "bot-token",
  configured: true,
  source: "stored" as const,
  updatedAt: timestamp,
};

const connectionSummary = {
  id: "conn-1",
  agentId: "agent-1",
  projectId: null,
  kind: "app" as const,
  driver: "slack",
  name: "Slack bot",
  enabled: true,
  permissions: {
    scopes: ["chat", "inbound"] as const,
    operations: ["messages.read"],
    allowedGroupIds: [],
    allowedDestinations: [],
    writes: "deny" as const,
  },
  config: { workspaceId: "T123" },
  secretRevision: 1,
  revision: 2,
  status: "connected" as const,
  lastCheckedAt: timestamp,
  lastErrorCode: null,
  credentials: [credentialSummary],
  createdAt: timestamp,
  updatedAt: timestamp,
};

test("bot connection ids trim and enforce the 128 character bound", () => {
  assert.equal(decodeId("  conn-1  "), "conn-1");
  assert.equal(decodeId("a".repeat(128)), "a".repeat(128));
  assert.throws(() => decodeId(""));
  assert.throws(() => decodeId("   "));
  assert.throws(() => decodeId("a".repeat(129)));
});

test("credential writes decode and encode every variant of the tagged union", () => {
  const variants = [
    { _tag: "keep", slot: "bot-token" },
    { _tag: "replace", slot: "bot-token", value: "xoxb-secret-value" },
    { _tag: "reference", slot: "bot-token", reference: "env:SLACK_BOT_TOKEN" },
    { _tag: "clear", slot: "bot-token" },
  ] as const;
  for (const variant of variants) {
    const decoded = decodeCredentialWrite(variant);
    assert.deepStrictEqual(decoded, variant);
    assert.deepStrictEqual(encodeCredentialWrite(decoded), variant);
  }
  assert.throws(() => decodeCredentialWrite({ _tag: "read", slot: "bot-token" }));
  assert.throws(() => decodeCredentialWrite({ _tag: "replace", slot: "bot-token" }));
  assert.throws(() => decodeCredentialWrite({ _tag: "reference", slot: "bot-token" }));
});

test("credential write validation enforces secret value and reference bounds", () => {
  assert.deepStrictEqual(
    decodeCredentialWrite({ _tag: "replace", slot: "bot-token", value: "a".repeat(16384) }),
    { _tag: "replace", slot: "bot-token", value: "a".repeat(16384) },
  );
  assert.throws(() => decodeCredentialWrite({ _tag: "replace", slot: "bot-token", value: "" }));
  assert.throws(() =>
    decodeCredentialWrite({ _tag: "replace", slot: "bot-token", value: "a".repeat(16385) }),
  );
  assert.deepStrictEqual(
    decodeCredentialWrite({ _tag: "reference", slot: "bot-token", reference: "r".repeat(512) }),
    { _tag: "reference", slot: "bot-token", reference: "r".repeat(512) },
  );
  assert.throws(() =>
    decodeCredentialWrite({ _tag: "reference", slot: "bot-token", reference: "r".repeat(513) }),
  );
  assert.throws(() =>
    decodeCredentialWrite({ _tag: "reference", slot: "bot-token", reference: "  " }),
  );
  assert.throws(() => decodeCredentialWrite({ _tag: "keep", slot: "s".repeat(65) }));
  assert.throws(() => decodeCredentialWrite({ _tag: "clear", slot: "" }));
});

test("credential summaries never carry raw secret values or references", () => {
  assert.deepStrictEqual(Object.keys(BotConnectionCredentialSummary.fields).sort(), [
    "configured",
    "slot",
    "source",
    "updatedAt",
  ]);
  const decoded = decodeCredentialSummary({
    ...credentialSummary,
    value: "xoxb-raw-secret",
    reference: "env:SLACK_BOT_TOKEN",
  });
  assert.deepStrictEqual(decoded, credentialSummary);
  assert.isFalse("value" in decoded);
  assert.isFalse("reference" in decoded);
  const encoded = encodeCredentialSummary(decoded) as Record<string, unknown>;
  assert.isFalse("value" in encoded);
  assert.isFalse("reference" in encoded);
  assert.notInclude(JSON.stringify(encoded), "xoxb-raw-secret");
});

test("connection summaries round-trip and drop injected secret material", () => {
  const decoded = decodeConnection(connectionSummary);
  assert.equal(decoded.id, "conn-1");
  assert.deepStrictEqual(encodeConnection(decoded), connectionSummary);

  const withSecrets = decodeConnection({
    ...connectionSummary,
    credentials: [
      {
        ...credentialSummary,
        value: "xoxb-raw-secret",
        reference: "env:SLACK_BOT_TOKEN",
      },
    ],
  });
  assert.deepStrictEqual(encodeConnection(withSecrets), connectionSummary);
  const encodedJson = JSON.stringify(encodeConnection(withSecrets));
  assert.notInclude(encodedJson, "xoxb-raw-secret");
  assert.notInclude(encodedJson, "SLACK_BOT_TOKEN");
});

test("connection summary validation rejects unknown enums and invalid field types", () => {
  assert.throws(() => decodeConnection({ ...connectionSummary, kind: "webhook" }));
  assert.throws(() => decodeConnection({ ...connectionSummary, status: "healthy" }));
  assert.throws(() => decodeConnection({ ...connectionSummary, createdAt: 123 }));
  assert.throws(() => decodeConnection({ ...connectionSummary, name: "n".repeat(121) }));
  assert.throws(() =>
    decodePermissions({
      scopes: ["unknown"],
      operations: [],
      allowedGroupIds: [],
      allowedDestinations: [],
      writes: "deny",
    }),
  );
  assert.throws(() =>
    decodePermissions({
      scopes: ["chat"],
      operations: [],
      allowedGroupIds: [],
      allowedDestinations: [],
      writes: "maybe",
    }),
  );
  assert.deepStrictEqual(
    decodePermissions({
      scopes: ["chat", "inbound"],
      operations: ["messages.read"],
      allowedGroupIds: [],
      allowedDestinations: [],
      writes: "ask",
    }).writes,
    "ask",
  );
});

test("operation schema description allows 2000 characters and rejects more", () => {
  const base = {
    name: "issues.create",
    title: "Create issue",
    readOnly: false,
    destructive: false,
    inputSchema: { type: "object" },
  };
  assert.equal(
    decodeOperation({ ...base, description: "d".repeat(2000) }).description.length,
    2000,
  );
  assert.equal(decodeOperation({ ...base, description: "" }).description, "");
  assert.throws(() => decodeOperation({ ...base, description: "d".repeat(2001) }));
  assert.throws(() => decodeOperation({ ...base, description: "", name: "n".repeat(161) }));
});

test("delivery, outbox, binding, and audit summaries decode with the expected fields", () => {
  const binding = {
    id: "binding-1",
    connectionId: "conn-1",
    publicHookId: "hook-1",
    externalAccountId: null,
    externalChannelId: "C123",
    eventFilter: { events: ["app_mention"] },
    replyPolicy: "inbox" as const,
    enabled: true,
    revision: 1,
  };
  const decodedBinding = decodeBinding(binding);
  assert.equal(decodedBinding.id, "binding-1");
  assert.deepStrictEqual(encodeBinding(decodedBinding), binding);

  const delivery = {
    id: "delivery-1",
    bindingId: "binding-1",
    connectionId: "conn-1",
    externalEventId: "Ev123",
    receivedAt: timestamp,
    state: "queued" as const,
    messageId: null,
    runId: null,
    attempts: 0,
    nextAttemptAt: null,
    errorCode: null,
  };
  const decodedDelivery = decodeDelivery(delivery);
  assert.equal(decodedDelivery.state, "queued");
  assert.deepStrictEqual(encodeDelivery(decodedDelivery), delivery);
  assert.throws(() => decodeUnknownDelivery({ ...delivery, state: "pending" }));

  const outbox = {
    id: "outbox-1",
    connectionId: "conn-1",
    deliveryId: null,
    originRunId: "run-1",
    operation: "messages.send",
    idempotencyKey: "key-1",
    status: "awaiting-approval" as const,
    attempts: 0,
    nextAttemptAt: null,
    externalResultId: null,
  };
  const decodedOutbox = decodeOutbox(outbox);
  assert.equal(decodedOutbox.status, "awaiting-approval");
  assert.deepStrictEqual(encodeOutbox(decodedOutbox), outbox);
  assert.throws(() => decodeUnknownOutbox({ ...outbox, status: "queued" }));
  const history = { deliveries: [], outbox: [outbox], audit: [] };
  assert.deepStrictEqual(encodeActivity(decodeActivity(history)), history);
  const activity = { ...history, pendingApprovals: [outbox] };
  assert.deepStrictEqual(encodeActivity(decodeActivity(activity)), activity);

  const audit = {
    id: "audit-1",
    agentId: "agent-1",
    connectionId: null,
    threadId: null,
    runId: null,
    action: "messages.send",
    outcome: "denied" as const,
    errorCode: "policy.denied",
    createdAt: timestamp,
  };
  const decodedAudit = decodeAudit(audit);
  assert.equal(decodedAudit.outcome, "denied");
  assert.deepStrictEqual(encodeAudit(decodedAudit), audit);
  assert.throws(() => decodeUnknownAudit({ ...audit, outcome: "skipped" }));
});

test("policy and OAuth RPCs retain concurrency and callback fields while accepting older clients", () => {
  const policy = { agentId: "agent-1", mode: "selected" };
  assert.deepStrictEqual(decodePolicy(policy), policy);
  assert.equal(decodePolicy({ ...policy, expectedRevision: 0 }).expectedRevision, 0);
  assert.throws(() => decodePolicy({ ...policy, expectedRevision: 1.5 }));

  assert.isUndefined(decodeStart({ id: "conn-1" }).remoteClient);
  assert.isTrue(decodeStart({ id: "conn-1", remoteClient: true }).remoteClient);
  const legacy = {
    available: true,
    canManage: true,
    strictIsolationSupportedProviders: [],
    webhookBaseUrl: null,
  };
  assert.deepStrictEqual(decodeAvailability(legacy), legacy);
  for (const oauthCallbackBaseUrl of [null, "https://bots.example.com"]) {
    const availability = { ...legacy, oauthCallbackBaseUrl };
    assert.deepStrictEqual(decodeAvailability(availability), availability);
  }
});

test("driver catalog validates every entry and covers all driver ids", () => {
  const decodeCatalog = Schema.decodeUnknownSync(Schema.Array(BotConnectorCatalogEntry));
  const decoded = decodeCatalog(BOT_CONNECTOR_CATALOG);
  assert.deepStrictEqual(decoded, BOT_CONNECTOR_CATALOG);
  assert.equal(new Set(decoded.map((entry) => entry.id)).size, 10);
  assert.deepStrictEqual(
    decoded.map((entry) => entry.id),
    [
      "slack",
      "discord",
      "telegram",
      "github",
      "linear",
      "jira",
      "notion",
      "google",
      "custom-http",
      "custom-mcp",
    ],
  );
  assert.throws(() => decodeCatalog([{ ...BOT_CONNECTOR_CATALOG[0], kind: "webhook" }]));
});

test("driver config schemas decode minimal payloads with defaults and reject invalid ones", () => {
  const decodeSlack = Schema.decodeUnknownSync(SlackConnectionConfig);
  assert.deepStrictEqual(decodeSlack({ workspaceId: "T123" }), {
    workspaceId: "T123",
    allowedChannelIds: [],
    allowDirectMessages: false,
  });
  assert.throws(() => decodeSlack({}));
  const slack = decodeSlack({
    workspaceId: "T123",
    workspaceName: "Acme",
    defaultChannelId: "C1",
    allowedChannelIds: ["C1", "C2"],
    allowDirectMessages: true,
    botUserId: "U1",
  });
  assert.equal(slack.allowDirectMessages, true);
  assert.deepStrictEqual(slack.allowedChannelIds, ["C1", "C2"]);

  const decodeHttp = Schema.decodeUnknownSync(CustomHttpConnectionConfig);
  assert.deepStrictEqual(decodeHttp({ baseUrl: "https://api.example.com", authType: "bearer" }), {
    baseUrl: "https://api.example.com",
    allowPrivateNetwork: false,
    authType: "bearer",
    defaultHeaders: {},
    operations: [],
  });
  const http = decodeHttp({
    baseUrl: "https://api.example.com",
    authType: "api-key",
    apiKeyHeader: "X-API-Key",
    defaultHeaders: { Accept: "application/json" },
    operations: [
      {
        name: "issues.create",
        method: "POST",
        pathTemplate: "/issues",
        readOnly: false,
        queryParams: [{ name: "dryRun", required: false }],
        bodySchema: { type: "object" },
      },
    ],
  });
  assert.equal(http.apiKeyHeader, "X-API-Key");
  assert.equal(http.operations.length, 1);
  assert.equal(http.operations[0]?.description, "");
  assert.throws(() => decodeHttp({ baseUrl: "https://api.example.com", authType: "digest" }));
  assert.throws(() =>
    decodeHttp({
      baseUrl: "https://api.example.com",
      authType: "none",
      operations: [{ name: "bad", method: "TRACE", pathTemplate: "/x" }],
    }),
  );

  const decodeMcp = Schema.decodeUnknownSync(CustomMcpConnectionConfig);
  assert.deepStrictEqual(
    decodeMcp({
      transport: "stdio",
      command: "npx",
      args: ["-y", "@example/mcp"],
      envKeys: ["API_TOKEN"],
      commandApproved: true,
    }),
    {
      transport: "stdio",
      command: "npx",
      args: ["-y", "@example/mcp"],
      envKeys: ["API_TOKEN"],
      commandApproved: true,
    },
  );
  assert.equal(
    decodeMcp({ transport: "http", url: "https://mcp.example.com" }).url,
    "https://mcp.example.com",
  );
  assert.throws(() => decodeMcp({ transport: "websocket", url: "wss://example.com" }));
});

test("bot connections RPC group exposes every named method in the namespace", () => {
  const methodNames = Object.keys(BOT_CONNECTIONS_RPC_METHODS);
  assert.equal(methodNames.length, 27);
  assert.equal(BotConnectionsRpcGroup.requests.size, methodNames.length);
  for (const method of Object.values(BOT_CONNECTIONS_RPC_METHODS)) {
    assert.isTrue(method.startsWith(`${BOT_CONNECTIONS_RPC_NAMESPACE}.`));
    assert.isTrue(BotConnectionsRpcGroup.requests.has(method), method);
  }
  assert.isFalse(BotConnectionsRpcGroup.requests.has(`${BOT_CONNECTIONS_RPC_NAMESPACE}.unknown`));
});

test("protected bot connection methods require the providers manage scope", () => {
  const protectedMethods = [
    BOT_CONNECTIONS_RPC_METHODS.get,
    BOT_CONNECTIONS_RPC_METHODS.catalog,
    BOT_CONNECTIONS_RPC_METHODS.listLinkableServers,
    BOT_CONNECTIONS_RPC_METHODS.setPolicy,
    BOT_CONNECTIONS_RPC_METHODS.save,
    BOT_CONNECTIONS_RPC_METHODS.remove,
    BOT_CONNECTIONS_RPC_METHODS.setEnabled,
    BOT_CONNECTIONS_RPC_METHODS.setCredentials,
    BOT_CONNECTIONS_RPC_METHODS.clearCredentials,
    BOT_CONNECTIONS_RPC_METHODS.test,
    BOT_CONNECTIONS_RPC_METHODS.discoverTools,
    BOT_CONNECTIONS_RPC_METHODS.startOAuth,
    BOT_CONNECTIONS_RPC_METHODS.oauthStatus,
    BOT_CONNECTIONS_RPC_METHODS.cancelOAuth,
    BOT_CONNECTIONS_RPC_METHODS.disconnectOAuth,
    BOT_CONNECTIONS_RPC_METHODS.linkServer,
    BOT_CONNECTIONS_RPC_METHODS.unlinkServer,
    BOT_CONNECTIONS_RPC_METHODS.saveBinding,
    BOT_CONNECTIONS_RPC_METHODS.removeBinding,
    BOT_CONNECTIONS_RPC_METHODS.retryDelivery,
    BOT_CONNECTIONS_RPC_METHODS.approveAction,
    BOT_CONNECTIONS_RPC_METHODS.rejectAction,
  ];
  for (const method of protectedMethods) {
    assert.deepStrictEqual(clientRpcRequiredScopes(method, undefined), [AuthProvidersManageScope]);
  }
});
