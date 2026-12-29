import {
  BotConnectionAuditId,
  BotConnectionDeliveryId,
  type Bot,
  type BotConnectionBinding,
  type BotConnectionSummary,
  type TaskAgentId,
} from "@t3tools/tasks-contracts/v1";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import type { BotConnectionRepository } from "./BotConnectionRepository.ts";
import {
  type BotConnectionSecrets,
  redactSecretValues,
  redactUnknownRecord,
} from "./BotConnectionSecrets.ts";
import type { BotDriverRegistry } from "./drivers/registry.ts";
import {
  BotDriverError,
  type DriverCredentialHandle,
  type DriverInboundChallengeResponse,
  type DriverInboundRequest,
  type DriverNormalizedInboundEvent,
} from "./drivers/types.ts";

export const MAX_INBOUND_BODY_BYTES = 256 * 1024;
const MAX_INBOUND_TEXT_BYTES = 16 * 1024;

export interface InboundWebhookInput extends Omit<DriverInboundRequest, "rawBodyText"> {
  readonly hookId: string;
}

export type InboundConnection = Pick<
  BotConnectionSummary,
  "id" | "agentId" | "driver" | "config" | "enabled" | "status" | "permissions" | "projectId"
>;
export type InboundBot = Pick<Bot, "projectId" | "threadId"> & {
  readonly agent: Pick<Bot["agent"], "id" | "enabled" | "archivedAt" | "config">;
};

// Persist an allowlist. Some drivers put short-lived reply tokens in their metadata.
export const InboundPayload = Schema.Struct({
  connectionRevision: Schema.Int,
  bindingRevision: Schema.Int,
  externalAccountId: Schema.NullOr(Schema.String),
  externalChannelId: Schema.NullOr(Schema.String),
  externalThreadId: Schema.NullOr(Schema.String),
  senderId: Schema.NullOr(Schema.String),
  senderName: Schema.NullOr(Schema.String),
  eventType: Schema.String,
  text: Schema.String,
  timestamp: Schema.String,
});
export type InboundPayload = typeof InboundPayload.Type;

interface IngressDependencies {
  readonly repository: Pick<
    BotConnectionRepository["Service"],
    "getBindingByHookId" | "appendAudit" | "insertDeliveryIfNew"
  >;
  readonly drivers: Pick<BotDriverRegistry["Service"], "get">;
  readonly getBot: (id: TaskAgentId) => Effect.Effect<InboundBot | null, Error>;
  readonly secrets: Pick<BotConnectionSecrets["Service"], "resolveAll">;
  readonly dispatch: Effect.Effect<unknown, Error>;
}

export class BotConnectionIngress extends Context.Service<
  BotConnectionIngress,
  {
    readonly handleInboundWebhook: (
      input: InboundWebhookInput,
    ) => Effect.Effect<DriverInboundChallengeResponse>;
  }
>()("@t3tools/tasks-server/botConnections/BotConnectionIngress") {}

const response = (status: number, outcome: string): DriverInboundChallengeResponse => ({
  status,
  contentType: "application/json",
  body: JSON.stringify(status < 400 ? { status: outcome } : { error: outcome }),
});

function credentialHandle(slots: Readonly<Record<string, string>>): DriverCredentialHandle {
  const get = (slot: string) => (Object.hasOwn(slots, slot) ? (slots[slot] ?? null) : null);
  return {
    get: (slot) => Effect.succeed(get(slot)),
    require: (slot) => {
      const value = get(slot);
      return value === null
        ? Effect.fail(
            new BotDriverError({
              code: "CREDENTIAL_MISSING",
              message: "Missing connection credential.",
              retryable: false,
            }),
          )
        : Effect.succeed(value);
    },
    listConfiguredSlots: () => Object.keys(slots),
    secretValues: () => Effect.succeed(Object.values(slots)),
  };
}

export function canReceiveInbound(
  connection: InboundConnection,
  binding: BotConnectionBinding,
  bot: InboundBot | null,
): bot is InboundBot {
  return (
    binding.enabled &&
    binding.connectionId === connection.id &&
    connection.enabled &&
    connection.status !== "disabled" &&
    connection.permissions.scopes.includes("inbound") &&
    bot !== null &&
    bot.agent.id === connection.agentId &&
    bot.agent.enabled &&
    bot.agent.archivedAt === null &&
    (connection.projectId === null || connection.projectId === bot.projectId)
  );
}

const exactMatch = (pattern: string, value: string) => pattern === value;

function matchesGitHubRepository(pattern: string, value: string) {
  const repo = value.toLowerCase();
  const normalized = pattern.toLowerCase();
  if (!normalized.endsWith("/*")) return normalized === repo;
  return repo.startsWith(normalized.slice(0, -1)) && /^[\w.-]+\/[\w.-]+$/.test(repo);
}

const allows = (list: unknown, value: string | null, matches = exactMatch) =>
  list === undefined ||
  (Array.isArray(list) &&
    list.every((item) => typeof item === "string" && item.length > 0) &&
    (list.length === 0 || (value !== null && list.some((item) => matches(item, value)))));

function matchesEvent(
  { config, driver }: InboundConnection,
  binding: BotConnectionBinding,
  event: DriverNormalizedInboundEvent,
) {
  const { externalAccountId: account, externalChannelId: channel, eventType, senderId } = event;
  // GitHub uses the repository full name for both account and channel.
  const matches = driver === "github" ? matchesGitHubRepository : exactMatch;
  if (
    (binding.externalAccountId !== null &&
      (account === null || !matches(binding.externalAccountId, account))) ||
    (binding.externalChannelId !== null &&
      (channel === null || !matches(binding.externalChannelId, channel))) ||
    (driver === "github" &&
      config.owner !== undefined &&
      (typeof config.owner !== "string" ||
        channel === null ||
        !matches(`${config.owner}/*`, channel))) ||
    (config.workspaceId !== undefined && config.workspaceId !== account) ||
    (config.guildId !== undefined && config.guildId !== account) ||
    !allows(config.allowedChannelIds, channel, matches) ||
    !allows(config.allowedChatIds, channel) ||
    !allows(config.allowedRepositories, channel, matches) ||
    !allows(config.projectKeys, channel) ||
    !allows(config.teamIds, channel)
  )
    return false;
  if (
    config.allowDirectMessages !== true &&
    ((driver === "slack" &&
      (channel?.startsWith("D") ||
        event.metadata.channelType === "im" ||
        eventType === "message.im")) ||
      (driver === "discord" && account === null))
  )
    return false;
  if (driver === "telegram" && config.allowGroups !== true && channel?.startsWith("-"))
    return false;
  return Object.entries(binding.eventFilter).every(([key, list]) => {
    switch (key) {
      case "events":
      case "eventTypes":
      case "allowedEventTypes":
        return allows(list, eventType);
      case "channels":
      case "channelIds":
      case "allowedChannels":
      case "allowedChannelIds":
        return allows(list, channel, matches);
      case "senders":
      case "senderIds":
      case "allowedSenders":
      case "allowedSenderIds":
        return allows(list, senderId);
      case "allowedOperations":
        // The owner resolver enforces this list when the resulting turn calls a tool.
        return Array.isArray(list) && list.every((item) => typeof item === "string");
      default:
        return false;
    }
  });
}

const isPayload = Schema.is(InboundPayload);

function sanitizeEvent(
  event: DriverNormalizedInboundEvent,
  connectionRevision: number,
  bindingRevision: number,
  credentials: ReadonlyArray<string>,
): InboundPayload | null {
  const { externalEventId, externalAccountId, externalChannelId, externalThreadId } = event;
  const { interactionToken } = event.metadata;
  const secrets =
    typeof interactionToken === "string" ? [...credentials, interactionToken] : credentials;
  // Redacting a routing key could merge two different conversations or deduplication keys.
  if (
    !externalEventId ||
    externalEventId.trim() !== externalEventId ||
    redactSecretValues(externalEventId, secrets) !== externalEventId ||
    [externalEventId, externalAccountId, externalChannelId, externalThreadId].some(
      (id) => id !== null && (id.length > 256 || secrets.includes(id)),
    )
  )
    return null;
  const payload = redactUnknownRecord(
    {
      connectionRevision,
      bindingRevision,
      externalAccountId,
      externalChannelId,
      externalThreadId,
      eventType: event.eventType,
      senderId: event.senderId,
      senderName: event.senderName,
      timestamp: event.timestamp,
      text: event.text,
    },
    secrets,
  );
  if (
    !isPayload(payload) ||
    payload.externalAccountId !== externalAccountId ||
    payload.externalChannelId !== externalChannelId ||
    payload.externalThreadId !== externalThreadId
  )
    return null;
  const { read } = new TextEncoder().encodeInto(
    payload.text,
    new Uint8Array(MAX_INBOUND_TEXT_BYTES),
  );
  return {
    ...payload,
    text: payload.text.slice(0, read),
    senderName: payload.senderName?.slice(0, 256) ?? null,
    senderId: payload.senderId?.slice(0, 256) ?? null,
    eventType: payload.eventType.slice(0, 128),
    timestamp: payload.timestamp.slice(0, 128),
  };
}

export const makeBotConnectionIngress = Effect.fn("BotConnectionIngress.make")(function* (
  deps: IngressDependencies,
) {
  const scope = yield* Effect.scope;
  const { repository } = deps;
  const handleInboundWebhook = Effect.fn("BotConnectionIngress.handleInboundWebhook")(
    function* ({ hookId, headers, rawBody, query }: InboundWebhookInput) {
      const length = Number(headers["content-length"] ?? 0);
      if (
        !Number.isSafeInteger(length) ||
        length < 0 ||
        length > MAX_INBOUND_BODY_BYTES ||
        rawBody.byteLength > MAX_INBOUND_BODY_BYTES
      ) {
        return response(413, "body_too_large");
      }
      const found = yield* repository.getBindingByHookId(hookId);
      if (!found || found.binding.publicHookId !== hookId) return response(404, "not_found");
      const { connection, binding } = found;
      const bot = yield* deps.getBot(connection.agentId);
      if (!canReceiveInbound(connection, binding, bot)) return response(403, "forbidden");
      const driver = deps.drivers.get(connection.driver);
      if (!driver?.verifyInbound || !driver.normalizeInbound) return response(403, "forbidden");

      // Drivers that verify a string must see an exact UTF-8 round trip of the signed bytes.
      const decoded = Result.try(() =>
        new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(rawBody),
      );
      if (Result.isFailure(decoded)) return response(400, "invalid_body");
      const credentials = credentialHandle(yield* deps.secrets.resolveAll(connection.secrets));
      const request: DriverInboundRequest = {
        headers,
        query,
        rawBody,
        rawBodyText: decoded.success,
      };
      const { config } = connection;
      const verified = yield* driver
        .verifyInbound({ credentials, request, config })
        .pipe(Effect.result);
      if (Result.isFailure(verified) || !verified.success.verified) {
        yield* repository
          .appendAudit({
            id: BotConnectionAuditId.make(SecureRandom.uuidV4Unsafe()),
            agentId: connection.agentId,
            connectionId: connection.id,
            threadId: null,
            runId: null,
            action: "inbound.verify",
            outcome: "denied",
            errorCode: "INVALID_SIGNATURE",
            createdAt: DateTime.formatIso(yield* DateTime.now),
          })
          .pipe(Effect.catch(() => Effect.logWarning("Could not audit a denied bot webhook.")));
        return response(401, "unauthorized");
      }
      if (verified.success.challengeResponse) return verified.success.challengeResponse;
      const event = yield* driver.normalizeInbound({ config, request });
      if (!event || event.isSelfEvent || !matchesEvent(connection, binding, event)) {
        return response(200, "ignored");
      }
      const payload = sanitizeEvent(
        event,
        connection.revision,
        binding.revision,
        yield* credentials.secretValues(),
      );
      if (!payload) return response(200, "ignored");
      // The deduplication row and queue entry must become durable in the same commit.
      const { inserted } = yield* repository.insertDeliveryIfNew({
        id: BotConnectionDeliveryId.make(SecureRandom.uuidV4Unsafe()),
        bindingId: binding.id,
        connectionId: connection.id,
        externalEventId: event.externalEventId,
        receivedAt: DateTime.formatIso(yield* DateTime.now),
        state: "queued",
        payload,
      });
      if (!inserted) return response(200, "duplicate");
      yield* deps.dispatch.pipe(
        Effect.catch(() => Effect.logWarning("Bot webhook dispatch deferred to the next sweep.")),
        Effect.forkIn(scope),
      );
      return response(202, "queued");
    },
    // Leave room for the HTTP response within the provider's three-second deadline.
    // A provider can safely retry if durable acceptance has not been confirmed in time.
    Effect.timeout("2500 millis"),
    Effect.orElseSucceed(() => response(503, "unavailable")),
  );
  return BotConnectionIngress.of({ handleInboundWebhook });
});
