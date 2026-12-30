import { IsoDateTime, ProjectId, ThreadId, TrimmedNonEmptyString } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { TaskAgentId } from "./agents.ts";

const shortText = (max: number) => TrimmedNonEmptyString.check(Schema.isMaxLength(max));

export const BotConnectionId = shortText(128).pipe(Schema.brand("BotConnectionId"));
export type BotConnectionId = typeof BotConnectionId.Type;

export const BotMcpLinkId = shortText(128).pipe(Schema.brand("BotMcpLinkId"));
export type BotMcpLinkId = typeof BotMcpLinkId.Type;

export const BotConnectionBindingId = shortText(128).pipe(Schema.brand("BotConnectionBindingId"));
export type BotConnectionBindingId = typeof BotConnectionBindingId.Type;

export const BotConnectionDeliveryId = shortText(128).pipe(Schema.brand("BotConnectionDeliveryId"));
export type BotConnectionDeliveryId = typeof BotConnectionDeliveryId.Type;

export const BotConnectionOutboxId = shortText(128).pipe(Schema.brand("BotConnectionOutboxId"));
export type BotConnectionOutboxId = typeof BotConnectionOutboxId.Type;

export const BotConnectionAuditId = shortText(128).pipe(Schema.brand("BotConnectionAuditId"));
export type BotConnectionAuditId = typeof BotConnectionAuditId.Type;

export const BotConnectionMode = Schema.Literals(["dedicated", "selected", "inherit"]);
export type BotConnectionMode = typeof BotConnectionMode.Type;

export const BotConnectionKind = Schema.Literals(["app", "mcp", "http"]);
export type BotConnectionKind = typeof BotConnectionKind.Type;

export const BotConnectionStatus = Schema.Literals([
  "unchecked",
  "connected",
  "disabled",
  "needs-auth",
  "error",
]);
export type BotConnectionStatus = typeof BotConnectionStatus.Type;

export const BotConnectionScope = Schema.Literals(["chat", "task", "routine", "group", "inbound"]);
export type BotConnectionScope = typeof BotConnectionScope.Type;

export const BotConnectionWritePolicy = Schema.Literals(["deny", "ask", "allow"]);
export type BotConnectionWritePolicy = typeof BotConnectionWritePolicy.Type;

export const BotConnectionCredentialSource = Schema.Literals(["stored", "reference", "oauth"]);
export type BotConnectionCredentialSource = typeof BotConnectionCredentialSource.Type;

export const BotConnectionReplyPolicy = Schema.Literals(["inbox", "auto-reply"]);
export type BotConnectionReplyPolicy = typeof BotConnectionReplyPolicy.Type;

export const BotConnectionDeliveryState = Schema.Literals([
  "received",
  "queued",
  "running",
  "completed",
  "failed",
  "ignored",
  "dead-letter",
]);
export type BotConnectionDeliveryState = typeof BotConnectionDeliveryState.Type;

export const BotConnectionOutboxStatus = Schema.Literals([
  "pending",
  "awaiting-approval",
  "approved",
  "rejected",
  "sending",
  "sent",
  "failed",
  "ambiguous",
]);
export type BotConnectionOutboxStatus = typeof BotConnectionOutboxStatus.Type;

export const BotConnectionAuditOutcome = Schema.Literals([
  "allowed",
  "denied",
  "error",
  "queued",
  "approved",
  "rejected",
]);
export type BotConnectionAuditOutcome = typeof BotConnectionAuditOutcome.Type;

export const BotMcpLinkSourceScope = Schema.Literals(["environment", "project"]);
export type BotMcpLinkSourceScope = typeof BotMcpLinkSourceScope.Type;

export const BotConnectionPolicy = Schema.Struct({
  agentId: TaskAgentId,
  mode: BotConnectionMode,
  revision: Schema.Int,
  updatedAt: IsoDateTime,
});
export type BotConnectionPolicy = typeof BotConnectionPolicy.Type;

export const BotConnectionPermissions = Schema.Struct({
  scopes: Schema.Array(BotConnectionScope),
  operations: Schema.Array(shortText(128)),
  allowedGroupIds: Schema.Array(shortText(128)),
  allowedDestinations: Schema.Array(shortText(256)),
  writes: BotConnectionWritePolicy,
});
export type BotConnectionPermissions = typeof BotConnectionPermissions.Type;

/** Safe to send to clients: never carries a raw secret value or a secret reference. */
export const BotConnectionCredentialSummary = Schema.Struct({
  slot: shortText(64),
  configured: Schema.Boolean,
  source: Schema.NullOr(BotConnectionCredentialSource),
  updatedAt: Schema.NullOr(IsoDateTime),
});
export type BotConnectionCredentialSummary = typeof BotConnectionCredentialSummary.Type;

export const BotConnectionCredentialWrite = Schema.Union([
  Schema.TaggedStruct("keep", { slot: shortText(64) }),
  Schema.TaggedStruct("replace", {
    slot: shortText(64),
    value: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(16384)),
  }),
  Schema.TaggedStruct("reference", {
    slot: shortText(64),
    reference: shortText(512),
  }),
  Schema.TaggedStruct("clear", { slot: shortText(64) }),
]);
export type BotConnectionCredentialWrite = typeof BotConnectionCredentialWrite.Type;

export const BotConnectionSummary = Schema.Struct({
  id: BotConnectionId,
  agentId: TaskAgentId,
  projectId: Schema.NullOr(ProjectId),
  kind: BotConnectionKind,
  driver: shortText(64),
  name: shortText(120),
  enabled: Schema.Boolean,
  permissions: BotConnectionPermissions,
  config: Schema.Record(Schema.String, Schema.Unknown),
  secretRevision: Schema.Int,
  revision: Schema.Int,
  status: BotConnectionStatus,
  lastCheckedAt: Schema.NullOr(IsoDateTime),
  lastErrorCode: Schema.NullOr(shortText(128)),
  credentials: Schema.Array(BotConnectionCredentialSummary),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type BotConnectionSummary = typeof BotConnectionSummary.Type;

export const BotMcpLink = Schema.Struct({
  id: BotMcpLinkId,
  agentId: TaskAgentId,
  sourceScope: BotMcpLinkSourceScope,
  sourceProjectId: Schema.NullOr(ProjectId),
  serverName: shortText(128),
  approvedConfigDigest: shortText(128),
  permissions: BotConnectionPermissions,
  enabled: Schema.Boolean,
  revision: Schema.Int,
});
export type BotMcpLink = typeof BotMcpLink.Type;

export const BotConnectionBinding = Schema.Struct({
  id: BotConnectionBindingId,
  connectionId: BotConnectionId,
  publicHookId: shortText(128),
  externalAccountId: Schema.NullOr(shortText(256)),
  externalChannelId: Schema.NullOr(shortText(256)),
  eventFilter: Schema.Record(Schema.String, Schema.Unknown),
  replyPolicy: BotConnectionReplyPolicy,
  enabled: Schema.Boolean,
  revision: Schema.Int,
});
export type BotConnectionBinding = typeof BotConnectionBinding.Type;

export const BotConnectionOperationSchema = Schema.Struct({
  name: shortText(160),
  title: shortText(160),
  description: Schema.String.check(Schema.isMaxLength(2000)),
  readOnly: Schema.Boolean,
  destructive: Schema.Boolean,
  inputSchema: Schema.Record(Schema.String, Schema.Unknown),
});
export type BotConnectionOperationSchema = typeof BotConnectionOperationSchema.Type;

export const BotConnectionDeliverySummary = Schema.Struct({
  id: BotConnectionDeliveryId,
  bindingId: BotConnectionBindingId,
  connectionId: BotConnectionId,
  externalEventId: shortText(256),
  receivedAt: IsoDateTime,
  state: BotConnectionDeliveryState,
  messageId: Schema.NullOr(shortText(128)),
  runId: Schema.NullOr(shortText(128)),
  attempts: Schema.Int,
  nextAttemptAt: Schema.NullOr(IsoDateTime),
  errorCode: Schema.NullOr(shortText(128)),
});
export type BotConnectionDeliverySummary = typeof BotConnectionDeliverySummary.Type;

export const BotConnectionOutboxSummary = Schema.Struct({
  id: BotConnectionOutboxId,
  connectionId: BotConnectionId,
  deliveryId: Schema.NullOr(BotConnectionDeliveryId),
  originRunId: Schema.NullOr(shortText(128)),
  operation: shortText(160),
  idempotencyKey: shortText(256),
  status: BotConnectionOutboxStatus,
  attempts: Schema.Int,
  nextAttemptAt: Schema.NullOr(IsoDateTime),
  externalResultId: Schema.NullOr(shortText(256)),
});
export type BotConnectionOutboxSummary = typeof BotConnectionOutboxSummary.Type;

export const BotConnectionAuditEntry = Schema.Struct({
  id: BotConnectionAuditId,
  agentId: TaskAgentId,
  connectionId: Schema.NullOr(BotConnectionId),
  threadId: Schema.NullOr(ThreadId),
  runId: Schema.NullOr(shortText(128)),
  action: shortText(128),
  outcome: BotConnectionAuditOutcome,
  errorCode: Schema.NullOr(shortText(128)),
  createdAt: IsoDateTime,
});
export type BotConnectionAuditEntry = typeof BotConnectionAuditEntry.Type;

export const BotConnectionAvailability = Schema.Struct({
  available: Schema.Boolean,
  canManage: Schema.Boolean,
  strictIsolationSupportedProviders: Schema.Array(shortText(64)),
  webhookBaseUrl: Schema.NullOr(shortText(512)),
  oauthCallbackBaseUrl: Schema.optional(Schema.NullOr(shortText(512))),
});
export type BotConnectionAvailability = typeof BotConnectionAvailability.Type;

export const BotLinkableServerSummary = Schema.Struct({
  sourceScope: BotMcpLinkSourceScope,
  sourceProjectId: Schema.NullOr(ProjectId),
  serverName: shortText(128),
  transport: Schema.Literals(["stdio", "http", "sse"]),
  configDigest: shortText(128),
  enabled: Schema.Boolean,
});
export type BotLinkableServerSummary = typeof BotLinkableServerSummary.Type;

export const BotConnectionOAuthStatus = Schema.Struct({
  connectionId: BotConnectionId,
  state: Schema.Literals(["idle", "pending", "connected", "error"]),
  authorizationUrl: Schema.NullOr(shortText(2048)),
  expiresAt: Schema.NullOr(IsoDateTime),
  errorCode: Schema.NullOr(shortText(128)),
});
export type BotConnectionOAuthStatus = typeof BotConnectionOAuthStatus.Type;

export const BotConnectionChangeEvent = Schema.Struct({
  agentId: Schema.NullOr(TaskAgentId),
  connectionId: Schema.NullOr(BotConnectionId),
  kind: Schema.Literals([
    "policy",
    "connection",
    "credentials",
    "link",
    "binding",
    "delivery",
    "outbox",
    "oauth",
  ]),
  timestamp: IsoDateTime,
});
export type BotConnectionChangeEvent = typeof BotConnectionChangeEvent.Type;
