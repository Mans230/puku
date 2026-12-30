import {
  AuthProvidersManageScope,
  type AuthSessionId,
  type ProjectId,
  type ServerSettings,
} from "@t3tools/contracts";
import {
  isLocalLoopbackHost,
  isPrivateNetworkHost,
  isTailnetHost,
} from "@t3tools/shared/hostClassification";
import { parseSemver } from "@t3tools/shared/semver";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { stableStringify } from "@t3tools/shared/relaySigning";
import {
  type BOT_CONNECTIONS_RPC_METHODS,
  type BotConnectionActivity,
  type BotConnectionAuditEntry,
  type BotConnectionAvailability,
  type BotConnectionChangeEvent,
  type BotConnectionCredentialWrite,
  BotConnectionDeliverySummary,
  BotConnectionId,
  type BotConnectionPolicy,
  type BotConnectionsRpcGroup,
  type BotLinkableServerSummary,
  type BotMcpLink,
  type TaskAgentId,
  TaskError,
} from "@t3tools/tasks-contracts/v1";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as HttpServer from "effect/http/HttpServer";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import type * as Rpc from "effect/rpc/Rpc";
import type * as RpcGroup from "effect/rpc/RpcGroup";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import {
  type AgentToolPolicyDecision,
  type AgentToolPolicyResolver,
  ProviderRegistry,
  supportsStrictMcpIsolation,
  strictMcpIsolationError,
  ServerConfig,
  ServerSecretStore,
  ServerSettingsService,
} from "../../../../apps/server/src/extensionApi.ts";
import {
  CLOUD_ENDPOINT_RUNTIME_CONFIG,
  decodeRuntimeConfig,
  RELAY_URL_SECRET,
} from "../../../../apps/server/src/cloud/config.ts";
import { CloudManagedEndpointRuntime } from "../../../../apps/server/src/cloud/ManagedEndpointRuntime.ts";
import { DirectEndpoints } from "../../../../apps/server/src/environment/DirectEndpoints.ts";
import { AuthSessionRepository } from "../../../../apps/server/src/persistence/AuthSessions.ts";
import { relayHookBaseUrl } from "../../../../apps/server/src/scheduledTasks/ScheduledTaskService.ts";
import { resolveLocalOrigin } from "../../../../apps/server/src/startupAccess.ts";
import { BotService } from "../bots/BotService.ts";
import { BotConnectionBroker, BotConnectionBrokerError } from "./BotConnectionBroker.ts";
import { BotConnectionDelivery } from "./BotConnectionDelivery.ts";
import { BotConnectionHealth, summarizeConnection } from "./BotConnectionHealth.ts";
import {
  BotConnectionOAuth,
  BotOAuthError,
  resolveBotOAuthEndpoints,
} from "./BotConnectionOAuth.ts";
import { BotConnectionOwnerResolver, type BotExecutionContext } from "./BotConnectionOwner.ts";
import { resolveAgentToolPolicyDecision } from "./BotConnectionPolicy.ts";
import {
  BotConnectionConflictError,
  BotConnectionNotFoundError,
  type BotConnectionRecord,
  BotConnectionRepository,
} from "./BotConnectionRepository.ts";
import {
  botConnectionOAuthGrantKey,
  matchesOAuthKey,
  BotConnectionSecrets,
  BotConnectionSecretsError,
  type BotConnectionSecretRecordInput,
} from "./BotConnectionSecrets.ts";
import { BOT_CONNECTOR_CATALOG } from "./drivers/catalog.ts";
import { BotDriverRegistry } from "./drivers/registry.ts";
import { BotDriverError } from "./drivers/types.ts";
import type { BotOAuthCallbackHttpHandler } from "./httpRoutes.ts";
import { BotMcpClientPool } from "./mcp/BotMcpClientPool.ts";

type Methods = typeof BOT_CONNECTIONS_RPC_METHODS;
type Input<K extends keyof Methods> = Rpc.Payload<
  Rpc.ExtractTag<RpcGroup.Rpcs<typeof BotConnectionsRpcGroup>, Methods[K]>
>;
const nowIso = Effect.map(DateTime.now, DateTime.formatIso);
const decodeDelivery = Schema.decodeEffect(BotConnectionDeliverySummary);
const isTaskError = Schema.is(TaskError);
const isConflict = Schema.is(BotConnectionConflictError);
const isMissing = Schema.is(BotConnectionNotFoundError);
const isBrokerError = Schema.is(BotConnectionBrokerError);
const isOAuthError = Schema.is(BotOAuthError);
const isSecretsError = Schema.is(BotConnectionSecretsError);
const isDriverError = Schema.is(BotDriverError);

function asTaskError(error: unknown): TaskError {
  if (isTaskError(error)) return error;
  if (isConflict(error)) return new TaskError({ code: "CONFLICT", message: error.message });
  if (isMissing(error)) return new TaskError({ code: "NOT_FOUND", message: error.message });
  if (isBrokerError(error) || isOAuthError(error))
    return new TaskError({ code: error.code, message: error.message });
  if (isSecretsError(error))
    return new TaskError({
      code: "CREDENTIAL_ERROR",
      message: "Couldn't update the connection credentials.",
    });
  if (isDriverError(error))
    return new TaskError({
      code: "INVALID_CONFIG",
      message: "Check the connection settings and try again.",
    });
  return new TaskError({
    code: "STORE_ERROR",
    message: "Couldn't access the bot connection data.",
  });
}

const makeChanges = Effect.gen(function* () {
  const hub = yield* Effect.acquireRelease(
    PubSub.unbounded<BotConnectionChangeEvent>(),
    PubSub.shutdown,
  );
  const publish = Effect.fn("BotConnectionChanges.publish")(function* (
    kind: BotConnectionChangeEvent["kind"],
    agentId: TaskAgentId,
    connectionId: BotConnectionId | null = null,
  ) {
    yield* PubSub.publish(hub, { kind, agentId, connectionId, timestamp: yield* nowIso });
  });
  const subscribe = ({ agentId }: Input<"subscribe"> = {}) =>
    Stream.fromPubSub(hub).pipe(
      Stream.filter((event) => agentId === undefined || agentId === event.agentId),
    );
  return { publish, subscribe };
});

export class BotConnectionChanges extends Context.Service<
  BotConnectionChanges,
  Effect.Success<typeof makeChanges>
>()("@t3tools/tasks-server/botConnections/BotConnectionService/BotConnectionChanges") {}
export const BotConnectionChangesLive = Layer.effect(BotConnectionChanges, makeChanges);

function publicOAuthOrigin(value: string) {
  const url = URL.parse(value);
  if (
    !url ||
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/" ||
    url.hostname.includes("*") ||
    url.port === "0" ||
    url.origin.length > 512 ||
    (isPrivateNetworkHost(url.hostname) && !isTailnetHost(url.hostname))
  )
    return null;
  return url;
}

const oauthSlot = (driver: string) => {
  switch (driver) {
    case "slack":
      return "bot-token";
    case "github":
      return "token";
    case "linear":
      return "api-key";
    case "notion":
      return "api-token";
    default:
      return "oauth-token";
  }
};

const oauthClient = Effect.fn("BotConnectionService.oauthClient")(function* (
  connection: BotConnectionRecord,
  secrets: BotConnectionSecrets["Service"],
) {
  const value = (name: string) => {
    const row = connection.secrets.find(
      (slot) => slot.slot === name && slot.sourceKind !== "oauth",
    );
    return row ? secrets.resolveSlot(row) : Effect.succeed(null);
  };
  const clientId = yield* value("oauth-client-id");
  const clientSecret = yield* value("oauth-client-secret");
  const { driver, config } = connection;
  const custom = driver === "custom-http" || driver === "custom-mcp";
  const endpoints = resolveBotOAuthEndpoints(
    driver,
    custom
      ? {
          issuer: (yield* value("oauth-issuer")) ?? "",
          authorizationEndpoint: (yield* value("oauth-authorization-endpoint")) ?? "",
          tokenEndpoint: (yield* value("oauth-token-endpoint")) ?? "",
        }
      : undefined,
  );
  const resource =
    driver === "custom-mcp" ? config.url : driver === "custom-http" ? config.baseUrl : undefined;
  if (
    !clientId ||
    !endpoints?.issuer ||
    (driver === "custom-http" && config.authType !== "oauth") ||
    (driver === "custom-mcp" && config.transport === "stdio")
  ) {
    return yield* new BotOAuthError({ code: "INVALID_CONFIG" });
  }
  return {
    ...endpoints,
    clientId,
    ...(clientSecret && { clientSecret }),
    ...(typeof resource === "string" && { resource }),
  };
});

// OAuth rows point at a refreshable grant. Drivers may only receive the access token,
// never the stored grant, refresh token or OAuth client credentials.
export const BotConnectionDriverSecretsLive = Layer.effect(
  BotConnectionSecrets,
  Effect.gen(function* () {
    const raw = yield* BotConnectionSecrets;
    const oauth = yield* BotConnectionOAuth;
    const repository = yield* BotConnectionRepository;
    const sql = yield* SqlClient.SqlClient;
    const resolveSlot = Effect.fn("BotConnectionService.resolveSlot")(
      function* (row: BotConnectionSecretRecordInput) {
        if ((row.sourceKind ?? row.source_kind) !== "oauth") return yield* raw.resolveSlot(row);
        const storeKey = row.storeKey ?? row.store_key;
        if (!storeKey) return yield* new BotOAuthError({ code: "GRANT_NOT_FOUND" });
        const [source] = yield* sql<{
          id: BotConnectionId;
        }>`SELECT connection_id AS id FROM bot_connection_secrets
        WHERE store_key = ${storeKey} AND source_kind = 'oauth' AND slot = ${row.slot ?? null}`;
        const connection = source && (yield* repository.getConnection(source.id));
        if (
          !connection ||
          !connection.secrets.some(
            (slot) =>
              slot.slot === row.slot &&
              slot.storeKey === storeKey &&
              slot.revision === row.revision,
          )
        ) {
          return yield* new BotOAuthError({ code: "GRANT_MISMATCH" });
        }
        const client = yield* oauthClient(connection, raw);
        // A custom server URL or issuer can change without replacing its credentials.
        // A grant belongs to the resource approved at sign-in.
        const binding = { ...client, agentId: connection.agentId, connectionId: connection.id };
        if (!matchesOAuthKey(botConnectionOAuthGrantKey(binding), storeKey))
          return yield* new BotOAuthError({ code: "GRANT_MISMATCH" });
        return yield* oauth.getValidAccessToken({
          ...binding,
          storeKey,
        });
      },
      Effect.mapError(
        (cause) =>
          new BotConnectionSecretsError({
            cause,
            operation: "resolveSlot",
            reason: "credential-unavailable",
          }),
      ),
    );
    const resolveAll: BotConnectionSecrets["Service"]["resolveAll"] = Effect.fn(
      "BotConnectionService.resolveAll",
    )(function* (records) {
      const rows: ReadonlyArray<BotConnectionSecretRecordInput> = Array.isArray(records)
        ? records
        : Array.from(records instanceof Map ? records : Object.entries(records), ([slot, row]) => ({
            slot,
            ...row,
          }));
      const values = yield* raw.resolveAll(
        rows.filter(
          (row) =>
            (row.sourceKind ?? row.source_kind) !== "oauth" &&
            !row.slot?.startsWith("oauth-client-") &&
            !["oauth-issuer", "oauth-authorization-endpoint", "oauth-token-endpoint"].includes(
              row.slot ?? "",
            ),
        ),
      );
      for (const row of rows) {
        if ((row.sourceKind ?? row.source_kind) !== "oauth" || !row.slot) continue;
        const token = yield* resolveSlot(row);
        if (token) values[row.slot] = token;
      }
      return values;
    });
    return BotConnectionSecrets.of({ ...raw, resolveSlot, resolveAll });
  }),
);

const linkableServers = Effect.fn("BotConnectionService.linkableServers")(function* (
  settings: ServerSettings,
  projectId: ProjectId | null,
  digest: Digest.Digest["Service"],
) {
  const effective = resolveProjectSettings(settings, projectId).settings.mcpServers;
  const overrides =
    projectId === null ? undefined : settings.projectSettingsOverrides[projectId]?.mcpServers;
  const servers: BotLinkableServerSummary[] = [];
  for (const serverName of Object.keys(effective).toSorted()) {
    const server = effective[serverName]!;
    const project =
      overrides &&
      Object.hasOwn(overrides, serverName) &&
      overrides[serverName]?.transport !== undefined;
    const sourceScope = project ? "project" : "environment";
    const sourceProjectId = project ? projectId : null;
    const config = stableStringify({ sourceScope, sourceProjectId, serverName, server });
    servers.push({
      sourceScope,
      sourceProjectId,
      serverName,
      transport: server.transport.type,
      enabled: server.enabled,
      configDigest: yield* digest.digestHex(Digest.sha256, new TextEncoder().encode(config)),
    });
  }
  return servers;
});

const matchesLink = (server: BotLinkableServerSummary, link: Input<"linkServer">) =>
  server.sourceScope === link.sourceScope &&
  server.sourceProjectId === (link.sourceProjectId ?? null) &&
  server.serverName === link.serverName &&
  server.configDigest === link.approvedConfigDigest;

function linkInScope(owner: BotExecutionContext, link: BotMcpLink) {
  const { scopes, allowedGroupIds } = link.permissions;
  switch (owner.kind) {
    case "bot-chat":
      return !owner.isWelcomeTurn && scopes.includes("chat");
    case "bot-task":
      return (
        owner.provenanceVerified &&
        !owner.isSharedGroupTask &&
        owner.projectId === owner.taskProjectId &&
        scopes.includes("task")
      );
    case "bot-routine":
      return owner.scheduleOwnerAgentId === owner.agentId && scopes.includes("routine");
    case "bot-group-chief":
      return (
        owner.isCurrentChief &&
        owner.userRootedDispatch &&
        allowedGroupIds.includes(owner.groupId) &&
        scopes.includes("group")
      );
    default:
      return false;
  }
}

const isolated: AgentToolPolicyDecision = {
  suppressConfiguredServers: true,
  suppressNativeServers: true,
  allowedConfiguredServerNames: [],
  requireStrictIsolation: true,
  revision: "bot-isolated",
};

const make = Effect.gen(function* () {
  const repository = yield* BotConnectionRepository;
  const secrets = yield* BotConnectionSecrets;
  const broker = yield* BotConnectionBroker;
  const bots = yield* BotService;
  const supportedInstances = (yield* ProviderRegistry).getProviders.pipe(
    Effect.map((providers) =>
      providers
        .filter(
          (provider) =>
            provider.enabled &&
            supportsStrictMcpIsolation(
              provider.driver,
              (parseSemver(provider.version ?? "")?.major ?? 0) >= 2,
            ),
        )
        .map((provider) => provider.instanceId),
    ),
  );
  const pool = yield* BotMcpClientPool;
  const health = yield* BotConnectionHealth;
  const drivers = yield* BotDriverRegistry;
  const oauth = yield* BotConnectionOAuth;
  const delivery = yield* BotConnectionDelivery;
  const { publish, subscribe } = yield* BotConnectionChanges;
  const owners = yield* BotConnectionOwnerResolver;
  const settings = yield* ServerSettingsService;
  const sql = yield* SqlClient.SqlClient;
  const digest = yield* Digest.Digest;
  const locks = yield* KeyedLock.make<BotConnectionId>();
  const scope = yield* Effect.scope;
  const sessions = Option.getOrUndefined(yield* Effect.serviceOption(AuthSessionRepository));
  const store = Option.getOrUndefined(yield* Effect.serviceOption(ServerSecretStore));
  const server = Option.getOrUndefined(yield* Effect.serviceOption(ServerConfig));
  const managedEndpoint = Option.getOrUndefined(
    yield* Effect.serviceOption(CloudManagedEndpointRuntime),
  );
  const directEndpoints = Option.getOrUndefined(yield* Effect.serviceOption(DirectEndpoints));
  const configuredOrigin = yield* Config.String("T3CODE_BOT_OAUTH_CALLBACK_ORIGIN").pipe(
    Effect.orElseSucceed(() => ""),
  );
  const address = Option.getOrUndefined(
    yield* Effect.serviceOption(HttpServer.HttpServer),
  )?.address;

  const requireConnection = Effect.fn("BotConnectionService.requireConnection")(function* (
    id: BotConnectionId,
  ) {
    const row = yield* repository.getConnection(id);
    if (!row) return yield* new BotConnectionNotFoundError({ entity: "connection" });
    return row;
  });

  const invalidate = Effect.fn("BotConnectionService.invalidate")(function* (
    id: BotConnectionId,
    previousRevision: number | null,
  ) {
    yield* broker.revokeConnectionLeases(id, previousRevision);
    yield* pool.invalidateConnection(id);
  });
  const changed = Effect.fn("BotConnectionService.changed")(function* (
    connection: BotConnectionRecord,
    kind: "connection" | "credentials" | "oauth" | "binding",
    previousRevision: number | null,
  ) {
    yield* invalidate(connection.id, previousRevision);
    yield* publish(kind, connection.agentId, connection.id);
  }, Effect.uninterruptible);
  const agentChanged = Effect.fn("BotConnectionService.agentChanged")(function* (
    agentId: TaskAgentId,
    kind: "policy" | "link",
  ) {
    const rows = yield* repository.listConnections(agentId);
    yield* Effect.forEach(rows, (row) => invalidate(row.id, null), {
      concurrency: "unbounded",
      discard: true,
    });
    yield* publish(kind, agentId);
  }, Effect.uninterruptible);

  const readWebhookOrigin = Effect.gen(function* () {
    if (!store) return null;
    const url = yield* store.get(RELAY_URL_SECRET);
    const runtime = yield* store.get(CLOUD_ENDPOINT_RUNTIME_CONFIG);
    if (Option.isNone(url) || Option.isNone(runtime)) return null;
    const config = decodeRuntimeConfig(new TextDecoder().decode(runtime.value));
    if (Option.isNone(config)) return null;
    const relay = URL.parse(new TextDecoder().decode(url.value));
    if (
      !relay ||
      !["https:", "http:"].includes(relay.protocol) ||
      relay.username ||
      relay.password ||
      relay.search ||
      relay.hash
    )
      return null;
    const base = relayHookBaseUrl({
      relayUrl: relay.href,
      tunnelName: config.value.tunnelName,
    });
    return base && base.length <= 512 ? base : null;
  }).pipe(Effect.orElseSucceed(() => null));

  const readOAuthCallbackOrigin = Effect.gen(function* () {
    if (configuredOrigin) return publicOAuthOrigin(configuredOrigin);
    const dev = server?.devUrl;
    const publicDev = dev && publicOAuthOrigin(dev.origin);
    if (publicDev) return publicDev;

    // The bot webhook relay only accepts POSTs. OAuth returns to the environment itself.
    const connector = managedEndpoint && (yield* managedEndpoint.inspectConnector);
    if (connector?.hostname && (connector.readyConnections ?? 0) > 0) {
      const tunnel = publicOAuthOrigin(`https://${connector.hostname}`);
      if (tunnel) return tunnel;
    }
    if (server?.tailscaleServeEnabled && directEndpoints) {
      for (const endpoint of yield* directEndpoints.resolveAvailable()) {
        const served = publicOAuthOrigin(endpoint.httpBaseUrl);
        if (served) return served;
      }
    }

    const port = address && "port" in address ? address.port : server?.port;
    const local = dev ?? (port ? URL.parse(resolveLocalOrigin(server?.host, port)) : null);
    return local &&
      ["http:", "https:"].includes(local.protocol) &&
      ["127.0.0.1", "localhost", "[::1]"].includes(local.hostname)
      ? local
      : null;
  });

  const availability = Effect.fn("BotConnectionService.availability")(function* (
    sessionId?: AuthSessionId,
  ): Effect.fn.Return<BotConnectionAvailability> {
    const session =
      sessions && sessionId
        ? Option.getOrUndefined(
            yield* sessions.getById({ sessionId }).pipe(Effect.orElseSucceed(() => Option.none())),
          )
        : undefined;
    return {
      available: true,
      canManage: session?.revokedAt === null && session.scopes.includes(AuthProvidersManageScope),
      strictIsolationSupportedProviders: yield* supportedInstances,
      webhookBaseUrl: yield* readWebhookOrigin,
      oauthCallbackBaseUrl: (yield* readOAuthCallbackOrigin)?.origin ?? null,
    };
  });

  const catalog = Effect.succeed(BOT_CONNECTOR_CATALOG);
  const list = Effect.fn("BotConnectionService.list")(function* ({ agentId }: Input<"list">) {
    if (agentId) return (yield* repository.listConnections(agentId)).map(summarizeConnection);
    const agents = yield* sql<{
      id: TaskAgentId;
    }>`SELECT DISTINCT agent_id AS id FROM bot_connections ORDER BY agent_id`;
    const rows = yield* Effect.forEach(agents, ({ id }) => repository.listConnections(id));
    return rows.flat().map(summarizeConnection);
  }, Effect.mapError(asTaskError));

  const get = Effect.fn("BotConnectionService.get")(function* ({ id }: Input<"get">) {
    const row = yield* repository.getConnection(id);
    return row ? summarizeConnection(row) : null;
  }, Effect.mapError(asTaskError));

  const policyFor = Effect.fn("BotConnectionService.policyFor")(function* (agentId: TaskAgentId) {
    const policy = yield* repository.getPolicy(agentId);
    if (policy) return policy;
    // Migration 67 seeded existing bots with inherit. A new bot has no policy row until its first edit.
    const [bot] = yield* sql<{ createdAt: string }>`SELECT a.created_at AS createdAt
      FROM bots b JOIN task_agents a ON a.id = b.agent_id WHERE b.agent_id = ${agentId}`;
    if (!bot) return yield* new TaskError({ code: "NOT_FOUND", message: "Bot was not found." });
    return {
      agentId,
      mode: "dedicated",
      revision: 0,
      updatedAt: bot.createdAt,
    } satisfies BotConnectionPolicy;
  });

  const status = Effect.fn("BotConnectionService.status")(
    function* ({ agentId }: Input<"status">) {
      return {
        agentId,
        policy: yield* policyFor(agentId),
        connections: yield* list({ agentId }),
        links: yield* repository.listMcpLinks(agentId),
        bindings: yield* repository.listBindingsForAgent(agentId),
      };
    },
    sql.withTransaction,
    Effect.mapError(asTaskError),
  );

  const activity = Effect.fn("BotConnectionService.activity")(
    function* ({ agentId, connectionId, limit = 50 }: Input<"activity">) {
      const count = Math.max(1, Math.min(200, limit));
      // Older clients find approvals in outbox. Only recent history counts toward the limit.
      const pendingApprovals = yield* repository.listPendingApprovalsForAgent(
        agentId,
        undefined,
        connectionId,
      );
      const recent = yield* repository.listOutboxForAgent(agentId, count, {
        connectionId,
        excludePendingApprovals: true,
      });
      const outbox = [...pendingApprovals, ...recent];
      if (agentId && !connectionId) {
        return {
          deliveries: yield* repository.listDeliveriesForAgent(agentId, count),
          pendingApprovals,
          outbox,
          audit: yield* repository.listAuditForAgent(agentId, count),
        };
      }
      // Apply optional filters before LIMIT and never select request arguments or inbound bodies.
      const connection = connectionId ? sql`AND connection_id = ${connectionId}` : sql``;
      const owner = agentId
        ? sql`AND connection_id IN (SELECT id FROM bot_connections WHERE agent_id = ${agentId})`
        : sql``;
      const deliveries =
        yield* sql<BotConnectionDeliverySummary>`SELECT id, binding_id AS bindingId,
      connection_id AS connectionId, external_event_id AS externalEventId, received_at AS receivedAt,
      state, message_id AS messageId, run_id AS runId, attempts, next_attempt_at AS nextAttemptAt, error_code AS errorCode
      FROM bot_connection_deliveries WHERE 1 ${connection} ${owner} ORDER BY received_at DESC, id DESC LIMIT ${count}`;
      const audit =
        yield* sql<BotConnectionAuditEntry>`SELECT id, agent_id AS agentId, connection_id AS connectionId,
      thread_id AS threadId, run_id AS runId, action, outcome, error_code AS errorCode, created_at AS createdAt
      FROM bot_connection_audit WHERE 1 ${connection} ${agentId ? sql`AND agent_id = ${agentId}` : sql``}
      ORDER BY created_at DESC, id DESC LIMIT ${count}`;
      return { deliveries, pendingApprovals, outbox, audit } satisfies BotConnectionActivity;
    },
    sql.withTransaction,
    Effect.mapError(asTaskError),
  );

  const listLinkableServers = Effect.fn("BotConnectionService.listLinkableServers")(function* ({
    agentId,
    projectId,
  }: Input<"listLinkableServers">) {
    const [bot] = yield* sql<{
      projectId: ProjectId;
    }>`SELECT project_id AS projectId FROM bots WHERE agent_id = ${agentId}`;
    if (!bot) return yield* new TaskError({ code: "NOT_FOUND", message: "Bot was not found." });
    return yield* linkableServers(yield* settings.getSettings, projectId ?? bot.projectId, digest);
  }, Effect.mapError(asTaskError));

  const resolveToolPolicy: AgentToolPolicyResolver = Effect.fn(
    "BotConnectionService.resolveToolPolicy",
  )(
    function* (context) {
      const owner = yield* owners.resolve(context);
      if (owner.kind === "ordinary-chat") return null;
      if (!("archived" in owner) || owner.archived) return isolated;
      if ("projectId" in owner && owner.projectId !== context.projectId) return isolated;
      const { agentId } = owner;
      const policy = yield* policyFor(agentId);
      const connections = yield* repository.listConnections(agentId);
      const selected = policy.mode === "selected" && owner.kind !== "bot-inbound";
      const links = selected ? yield* repository.listMcpLinks(agentId) : [];
      const servers =
        links.length > 0
          ? yield* linkableServers(yield* settings.getSettings, context.projectId, digest)
          : [];
      const decision = resolveAgentToolPolicyDecision({
        owner,
        policyMode: policy.mode,
        policyRevision: policy.revision,
        connectionRevisionSum: connections.reduce((sum, row) => sum + row.revision, 0),
        links: links.map((link) => ({
          serverName: link.serverName,
          enabled: link.enabled && linkInScope(owner, link),
          digestMatches: servers.some((server) => server.enabled && matchesLink(server, link)),
        })),
      });
      if (!decision || !selected) return decision;
      return {
        ...decision,
        revision: stableStringify([
          decision.revision,
          links.map((link) => [link.id, link.revision]),
        ]),
      };
    },
    Effect.catchCause(() => Effect.succeed(isolated)),
  );

  const setPolicy = Effect.fn("BotConnectionService.setPolicy")(
    function* ({ agentId, mode, expectedRevision }: Input<"setPolicy">) {
      if (mode !== "inherit") {
        const bot = yield* bots.get(agentId);
        if (!(yield* supportedInstances).includes(bot.agent.config.modelSelection.instanceId)) {
          return yield* new TaskError({ code: "INVALID_INPUT", message: strictMcpIsolationError });
        }
      }
      const policy = yield* repository.setPolicy({
        agentId,
        mode,
        ...(expectedRevision !== undefined && { expectedRevision }),
        now: yield* nowIso,
      });
      yield* agentChanged(agentId, "policy");
      return policy;
    },
    Effect.uninterruptible,
    Effect.mapError((error) =>
      isConflict(error)
        ? new TaskError({
            code: "CONFLICT",
            message: "The bot's connection policy has changed. Refresh it before trying again.",
          })
        : asTaskError(error),
    ),
  );

  const linkServer = Effect.fn("BotConnectionService.linkServer")(
    function* (input: Input<"linkServer">) {
      const servers = yield* listLinkableServers({
        agentId: input.agentId,
        ...(input.sourceProjectId && { projectId: input.sourceProjectId }),
      });
      if (!servers.some((server) => matchesLink(server, input))) {
        return yield* new TaskError({
          code: "CONFIG_CHANGED",
          message: "Review the current MCP server settings before linking.",
        });
      }
      const link = yield* repository.upsertMcpLink({ ...input, now: yield* nowIso });
      yield* agentChanged(link.agentId, "link");
      return link;
    },
    Effect.uninterruptible,
    Effect.mapError(asTaskError),
  );

  const unlinkServer = Effect.fn("BotConnectionService.unlinkServer")(
    function* ({ id }: Input<"unlinkServer">) {
      const [link] = yield* sql<{
        agentId: TaskAgentId;
      }>`SELECT agent_id AS agentId FROM bot_mcp_links WHERE id = ${id}`;
      if (!link) return yield* new BotConnectionNotFoundError({ entity: "link" });
      yield* repository.removeMcpLink(link.agentId, id);
      yield* agentChanged(link.agentId, "link");
    },
    Effect.uninterruptible,
    Effect.mapError(asTaskError),
  );

  const pending = new Map<
    string,
    {
      readonly id: BotConnectionId;
      readonly expiresAt: string;
      readonly redirectUri: string;
    }
  >();
  const forgetPending = (id: BotConnectionId) => {
    for (const [state, attempt] of pending) {
      if (attempt.id === id) pending.delete(state);
    }
  };

  const clearAttempts = Effect.fn("BotConnectionService.clearAttempts")(function* (
    before: BotConnectionRecord,
    after?: BotConnectionRecord,
  ) {
    forgetPending(before.id);
    yield* oauth.cancelOAuth(before.id);
    for (const row of before.secrets) {
      if (
        row.sourceKind !== "oauth" ||
        after?.secrets.some((slot) => slot.storeKey === row.storeKey)
      )
        continue;
      // The repository also queues removed grants for recovery if the store is temporarily offline.
      yield* oauth
        .disconnectOAuth({
          agentId: before.agentId,
          connectionId: before.id,
          storeKey: row.storeKey,
        })
        .pipe(Effect.catch(() => Effect.logWarning("OAuth grant removal deferred to recovery.")));
    }
  });

  const commitSlots = Effect.fn("BotConnectionService.commitSlots")(function* (
    connection: BotConnectionRecord,
    slots: Parameters<typeof repository.commitSecretRevision>[0]["slots"],
    obsoleteStoreKeys: ReadonlyArray<string>,
    now: string,
  ) {
    yield* repository.commitSecretRevision({
      connectionId: connection.id,
      expectedSecretRevision: connection.secretRevision,
      nextSecretRevision: connection.secretRevision + 1,
      slots,
      obsoleteStoreKeys,
      now,
    });
    return yield* repository.updateConnectionStatus(connection.id, {
      status: connection.enabled ? "unchecked" : "disabled",
      lastCheckedAt: null,
      lastErrorCode: null,
    });
  });

  // Keys are deterministic per revision. Serialize staging through commit and rollback so a
  // losing edit can never remove the keys of the edit that won.
  const write = Effect.fn("BotConnectionService.write")(
    function* (
      id: BotConnectionId,
      requested: ReadonlyArray<BotConnectionCredentialWrite> | "clear",
      input?: Input<"save">,
    ) {
      const current = yield* repository.getConnection(id);
      if ((!input && !current) || (current && input && current.agentId !== input.agentId))
        return yield* new BotConnectionNotFoundError({ entity: "connection" });
      if (current && input && (current.driver !== input.driver || current.kind !== input.kind))
        return yield* new TaskError({
          code: "INVALID_CONFIG",
          message: "Create a new connection to change the connector.",
        });
      if (
        input?.expectedRevision !== undefined &&
        input.expectedRevision !== (current?.revision ?? 0)
      )
        return yield* new BotConnectionConflictError({ reason: "revision" });

      const writes =
        requested === "clear"
          ? (current?.secrets ?? []).map(({ slot }) => ({ _tag: "clear", slot }) as const)
          : requested;
      const staged =
        writes.length > 0
          ? yield* secrets.stageCredentials({
              connectionId: id,
              nextRevision: (current?.secretRevision ?? 0) + 1,
              existing: current?.secrets ?? [],
              writes,
            })
          : undefined;
      const now = yield* nowIso;
      const saved = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const row = input
              ? yield* repository.upsertConnection({
                  id,
                  agentId: input.agentId,
                  driver: input.driver,
                  kind: input.kind,
                  name: input.name,
                  config: input.config,
                  permissions: input.permissions,
                  ...(input.projectId !== undefined && { projectId: input.projectId }),
                  ...(input.enabled !== undefined && { enabled: input.enabled }),
                  expectedRevision: current?.revision ?? 0,
                  now,
                })
              : yield* requireConnection(id);
            if (!input && row.revision !== current?.revision)
              return yield* new BotConnectionConflictError({ reason: "revision" });
            return staged
              ? yield* commitSlots(row, staged.staged, staged.obsoleteStoreKeys, now)
              : row;
          }),
        )
        .pipe(
          Effect.onError(() =>
            staged ? secrets.rollbackStaged(staged.stagedStoreKeys) : Effect.void,
          ),
        );
      if (current) {
        yield* changed(saved, input ? "connection" : "credentials", current.revision);
        yield* clearAttempts(current, saved);
      } else {
        yield* publish("connection", saved.agentId, saved.id);
      }
      return summarizeConnection(saved);
    },
    Effect.uninterruptible,
    (effect, id) => locks.withLock(id, effect),
    Effect.mapError(asTaskError),
  );

  const save = Effect.fn("BotConnectionService.save")(function* (input: Input<"save">) {
    const driver = yield* drivers.require(input.driver);
    if (driver.kind !== input.kind || (input.credentials?.length ?? 0) > 32)
      return yield* new TaskError({
        code: "INVALID_CONFIG",
        message: "Check the connection kind and credentials.",
      });
    const config = yield* driver.validateConfig(input.config);
    const headers = config.defaultHeaders;
    if (
      headers &&
      typeof headers === "object" &&
      Object.keys(headers).some(
        (name) =>
          /authorization|cookie|secret|token|password|api[-_]?key/i.test(name) ||
          name.toLowerCase() === String(config.apiKeyHeader).toLowerCase(),
      )
    ) {
      return yield* new TaskError({
        code: "INVALID_CONFIG",
        message: "Put sensitive HTTP headers in credential slots.",
      });
    }
    const id = input.id ?? BotConnectionId.make(SecureRandom.uuidV4Unsafe());
    return yield* write(id, input.credentials ?? [], { ...input, config });
  }, Effect.mapError(asTaskError));

  const setCredentials = Effect.fn("BotConnectionService.setCredentials")(
    ({ id, credentials }: Input<"setCredentials">) => write(id, credentials),
  );
  const clearCredentials = Effect.fn("BotConnectionService.clearCredentials")(
    ({ id }: Input<"clearCredentials">) => write(id, "clear"),
  );

  const remove = Effect.fn("BotConnectionService.remove")(
    function* ({ id }: Input<"remove">) {
      const current = yield* requireConnection(id);
      yield* repository.removeConnection(id);
      yield* changed(current, "connection", current.revision);
      yield* clearAttempts(current);
    },
    Effect.uninterruptible,
    (effect, { id }) => locks.withLock(id, effect),
    Effect.mapError(asTaskError),
  );

  const setEnabled = Effect.fn("BotConnectionService.setEnabled")(
    function* ({ id, enabled }: Input<"setEnabled">) {
      const current = yield* requireConnection(id);
      const saved = yield* repository.setConnectionEnabled(
        id,
        enabled,
        current.revision,
        yield* nowIso,
      );
      yield* changed(saved, "connection", current.revision);
      yield* clearAttempts(current, saved);
      return summarizeConnection(saved);
    },
    Effect.uninterruptible,
    (effect, { id }) => locks.withLock(id, effect),
    Effect.mapError(asTaskError),
  );

  const test = Effect.fn("BotConnectionService.test")(function* ({ id }: Input<"test">) {
    const result = yield* health.testConnection(id);
    yield* publish("connection", result.connection.agentId, id);
    return result;
  }, Effect.mapError(asTaskError));

  const discoverTools = Effect.fn("BotConnectionService.discoverTools")(function* ({
    id,
  }: Input<"discoverTools">) {
    const { agentId } = yield* requireConnection(id);
    return yield* health
      .discoverTools(id)
      .pipe(Effect.ensuring(publish("connection", agentId, id)));
  }, Effect.mapError(asTaskError));

  const startOAuth = Effect.fn("BotConnectionService.startOAuth")(
    function* (
      { id, scopes, redirectUri, remoteClient }: Input<"startOAuth">,
      actorSessionId: AuthSessionId,
    ) {
      const connection = yield* requireConnection(id);
      const driver = yield* drivers.require(connection.driver);
      if (!driver.capabilities.supportsOAuth)
        return yield* new BotOAuthError({ code: "INVALID_CONFIG" });
      const callback = yield* readOAuthCallbackOrigin;
      if (!callback || (remoteClient && isLocalLoopbackHost(callback.hostname))) {
        return yield* new TaskError({
          code: "OAUTH_CALLBACK_NOT_REACHABLE",
          message:
            "OAuth needs a callback this device can reach. Enable Puku Connect or set T3CODE_BOT_OAUTH_CALLBACK_ORIGIN to the server's public HTTPS origin and restart Puku.",
        });
      }
      const expected = new URL(
        `/api/extensions/upcomputer.tasks/bot-oauth/${encodeURIComponent(driver.id)}/callback`,
        callback.origin,
      ).href;
      if (redirectUri !== undefined && redirectUri !== expected)
        return yield* new BotOAuthError({ code: "INVALID_CONFIG" });
      const client = yield* oauthClient(connection, secrets);
      const configuredScopes = connection.config.scopes;
      const attempt = yield* oauth.startOAuth({
        ...client,
        driver: driver.id,
        agentId: connection.agentId,
        connectionId: id,
        connectionRevision: connection.revision,
        actorSessionId,
        scopes:
          scopes ??
          (Array.isArray(configuredScopes)
            ? configuredScopes.filter((value): value is string => typeof value === "string")
            : []),
        redirectUri: expected,
      });
      const state =
        attempt.authorizationUrl && URL.parse(attempt.authorizationUrl)?.searchParams.get("state");
      if (!state || !attempt.expiresAt) return yield* new BotOAuthError({ code: "INVALID_CONFIG" });
      const now = yield* nowIso;
      for (const [key, entry] of pending) {
        if (entry.expiresAt <= now) pending.delete(key);
      }
      forgetPending(id);
      // The token exchange must use the original redirect even if the tunnel changes during sign-in.
      pending.set(state, { id, expiresAt: attempt.expiresAt, redirectUri: expected });
      yield* publish("oauth", connection.agentId, id);
      return attempt;
    },
    (effect, { id }) => locks.withLock(id, effect),
    Effect.mapError(asTaskError),
  );

  const handleCallback: BotOAuthCallbackHttpHandler["handleCallback"] = Effect.fn(
    "BotConnectionService.handleCallback",
  )(function* (input) {
    const attempt = pending.get(input.state);
    if (!attempt) return yield* new BotOAuthError({ code: "UNKNOWN_STATE" });
    const { id } = attempt;
    pending.delete(input.state);
    const current = yield* requireConnection(id);
    // Let cancellation, rotation and disabling proceed while the remote issuer responds.
    // OAuth rejects a cancelled exchange before saving its grant. Check the revision again
    // under the connection lock before attaching the resulting reference.
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const grant = yield* restore(
          oauth
            .handleCallback({
              ...input,
              currentConnectionRevision: current.revision,
              expectedRedirectUri: attempt.redirectUri,
            })
            .pipe(Effect.tapError(() => publish("oauth", current.agentId, id))),
        );
        if (
          grant.connectionId !== id ||
          grant.agentId !== current.agentId ||
          input.driver !== current.driver
        )
          return yield* new BotOAuthError({ code: "GRANT_MISMATCH" });
        const slot = oauthSlot(current.driver);
        const now = yield* nowIso;
        const slots = [
          ...current.secrets.filter((row) => row.slot !== slot),
          { slot, storeKey: grant.storeKey, sourceKind: "oauth" as const, updatedAt: now },
        ];
        yield* locks.withLock(
          id,
          sql
            .withTransaction(
              Effect.gen(function* () {
                const latest = yield* requireConnection(id);
                if (latest.agentId !== current.agentId || latest.revision !== current.revision)
                  return yield* new BotOAuthError({ code: "REVISION_MISMATCH" });
                const obsolete = current.secrets
                  .filter((row) => row.slot === slot && row.sourceKind === "oauth")
                  .map((row) => row.storeKey);
                return yield* commitSlots(current, slots, obsolete, now);
              }),
            )
            .pipe(
              Effect.tapError(() =>
                oauth
                  .disconnectOAuth(grant, true)
                  .pipe(
                    Effect.catch(() =>
                      repository.enqueueSecretGc([grant.storeKey], now).pipe(Effect.ignore),
                    ),
                  ),
              ),
              Effect.tap(() =>
                Effect.forEach(
                  current.secrets.filter((row) => row.slot === slot && row.sourceKind === "oauth"),
                  (row) =>
                    oauth
                      .disconnectOAuth(
                        {
                          agentId: current.agentId,
                          connectionId: id,
                          storeKey: row.storeKey,
                        },
                        true,
                      )
                      .pipe(Effect.ignore),
                ),
              ),
              Effect.flatMap((saved) => changed(saved, "oauth", current.revision)),
            ),
        );
      }),
    );
  }, Effect.mapError(asTaskError));

  const oauthStatus = Effect.fn("BotConnectionService.oauthStatus")(function* ({
    connectionId,
  }: Input<"oauthStatus">) {
    const connection = yield* requireConnection(connectionId);
    const state = yield* oauth.getStatus(connectionId);
    if (state.state !== "pending") forgetPending(connectionId);
    const grant = connection.secrets.some((row) => row.sourceKind === "oauth");
    if (state.state === "idle" && grant) return { ...state, state: "connected" as const };
    if (state.state === "connected" && !grant)
      return { ...state, state: "idle" as const, expiresAt: null };
    return state;
  }, Effect.mapError(asTaskError));

  const cancelOAuth = Effect.fn("BotConnectionService.cancelOAuth")(
    function* ({ connectionId }: Input<"cancelOAuth">) {
      const connection = yield* requireConnection(connectionId);
      forgetPending(connectionId);
      yield* oauth.cancelOAuth(connectionId);
      yield* publish("oauth", connection.agentId, connectionId);
      return yield* oauthStatus({ connectionId });
    },
    (effect, { connectionId }) => locks.withLock(connectionId, effect),
    Effect.mapError(asTaskError),
  );

  const disconnectOAuth = Effect.fn("BotConnectionService.disconnectOAuth")(
    function* ({ connectionId }: Input<"disconnectOAuth">) {
      const current = yield* requireConnection(connectionId);
      const keep = current.secrets.filter((row) => row.sourceKind !== "oauth");
      const saved = yield* sql.withTransaction(commitSlots(current, keep, [], yield* nowIso));
      yield* changed(saved, "oauth", current.revision);
      yield* clearAttempts(current, saved);
      return yield* oauthStatus({ connectionId });
    },
    Effect.uninterruptible,
    (effect, { connectionId }) => locks.withLock(connectionId, effect),
    Effect.mapError(asTaskError),
  );

  const saveBinding = Effect.fn("BotConnectionService.saveBinding")(
    function* (input: Input<"saveBinding">) {
      const current = yield* requireConnection(input.connectionId);
      const driver = yield* drivers.require(current.driver);
      if (!driver.capabilities.supportsInbound || !driver.verifyInbound || !driver.normalizeInbound)
        return yield* new TaskError({
          code: "INBOUND_UNSUPPORTED",
          message: "This connector doesn't accept incoming events.",
        });
      const binding = yield* repository.upsertBinding({ ...input, now: yield* nowIso });
      yield* changed(current, "binding", null);
      return binding;
    },
    Effect.uninterruptible,
    Effect.mapError(asTaskError),
  );

  const removeBinding = Effect.fn("BotConnectionService.removeBinding")(
    function* ({ id }: Input<"removeBinding">) {
      const [row] = yield* sql<{
        connectionId: BotConnectionId;
      }>`SELECT connection_id AS connectionId
      FROM bot_connection_bindings WHERE id = ${id}`;
      if (!row) return yield* new BotConnectionNotFoundError({ entity: "binding" });
      const connection = yield* requireConnection(row.connectionId);
      yield* repository.removeBinding(row.connectionId, id);
      yield* changed(connection, "binding", null);
    },
    Effect.uninterruptible,
    Effect.mapError(asTaskError),
  );

  const retryDelivery = Effect.fn("BotConnectionService.retryDelivery")(function* ({
    id,
  }: Input<"retryDelivery">) {
    const queued = yield* sql.withTransaction(
      Effect.gen(function* () {
        const row = yield* repository.getDelivery(id);
        if (!row) return yield* new BotConnectionNotFoundError({ entity: "delivery" });
        if ((row.state !== "failed" && row.state !== "dead-letter") || row.leaseUntil !== null)
          return yield* new BotConnectionConflictError({ reason: "status" });
        const connection = yield* requireConnection(row.connectionId);
        if (!connection.enabled)
          return yield* new TaskError({
            code: "CONNECTION_DISABLED",
            message: "Enable this connection before retrying.",
          });
        const retried = yield* repository.updateDeliveryState(id, {
          state: "queued",
          expectedLeaseUntil: null,
          attempts: 0,
          nextAttemptAt: null,
          errorCode: null,
        });
        return yield* decodeDelivery(retried);
      }),
    );
    yield* delivery.drain.pipe(
      Effect.catch(() => Effect.logWarning("Bot delivery retry deferred to the next sweep.")),
      Effect.forkIn(scope),
    );
    return queued;
  }, Effect.mapError(asTaskError));

  const decide = Effect.fn("BotConnectionService.decide")(function* (
    { id }: Input<"approveAction">,
    approve: boolean,
  ) {
    const row = yield* repository.getOutbox(id);
    if (!row) return yield* new BotConnectionNotFoundError({ entity: "outbox" });
    const connection = yield* requireConnection(row.connectionId);
    const action = approve ? broker.approveAction : broker.rejectAction;
    return yield* action({
      outboxId: id,
      agentId: connection.agentId,
      expectedConnectionId: connection.id,
    });
  }, Effect.mapError(asTaskError));

  return {
    availability,
    catalog,
    list,
    get,
    status,
    activity,
    listLinkableServers,
    setPolicy,
    save,
    remove,
    setEnabled,
    setCredentials,
    clearCredentials,
    test,
    discoverTools,
    startOAuth,
    oauthStatus,
    cancelOAuth,
    disconnectOAuth,
    linkServer,
    unlinkServer,
    saveBinding,
    removeBinding,
    retryDelivery,
    approveAction: (input: Input<"approveAction">) => decide(input, true),
    rejectAction: (input: Input<"rejectAction">) => decide(input, false),
    subscribe,
    resolveToolPolicy,
    handleCallback,
  };
});

export class BotConnectionService extends Context.Service<
  BotConnectionService,
  Effect.Success<typeof make>
>()("@t3tools/tasks-server/botConnections/BotConnectionService") {}

export const layer = Layer.effect(BotConnectionService, make);
