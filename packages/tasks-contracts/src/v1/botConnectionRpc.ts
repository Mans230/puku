import { PositiveInt, ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";

import { TaskAgentId } from "./agents.ts";
import {
  BotConnectionAuditEntry,
  BotConnectionAvailability,
  BotConnectionBinding,
  BotConnectionBindingId,
  BotConnectionCredentialWrite,
  BotConnectionDeliveryId,
  BotConnectionDeliverySummary,
  BotConnectionId,
  BotConnectionKind,
  BotConnectionMode,
  BotConnectionOperationSchema,
  BotConnectionOutboxId,
  BotConnectionOutboxSummary,
  BotConnectionOAuthStatus,
  BotConnectionPermissions,
  BotConnectionPolicy,
  BotConnectionReplyPolicy,
  BotConnectionSummary,
  BotConnectionChangeEvent,
  BotLinkableServerSummary,
  BotMcpLink,
  BotMcpLinkId,
  BotMcpLinkSourceScope,
} from "./botConnections.ts";
import { BotConnectorCatalogEntry } from "./botConnectionDrivers.ts";
import { TaskError } from "./tasks.ts";

const shortText = (max: number) => TrimmedNonEmptyString.check(Schema.isMaxLength(max));

export const BOT_CONNECTIONS_RPC_NAMESPACE = "upcomputer.bot-connections.v1" as const;

export const BOT_CONNECTIONS_RPC_METHODS = {
  availability: `${BOT_CONNECTIONS_RPC_NAMESPACE}.availability`,
  catalog: `${BOT_CONNECTIONS_RPC_NAMESPACE}.catalog`,
  list: `${BOT_CONNECTIONS_RPC_NAMESPACE}.list`,
  get: `${BOT_CONNECTIONS_RPC_NAMESPACE}.get`,
  status: `${BOT_CONNECTIONS_RPC_NAMESPACE}.status`,
  activity: `${BOT_CONNECTIONS_RPC_NAMESPACE}.activity`,
  listLinkableServers: `${BOT_CONNECTIONS_RPC_NAMESPACE}.listLinkableServers`,
  setPolicy: `${BOT_CONNECTIONS_RPC_NAMESPACE}.setPolicy`,
  save: `${BOT_CONNECTIONS_RPC_NAMESPACE}.save`,
  remove: `${BOT_CONNECTIONS_RPC_NAMESPACE}.remove`,
  setEnabled: `${BOT_CONNECTIONS_RPC_NAMESPACE}.setEnabled`,
  setCredentials: `${BOT_CONNECTIONS_RPC_NAMESPACE}.setCredentials`,
  clearCredentials: `${BOT_CONNECTIONS_RPC_NAMESPACE}.clearCredentials`,
  test: `${BOT_CONNECTIONS_RPC_NAMESPACE}.test`,
  discoverTools: `${BOT_CONNECTIONS_RPC_NAMESPACE}.discoverTools`,
  startOAuth: `${BOT_CONNECTIONS_RPC_NAMESPACE}.startOAuth`,
  oauthStatus: `${BOT_CONNECTIONS_RPC_NAMESPACE}.oauthStatus`,
  cancelOAuth: `${BOT_CONNECTIONS_RPC_NAMESPACE}.cancelOAuth`,
  disconnectOAuth: `${BOT_CONNECTIONS_RPC_NAMESPACE}.disconnectOAuth`,
  linkServer: `${BOT_CONNECTIONS_RPC_NAMESPACE}.linkServer`,
  unlinkServer: `${BOT_CONNECTIONS_RPC_NAMESPACE}.unlinkServer`,
  saveBinding: `${BOT_CONNECTIONS_RPC_NAMESPACE}.saveBinding`,
  removeBinding: `${BOT_CONNECTIONS_RPC_NAMESPACE}.removeBinding`,
  retryDelivery: `${BOT_CONNECTIONS_RPC_NAMESPACE}.retryDelivery`,
  approveAction: `${BOT_CONNECTIONS_RPC_NAMESPACE}.approveAction`,
  rejectAction: `${BOT_CONNECTIONS_RPC_NAMESPACE}.rejectAction`,
  subscribe: `${BOT_CONNECTIONS_RPC_NAMESPACE}.subscribe`,
} as const;

const agentInput = Schema.Struct({ agentId: TaskAgentId });
const connectionIdInput = Schema.Struct({ id: BotConnectionId });

export const BotConnectionWriteInput = Schema.Struct({
  id: Schema.optional(BotConnectionId),
  agentId: TaskAgentId,
  projectId: Schema.optional(Schema.NullOr(ProjectId)),
  kind: BotConnectionKind,
  driver: shortText(64),
  name: shortText(120),
  enabled: Schema.optional(Schema.Boolean),
  permissions: BotConnectionPermissions,
  config: Schema.Record(Schema.String, Schema.Unknown),
  credentials: Schema.optional(Schema.Array(BotConnectionCredentialWrite)),
  expectedRevision: Schema.optional(Schema.Int),
});
export type BotConnectionWriteInput = typeof BotConnectionWriteInput.Type;

export const BotConnectionSetCredentialsInput = Schema.Struct({
  id: BotConnectionId,
  credentials: Schema.Array(BotConnectionCredentialWrite).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(32),
  ),
});
export type BotConnectionSetCredentialsInput = typeof BotConnectionSetCredentialsInput.Type;

export const BotConnectionStartOAuthInput = Schema.Struct({
  id: BotConnectionId,
  scopes: Schema.optional(Schema.Array(shortText(128))),
  redirectUri: Schema.optional(shortText(2048)),
  remoteClient: Schema.optional(Schema.Boolean),
});
export type BotConnectionStartOAuthInput = typeof BotConnectionStartOAuthInput.Type;

export const BotConnectionOAuthInput = Schema.Struct({ connectionId: BotConnectionId });
export type BotConnectionOAuthInput = typeof BotConnectionOAuthInput.Type;

export const BotMcpLinkWriteInput = Schema.Struct({
  agentId: TaskAgentId,
  sourceScope: BotMcpLinkSourceScope,
  sourceProjectId: Schema.optional(Schema.NullOr(ProjectId)),
  serverName: shortText(128),
  approvedConfigDigest: shortText(128),
  permissions: BotConnectionPermissions,
  enabled: Schema.optional(Schema.Boolean),
  expectedRevision: Schema.optional(Schema.Int),
});
export type BotMcpLinkWriteInput = typeof BotMcpLinkWriteInput.Type;

export const BotConnectionBindingWriteInput = Schema.Struct({
  id: Schema.optional(BotConnectionBindingId),
  connectionId: BotConnectionId,
  publicHookId: Schema.optional(shortText(128)),
  externalAccountId: Schema.optional(Schema.NullOr(shortText(256))),
  externalChannelId: Schema.optional(Schema.NullOr(shortText(256))),
  eventFilter: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  replyPolicy: Schema.optional(BotConnectionReplyPolicy),
  enabled: Schema.optional(Schema.Boolean),
  expectedRevision: Schema.optional(Schema.Int),
});
export type BotConnectionBindingWriteInput = typeof BotConnectionBindingWriteInput.Type;

export const BotConnectionAgentStatus = Schema.Struct({
  agentId: TaskAgentId,
  policy: BotConnectionPolicy,
  connections: Schema.Array(BotConnectionSummary),
  links: Schema.Array(BotMcpLink),
  bindings: Schema.Array(BotConnectionBinding),
});
export type BotConnectionAgentStatus = typeof BotConnectionAgentStatus.Type;

export const BotConnectionActivity = Schema.Struct({
  deliveries: Schema.Array(BotConnectionDeliverySummary),
  outbox: Schema.Array(BotConnectionOutboxSummary),
  pendingApprovals: Schema.optional(Schema.Array(BotConnectionOutboxSummary)),
  audit: Schema.Array(BotConnectionAuditEntry),
});
export type BotConnectionActivity = typeof BotConnectionActivity.Type;

export const BotConnectionActivityInput = Schema.Struct({
  agentId: Schema.optional(TaskAgentId),
  connectionId: Schema.optional(BotConnectionId),
  limit: Schema.optional(PositiveInt.check(Schema.isLessThanOrEqualTo(200))),
});
export type BotConnectionActivityInput = typeof BotConnectionActivityInput.Type;

export const BotConnectionTestResult = Schema.Struct({
  connection: BotConnectionSummary,
  ok: Schema.Boolean,
  errorCode: Schema.NullOr(shortText(128)),
});
export type BotConnectionTestResult = typeof BotConnectionTestResult.Type;

export const BotConnectionsAvailabilityRpc = Rpc.make(BOT_CONNECTIONS_RPC_METHODS.availability, {
  payload: Schema.Struct({}),
  success: BotConnectionAvailability,
  error: TaskError,
});

export const BotConnectionsCatalogRpc = Rpc.make(BOT_CONNECTIONS_RPC_METHODS.catalog, {
  payload: Schema.Struct({}),
  success: Schema.Array(BotConnectorCatalogEntry),
  error: TaskError,
});

export const BotConnectionsListRpc = Rpc.make(BOT_CONNECTIONS_RPC_METHODS.list, {
  payload: Schema.Struct({ agentId: Schema.optional(TaskAgentId) }),
  success: Schema.Array(BotConnectionSummary),
  error: TaskError,
});

export const BotConnectionsGetRpc = Rpc.make(BOT_CONNECTIONS_RPC_METHODS.get, {
  payload: connectionIdInput,
  success: Schema.NullOr(BotConnectionSummary),
  error: TaskError,
});

export const BotConnectionsStatusRpc = Rpc.make(BOT_CONNECTIONS_RPC_METHODS.status, {
  payload: agentInput,
  success: BotConnectionAgentStatus,
  error: TaskError,
});

export const BotConnectionsActivityRpc = Rpc.make(BOT_CONNECTIONS_RPC_METHODS.activity, {
  payload: BotConnectionActivityInput,
  success: BotConnectionActivity,
  error: TaskError,
});

export const BotConnectionsListLinkableServersRpc = Rpc.make(
  BOT_CONNECTIONS_RPC_METHODS.listLinkableServers,
  {
    payload: Schema.Struct({
      agentId: TaskAgentId,
      projectId: Schema.optional(ProjectId),
    }),
    success: Schema.Array(BotLinkableServerSummary),
    error: TaskError,
  },
);

export const BotConnectionsSetPolicyRpc = Rpc.make(BOT_CONNECTIONS_RPC_METHODS.setPolicy, {
  payload: Schema.Struct({
    agentId: TaskAgentId,
    mode: BotConnectionMode,
    expectedRevision: Schema.optional(Schema.Int),
  }),
  success: BotConnectionPolicy,
  error: TaskError,
});

export const BotConnectionsSaveRpc = Rpc.make(BOT_CONNECTIONS_RPC_METHODS.save, {
  payload: BotConnectionWriteInput,
  success: BotConnectionSummary,
  error: TaskError,
});

export const BotConnectionsRemoveRpc = Rpc.make(BOT_CONNECTIONS_RPC_METHODS.remove, {
  payload: connectionIdInput,
  error: TaskError,
});

export const BotConnectionsSetEnabledRpc = Rpc.make(BOT_CONNECTIONS_RPC_METHODS.setEnabled, {
  payload: Schema.Struct({ id: BotConnectionId, enabled: Schema.Boolean }),
  success: BotConnectionSummary,
  error: TaskError,
});

export const BotConnectionsSetCredentialsRpc = Rpc.make(
  BOT_CONNECTIONS_RPC_METHODS.setCredentials,
  {
    payload: BotConnectionSetCredentialsInput,
    success: BotConnectionSummary,
    error: TaskError,
  },
);

export const BotConnectionsClearCredentialsRpc = Rpc.make(
  BOT_CONNECTIONS_RPC_METHODS.clearCredentials,
  {
    payload: connectionIdInput,
    success: BotConnectionSummary,
    error: TaskError,
  },
);

export const BotConnectionsTestRpc = Rpc.make(BOT_CONNECTIONS_RPC_METHODS.test, {
  payload: connectionIdInput,
  success: BotConnectionTestResult,
  error: TaskError,
});

export const BotConnectionsDiscoverToolsRpc = Rpc.make(BOT_CONNECTIONS_RPC_METHODS.discoverTools, {
  payload: connectionIdInput,
  success: Schema.Array(BotConnectionOperationSchema),
  error: TaskError,
});

export const BotConnectionsStartOAuthRpc = Rpc.make(BOT_CONNECTIONS_RPC_METHODS.startOAuth, {
  payload: BotConnectionStartOAuthInput,
  success: BotConnectionOAuthStatus,
  error: TaskError,
});

export const BotConnectionsOAuthStatusRpc = Rpc.make(BOT_CONNECTIONS_RPC_METHODS.oauthStatus, {
  payload: BotConnectionOAuthInput,
  success: BotConnectionOAuthStatus,
  error: TaskError,
});

export const BotConnectionsCancelOAuthRpc = Rpc.make(BOT_CONNECTIONS_RPC_METHODS.cancelOAuth, {
  payload: BotConnectionOAuthInput,
  success: BotConnectionOAuthStatus,
  error: TaskError,
});

export const BotConnectionsDisconnectOAuthRpc = Rpc.make(
  BOT_CONNECTIONS_RPC_METHODS.disconnectOAuth,
  {
    payload: BotConnectionOAuthInput,
    success: BotConnectionOAuthStatus,
    error: TaskError,
  },
);

export const BotConnectionsLinkServerRpc = Rpc.make(BOT_CONNECTIONS_RPC_METHODS.linkServer, {
  payload: BotMcpLinkWriteInput,
  success: BotMcpLink,
  error: TaskError,
});

export const BotConnectionsUnlinkServerRpc = Rpc.make(BOT_CONNECTIONS_RPC_METHODS.unlinkServer, {
  payload: Schema.Struct({ id: BotMcpLinkId }),
  error: TaskError,
});

export const BotConnectionsSaveBindingRpc = Rpc.make(BOT_CONNECTIONS_RPC_METHODS.saveBinding, {
  payload: BotConnectionBindingWriteInput,
  success: BotConnectionBinding,
  error: TaskError,
});

export const BotConnectionsRemoveBindingRpc = Rpc.make(BOT_CONNECTIONS_RPC_METHODS.removeBinding, {
  payload: Schema.Struct({ id: BotConnectionBindingId }),
  error: TaskError,
});

export const BotConnectionsRetryDeliveryRpc = Rpc.make(BOT_CONNECTIONS_RPC_METHODS.retryDelivery, {
  payload: Schema.Struct({ id: BotConnectionDeliveryId }),
  success: BotConnectionDeliverySummary,
  error: TaskError,
});

export const BotConnectionsApproveActionRpc = Rpc.make(BOT_CONNECTIONS_RPC_METHODS.approveAction, {
  payload: Schema.Struct({ id: BotConnectionOutboxId }),
  success: BotConnectionOutboxSummary,
  error: TaskError,
});

export const BotConnectionsRejectActionRpc = Rpc.make(BOT_CONNECTIONS_RPC_METHODS.rejectAction, {
  payload: Schema.Struct({ id: BotConnectionOutboxId }),
  success: BotConnectionOutboxSummary,
  error: TaskError,
});

export const BotConnectionsSubscribeRpc = Rpc.make(BOT_CONNECTIONS_RPC_METHODS.subscribe, {
  payload: Schema.Struct({ agentId: Schema.optional(TaskAgentId) }),
  success: BotConnectionChangeEvent,
  error: TaskError,
  stream: true,
});

export const BotConnectionsRpcGroup = RpcGroup.make(
  BotConnectionsAvailabilityRpc,
  BotConnectionsCatalogRpc,
  BotConnectionsListRpc,
  BotConnectionsGetRpc,
  BotConnectionsStatusRpc,
  BotConnectionsActivityRpc,
  BotConnectionsListLinkableServersRpc,
  BotConnectionsSetPolicyRpc,
  BotConnectionsSaveRpc,
  BotConnectionsRemoveRpc,
  BotConnectionsSetEnabledRpc,
  BotConnectionsSetCredentialsRpc,
  BotConnectionsClearCredentialsRpc,
  BotConnectionsTestRpc,
  BotConnectionsDiscoverToolsRpc,
  BotConnectionsStartOAuthRpc,
  BotConnectionsOAuthStatusRpc,
  BotConnectionsCancelOAuthRpc,
  BotConnectionsDisconnectOAuthRpc,
  BotConnectionsLinkServerRpc,
  BotConnectionsUnlinkServerRpc,
  BotConnectionsSaveBindingRpc,
  BotConnectionsRemoveBindingRpc,
  BotConnectionsRetryDeliveryRpc,
  BotConnectionsApproveActionRpc,
  BotConnectionsRejectActionRpc,
  BotConnectionsSubscribeRpc,
);
