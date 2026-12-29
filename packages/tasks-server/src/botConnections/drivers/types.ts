import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const BOT_CONNECTOR_DRIVER_IDS = [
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
] as const;

export type BotConnectorDriverId = (typeof BOT_CONNECTOR_DRIVER_IDS)[number];

export type BotConnectionKind = "app" | "mcp" | "http";

export type BotConnectorAuthMode = "token" | "oauth" | "basic" | "api-key" | "none";

export type DriverHttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export class BotDriverError extends Schema.TaggedError<BotDriverError>()("BotDriverError", {
  code: Schema.String,
  message: Schema.String,
  retryable: Schema.Boolean,
  statusCode: Schema.optional(Schema.Number),
  cause: Schema.optional(Schema.Defect()),
}) {}

export interface DriverCredentialHandle {
  readonly get: (slot: string) => Effect.Effect<string | null>;
  readonly require: (slot: string) => Effect.Effect<string, BotDriverError>;
  readonly listConfiguredSlots: () => ReadonlyArray<string>;
  readonly secretValues: () => Effect.Effect<ReadonlyArray<string>>;
}

export interface DriverHttpRequest {
  readonly method: DriverHttpMethod;
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly timeoutMs?: number;
  readonly allowPrivateNetwork?: boolean;
  readonly allowHttpOnPrivate?: boolean;
}

export interface DriverHttpResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly bodyText: string;
}

export interface DriverHttpClient {
  readonly request: (input: DriverHttpRequest) => Effect.Effect<DriverHttpResponse, BotDriverError>;
}

export interface DriverOperationDescriptor {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly readOnly: boolean;
  readonly destructive: boolean;
  readonly inputSchema: Readonly<Record<string, unknown>>;
}

export interface DriverTestResult {
  readonly ok: boolean;
  readonly accountLabel?: string;
  readonly externalAccountId?: string;
  readonly errorCode?: string;
  readonly message?: string;
}

export interface DriverInvokeContext {
  readonly connectionId: string;
  readonly agentId: string;
  readonly revision?: number;
  readonly secretRevision?: number;
  readonly config: Readonly<Record<string, unknown>>;
  readonly credentials: DriverCredentialHandle;
  readonly http: DriverHttpClient;
  readonly operation: string;
  readonly arguments: Readonly<Record<string, unknown>>;
  readonly idempotencyKey?: string;
  readonly allowedDestinations: ReadonlyArray<string>;
}

export interface DriverInvokeResult {
  readonly ok: boolean;
  readonly data: unknown;
  readonly externalResultId?: string;
  readonly summary?: string;
}

export interface DriverInboundRequest {
  readonly headers: Readonly<Record<string, string>>;
  readonly rawBody: Uint8Array;
  readonly rawBodyText: string;
  readonly query: Readonly<Record<string, string>>;
}

export interface DriverInboundChallengeResponse {
  readonly status: number;
  readonly contentType: string;
  readonly body: string;
}

export interface DriverInboundVerification {
  readonly verified: boolean;
  readonly challengeResponse?: DriverInboundChallengeResponse;
  readonly errorCode?: string;
}

export interface DriverNormalizedInboundEvent {
  readonly externalEventId: string;
  readonly externalAccountId: string | null;
  readonly externalChannelId: string | null;
  readonly externalThreadId: string | null;
  readonly senderId: string | null;
  readonly senderName: string | null;
  readonly isSelfEvent: boolean;
  readonly eventType: string;
  readonly text: string;
  readonly timestamp: string;
  readonly metadata: Readonly<Record<string, unknown>>;
}

export interface BotConnectorDriverCapabilities {
  readonly supportsInbound: boolean;
  readonly supportsOutbound: boolean;
  readonly supportsToolDiscovery: boolean;
  readonly supportsOAuth: boolean;
  readonly requiresCommandApproval?: boolean;
}

export interface DriverTestInput {
  readonly connectionId: string;
  readonly config: Readonly<Record<string, unknown>>;
  readonly credentials: DriverCredentialHandle;
  readonly http: DriverHttpClient;
}

export interface DriverListOperationsInput {
  readonly connectionId: string;
  readonly config: Readonly<Record<string, unknown>>;
  readonly credentials: DriverCredentialHandle;
  readonly http: DriverHttpClient;
  readonly forceRefresh?: boolean;
}

export interface DriverVerifyInboundInput {
  readonly config: Readonly<Record<string, unknown>>;
  readonly credentials: DriverCredentialHandle;
  readonly request: DriverInboundRequest;
}

export interface DriverNormalizeInboundInput {
  readonly config: Readonly<Record<string, unknown>>;
  readonly request: DriverInboundRequest;
}

export interface BotConnectorDriver {
  readonly id: BotConnectorDriverId;
  readonly kind: BotConnectionKind;
  readonly capabilities: BotConnectorDriverCapabilities;
  readonly validateConfig: (
    config: Readonly<Record<string, unknown>>,
  ) => Effect.Effect<Readonly<Record<string, unknown>>, BotDriverError>;
  readonly test: (input: DriverTestInput) => Effect.Effect<DriverTestResult, BotDriverError>;
  readonly listOperations: (
    input: DriverListOperationsInput,
  ) => Effect.Effect<ReadonlyArray<DriverOperationDescriptor>, BotDriverError>;
  readonly invoke: (ctx: DriverInvokeContext) => Effect.Effect<DriverInvokeResult, BotDriverError>;
  readonly verifyInbound?: (
    input: DriverVerifyInboundInput,
  ) => Effect.Effect<DriverInboundVerification, BotDriverError>;
  readonly normalizeInbound?: (
    input: DriverNormalizeInboundInput,
  ) => Effect.Effect<DriverNormalizedInboundEvent | null, BotDriverError>;
}

export interface BotConnectorCredentialSlot {
  readonly slot: string;
  readonly label: string;
  readonly required: boolean;
  readonly secret: boolean;
  readonly description: string;
}

export interface BotConnectorCatalogEntry {
  readonly id: BotConnectorDriverId;
  readonly name: string;
  readonly description: string;
  readonly kind: BotConnectionKind;
  readonly authModes: ReadonlyArray<BotConnectorAuthMode>;
  readonly supportsInbound: boolean;
  readonly supportsOutbound: boolean;
  readonly supportsToolDiscovery: boolean;
  readonly credentialSlots: ReadonlyArray<BotConnectorCredentialSlot>;
  readonly defaultOperations: ReadonlyArray<string>;
  readonly docsSlug: string;
}
