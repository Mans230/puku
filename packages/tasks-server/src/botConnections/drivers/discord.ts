// oxlint-disable-next-line effecttsgo/node-builtin-import -- Ed25519 verification uses Node's crypto module.
import * as NodeCrypto from "node:crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import {
  BotDriverError,
  type BotConnectorDriver,
  type DriverHttpClient,
  type DriverHttpMethod,
  type DriverHttpResponse,
  type DriverInboundRequest,
  type DriverInvokeContext,
  type DriverOperationDescriptor,
  type DriverTestInput,
  type DriverVerifyInboundInput,
} from "./types.ts";

const DISCORD_API_BASE = "https://discord.com/api/v10";
const DISCORD_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const DISCORD_PONG_BODY = '{"type":1}';

const toJsonString = (value: unknown): string => JSON.stringify(value);

const driverError = (
  code: string,
  message: string,
  options: {
    readonly retryable?: boolean;
    readonly statusCode?: number;
    readonly cause?: unknown;
  } = {},
): BotDriverError =>
  new BotDriverError({
    code,
    message,
    retryable: options.retryable ?? false,
    ...(options.statusCode === undefined ? {} : { statusCode: options.statusCode }),
    ...(options.cause === undefined ? {} : { cause: options.cause as never }),
  });

const asRecord = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

const asString = (value: unknown): string | null =>
  typeof value === "string" && value.length > 0 ? value : null;

const asStringValue = (value: unknown): string | null => (typeof value === "string" ? value : null);

const asNumber = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
};

const headerValue = (headers: Readonly<Record<string, string>>, name: string): string | null => {
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) return value;
  }
  return null;
};

const firstString = (...values: ReadonlyArray<unknown>): string | null => {
  for (const value of values) {
    const found = asString(value);
    if (found !== null) return found;
  }
  return null;
};

const mapDiscordHttpError = (response: DriverHttpResponse): BotDriverError => {
  const status = response.status;
  const baseCode =
    status === 401
      ? "unauthorized"
      : status === 403
        ? "forbidden"
        : status === 404
          ? "not_found"
          : status === 429
            ? "rate_limited"
            : "http_error";
  const retryable = status === 429 || status >= 500;
  const body = asRecord(parseJson(response.bodyText));
  const detail = asString(body?.message);
  const message = detail
    ? `Discord API returned HTTP ${status}: ${detail}`
    : `Discord API returned HTTP ${status}.`;
  return driverError(baseCode, message, { retryable, statusCode: status });
};

const discordRequest = Effect.fn("discord.request")(function* (
  http: DriverHttpClient,
  token: string,
  method: DriverHttpMethod,
  path: string,
  body?: unknown,
) {
  const headers: Record<string, string> = {
    Authorization: `Bot ${token}`,
  };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const response = yield* http.request({
    method,
    url: `${DISCORD_API_BASE}${path}`,
    headers,
    ...(body === undefined ? {} : { body: toJsonString(body) }),
  });
  if (response.status < 200 || response.status >= 300) {
    return yield* mapDiscordHttpError(response);
  }
  return parseJson(response.bodyText);
});

const operation = (
  name: string,
  title: string,
  description: string,
  readOnly: boolean,
  properties: Readonly<Record<string, unknown>>,
  required: ReadonlyArray<string> = [],
): DriverOperationDescriptor => ({
  name,
  title,
  description,
  readOnly,
  destructive: false,
  inputSchema: {
    type: "object",
    properties,
    ...(required.length > 0 ? { required: [...required] } : {}),
  },
});

const discordOperations: ReadonlyArray<DriverOperationDescriptor> = [
  operation(
    "discord.list_channels",
    "List channels",
    "List the channels in the configured Discord server.",
    true,
    {
      guildId: {
        type: "string",
        description: "Discord server id. Defaults to the configured server.",
      },
    },
  ),
  operation(
    "discord.read_messages",
    "Read messages",
    "Read recent messages from an allowed Discord channel.",
    true,
    {
      channelId: {
        type: "string",
        description: "Channel id. Defaults to the configured default channel.",
      },
      limit: {
        type: "integer",
        minimum: 1,
        maximum: 100,
        description: "Number of messages to return.",
      },
      before: { type: "string", description: "Return messages before this message id." },
      after: { type: "string", description: "Return messages after this message id." },
    },
  ),
  operation(
    "discord.send_message",
    "Send message",
    "Send a message to an allowed Discord channel.",
    false,
    {
      channelId: {
        type: "string",
        description: "Channel id. Defaults to the configured default channel.",
      },
      content: { type: "string", description: "Message text (up to 2000 characters)." },
      replyToMessageId: { type: "string", description: "Optional message id to reply to." },
    },
    ["content"],
  ),
  operation(
    "discord.reply_message",
    "Reply to message",
    "Reply to a message in an allowed Discord channel.",
    false,
    {
      channelId: {
        type: "string",
        description: "Channel id. Defaults to the configured default channel.",
      },
      messageId: { type: "string", description: "Message id to reply to." },
      content: { type: "string", description: "Reply text (up to 2000 characters)." },
    },
    ["messageId", "content"],
  ),
];

const discordAliasOperations: ReadonlyArray<DriverOperationDescriptor> = [
  operation("channels.list", "List channels", "Alias for discord.list_channels.", true, {}),
  operation("messages.read", "Read messages", "Alias for discord.read_messages.", true, {}),
  operation("messages.send", "Send message", "Alias for discord.send_message.", false, {}),
  operation("messages.reply", "Reply to message", "Alias for discord.reply_message.", false, {}),
];

const DISCORD_ALIASES: Readonly<Record<string, string>> = {
  "channels.list": "discord.list_channels",
  "messages.read": "discord.read_messages",
  "messages.send": "discord.send_message",
  "messages.reply": "discord.reply_message",
};

const configStringList = (
  config: Readonly<Record<string, unknown>>,
  key: string,
): Array<string> => {
  const value = config[key];
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === "string" && entry.length > 0);
};

const channelAllowedError = (
  config: Readonly<Record<string, unknown>>,
  allowedDestinations: ReadonlyArray<string>,
  channelId: string,
): BotDriverError | null => {
  const allowAll = allowedDestinations.includes("*");
  if (allowedDestinations.length > 0 && !allowAll && !allowedDestinations.includes(channelId)) {
    return driverError(
      "destination_not_allowed",
      `Channel ${channelId} is not in the connection's allowed destinations.`,
    );
  }
  const configured = configStringList(config, "allowedChannelIds");
  if (configured.length > 0 && !configured.includes(channelId)) {
    return driverError(
      "destination_not_allowed",
      `Channel ${channelId} is not in the connection's allowed channels.`,
    );
  }
  return null;
};

const resolveChannelId = (
  config: Readonly<Record<string, unknown>>,
  args: Readonly<Record<string, unknown>>,
): string | null =>
  firstString(args.channelId, args.channel_id, args.channel, config.defaultChannelId);

const snowflakeToIso = (value: string | null): string => {
  if (value !== null && /^\d+$/.test(value)) {
    try {
      const millis = Number((BigInt(value) >> 22n) + 1420070400000n);
      if (Number.isFinite(millis) && millis > 0) {
        return DateTime.formatIso(DateTime.makeUnsafe(millis));
      }
    } catch {
      // Fall through to the epoch fallback for non-snowflake ids.
    }
  }
  return DateTime.formatIso(DateTime.makeUnsafe(0));
};

const collectDiscordOptionsText = (options: unknown): string => {
  if (!Array.isArray(options)) return "";
  const parts: Array<string> = [];
  for (const raw of options) {
    const entry = asRecord(raw);
    if (entry === null) continue;
    const value = entry.value;
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      parts.push(String(value));
    } else if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === "string" || typeof item === "number") parts.push(String(item));
      }
    }
    const nested = collectDiscordOptionsText(entry.options);
    if (nested.length > 0) parts.push(nested);
  }
  return parts.join(" ").trim();
};

const extractDiscordText = (payload: Record<string, unknown>): string => {
  const data = asRecord(payload.data);
  if (data !== null) {
    const optionText = collectDiscordOptionsText(data.options);
    if (optionText.length > 0) return optionText;
    const name = asString(data.name);
    if (name !== null) return `/${name}`;
    const customId = asString(data.custom_id);
    if (customId !== null) return customId;
  }
  const message = asRecord(payload.message);
  return asStringValue(message?.content) ?? "";
};

const discordPublicKey = (raw: string): NodeCrypto.KeyObject | null => {
  try {
    const trimmed = raw.trim();
    if (trimmed.startsWith("-----BEGIN")) return NodeCrypto.createPublicKey(trimmed);
    if (!/^[0-9a-fA-F]{64}$/.test(trimmed)) return null;
    const keyBytes = Buffer.from(trimmed, "hex");
    return NodeCrypto.createPublicKey({
      key: Buffer.concat([DISCORD_SPKI_PREFIX, keyBytes]),
      format: "der",
      type: "spki",
    });
  } catch {
    return null;
  }
};

const verifyDiscordSignature = (
  request: DriverInboundRequest,
  publicKey: string,
): { readonly verified: boolean; readonly errorCode?: string } => {
  const signatureHex = headerValue(request.headers, "x-signature-ed25519");
  const timestamp = headerValue(request.headers, "x-signature-timestamp");
  if (signatureHex === null || signatureHex.length === 0) {
    return { verified: false, errorCode: "missing_signature" };
  }
  if (timestamp === null || timestamp.length === 0) {
    return { verified: false, errorCode: "missing_timestamp" };
  }
  if (!/^[0-9a-fA-F]{128}$/.test(signatureHex)) {
    return { verified: false, errorCode: "invalid_signature" };
  }
  const key = discordPublicKey(publicKey);
  if (key === null) return { verified: false, errorCode: "invalid_public_key" };
  try {
    const valid = NodeCrypto.verify(
      null,
      Buffer.from(`${timestamp}${request.rawBodyText}`, "utf8"),
      key,
      Buffer.from(signatureHex, "hex"),
    );
    return valid ? { verified: true } : { verified: false, errorCode: "invalid_signature" };
  } catch {
    return { verified: false, errorCode: "invalid_signature" };
  }
};

const validateDiscordConfig = Effect.fn("discord.validateConfig")(function* (
  config: Readonly<Record<string, unknown>>,
) {
  const normalized: Record<string, unknown> = {};

  for (const key of ["guildId", "guildName", "defaultChannelId", "botUserId"] as const) {
    const value = config[key];
    if (value === undefined || value === null) continue;
    if (typeof value !== "string" || value.trim().length === 0) {
      return yield* driverError("invalid_config", `${key} must be a non-empty string.`);
    }
    normalized[key] = value.trim();
  }

  const rawAllowed = config.allowedChannelIds;
  if (rawAllowed === undefined) {
    normalized.allowedChannelIds = [];
  } else {
    if (
      !Array.isArray(rawAllowed) ||
      rawAllowed.some((entry) => typeof entry !== "string" || entry.trim().length === 0)
    ) {
      return yield* driverError(
        "invalid_config",
        "allowedChannelIds must be an array of channel ids.",
      );
    }
    normalized.allowedChannelIds = rawAllowed.map((entry) => (entry as string).trim());
  }

  const rawAllowDm = config.allowDirectMessages;
  if (rawAllowDm === undefined) {
    normalized.allowDirectMessages = false;
  } else if (typeof rawAllowDm !== "boolean") {
    return yield* driverError("invalid_config", "allowDirectMessages must be a boolean.");
  } else {
    normalized.allowDirectMessages = rawAllowDm;
  }

  return normalized;
});

export const discordDriver: BotConnectorDriver = {
  id: "discord",
  kind: "app",
  capabilities: {
    supportsInbound: true,
    supportsOutbound: true,
    supportsToolDiscovery: false,
    supportsOAuth: false,
  },
  validateConfig: validateDiscordConfig,

  test: Effect.fn("discord.test")(function* (input: DriverTestInput) {
    const token = yield* input.credentials.require("bot-token");
    const response = yield* input.http.request({
      method: "GET",
      url: `${DISCORD_API_BASE}/users/@me`,
      headers: { Authorization: `Bot ${token}` },
    });
    if (response.status === 401 || response.status === 403) {
      return {
        ok: false,
        errorCode: "unauthorized",
        message: "Discord rejected the bot token.",
      };
    }
    if (response.status < 200 || response.status >= 300) {
      return {
        ok: false,
        errorCode: response.status === 429 ? "rate_limited" : "http_error",
        message: `Discord API returned HTTP ${response.status}.`,
      };
    }
    const body = asRecord(parseJson(response.bodyText));
    if (body === null) {
      return {
        ok: false,
        errorCode: "invalid_response",
        message: "Discord returned an invalid user response.",
      };
    }
    const id = asString(body.id);
    const username = asString(body.username);
    const globalName = asString(body.global_name);
    const label = globalName ?? username ?? id ?? undefined;
    return {
      ok: true,
      ...(label === undefined ? {} : { accountLabel: label }),
      ...(id === null ? {} : { externalAccountId: id }),
    };
  }),

  listOperations: () => Effect.succeed([...discordOperations, ...discordAliasOperations]),

  invoke: Effect.fn("discord.invoke")(function* (ctx: DriverInvokeContext) {
    const canonical = DISCORD_ALIASES[ctx.operation] ?? ctx.operation;
    const args = ctx.arguments;

    switch (canonical) {
      case "discord.list_channels": {
        const token = yield* ctx.credentials.require("bot-token");
        const configuredGuild = firstString(ctx.config.guildId);
        const requestedGuild = firstString(args.guildId, args.guild_id);
        if (
          configuredGuild !== null &&
          requestedGuild !== null &&
          requestedGuild !== configuredGuild
        ) {
          return yield* driverError(
            "destination_not_allowed",
            `Server ${requestedGuild} is not the configured Discord server.`,
          );
        }
        const guildId = requestedGuild ?? configuredGuild;
        if (guildId === null) {
          return yield* driverError(
            "invalid_arguments",
            "guildId is required when the connection has no guildId configured.",
          );
        }
        const data = yield* discordRequest(
          ctx.http,
          token,
          "GET",
          `/guilds/${encodeURIComponent(guildId)}/channels`,
        );
        return { ok: true, data };
      }

      case "discord.read_messages": {
        const token = yield* ctx.credentials.require("bot-token");
        const channelId = resolveChannelId(ctx.config, args);
        if (channelId === null) {
          return yield* driverError(
            "invalid_arguments",
            "channelId is required when the connection has no defaultChannelId configured.",
          );
        }
        const denied = channelAllowedError(ctx.config, ctx.allowedDestinations, channelId);
        if (denied !== null) return yield* denied;
        const rawLimit = asNumber(args.limit);
        const limit = rawLimit === null ? 50 : Math.max(1, Math.min(100, Math.floor(rawLimit)));
        const query = new URLSearchParams({ limit: String(limit) });
        const before = firstString(args.before);
        const after = firstString(args.after);
        if (before !== null) query.set("before", before);
        if (after !== null) query.set("after", after);
        const data = yield* discordRequest(
          ctx.http,
          token,
          "GET",
          `/channels/${encodeURIComponent(channelId)}/messages?${query.toString()}`,
        );
        return { ok: true, data };
      }

      case "discord.send_message":
      case "discord.reply_message": {
        const token = yield* ctx.credentials.require("bot-token");
        const channelId = resolveChannelId(ctx.config, args);
        if (channelId === null) {
          return yield* driverError(
            "invalid_arguments",
            "channelId is required when the connection has no defaultChannelId configured.",
          );
        }
        const denied = channelAllowedError(ctx.config, ctx.allowedDestinations, channelId);
        if (denied !== null) return yield* denied;
        const content = firstString(args.content, args.text);
        if (content === null) {
          return yield* driverError("invalid_arguments", "content is required.");
        }
        if (content.length > 2000) {
          return yield* driverError(
            "invalid_arguments",
            "content must be at most 2000 characters.",
          );
        }
        const replyTo =
          canonical === "discord.reply_message"
            ? firstString(args.messageId, args.message_id, args.replyToMessageId)
            : firstString(args.replyToMessageId, args.messageId, args.message_id);
        if (canonical === "discord.reply_message" && replyTo === null) {
          return yield* driverError("invalid_arguments", "messageId is required.");
        }
        const payload: Record<string, unknown> = { content };
        if (replyTo !== null) payload.message_reference = { message_id: replyTo };
        const data = yield* discordRequest(
          ctx.http,
          token,
          "POST",
          `/channels/${encodeURIComponent(channelId)}/messages`,
          payload,
        );
        const response = asRecord(data);
        const messageId = asString(response?.id);
        return {
          ok: true,
          data,
          ...(messageId === null ? {} : { externalResultId: messageId }),
          summary: `Sent a Discord message to channel ${channelId}.`,
        };
      }

      default:
        return yield* driverError(
          "unsupported_operation",
          `Discord driver does not support operation ${ctx.operation}.`,
        );
    }
  }),

  verifyInbound: Effect.fn("discord.verifyInbound")(function* (input: DriverVerifyInboundInput) {
    const request = input.request;
    const publicKey = yield* input.credentials.get("public-key");
    if (publicKey === null || publicKey.trim().length === 0) {
      return {
        verified: false,
        errorCode: "missing_public_key",
      };
    }
    const result = verifyDiscordSignature(request, publicKey);
    if (!result.verified) {
      return {
        verified: false,
        ...(result.errorCode === undefined ? {} : { errorCode: result.errorCode }),
      };
    }
    const payload = asRecord(parseJson(request.rawBodyText));
    if (payload !== null && payload.type === 1) {
      return {
        verified: true,
        challengeResponse: {
          status: 200,
          contentType: "application/json",
          body: DISCORD_PONG_BODY,
        },
      };
    }
    return { verified: true };
  }),

  normalizeInbound: (input) =>
    Effect.sync(() => {
      const request = input.request;
      const payload = asRecord(parseJson(request.rawBodyText));
      if (payload === null) return null;

      const id = asString(payload.id) ?? asString(payload.token) ?? "discord-interaction";
      const type = asNumber(payload.type);
      const guildId = asString(payload.guild_id);
      const channelId = asString(payload.channel_id);
      const data = asRecord(payload.data);
      const member = asRecord(payload.member);
      const memberUser = asRecord(member?.user);
      const user = asRecord(payload.user);
      const senderUser = memberUser ?? user;
      const senderId = asString(senderUser?.id) ?? asString(payload.user_id);
      const senderName =
        asString(member?.nick) ??
        asString(senderUser?.global_name) ??
        asString(senderUser?.username) ??
        senderId;
      const botUserId = asString(input.config.botUserId);
      const isSelfEvent = senderId !== null && botUserId !== null && senderId === botUserId;
      const commandName = asString(data?.name);
      const eventType =
        type === 1
          ? "ping"
          : type === 2
            ? "command"
            : type === 3
              ? "message_component"
              : type === 5
                ? "modal_submit"
                : "interaction";
      const text = extractDiscordText(payload);
      const timestamp = snowflakeToIso(asString(payload.id));

      return {
        externalEventId: id,
        externalAccountId: guildId,
        externalChannelId: channelId,
        externalThreadId: channelId,
        senderId,
        senderName,
        isSelfEvent,
        eventType,
        text,
        timestamp,
        metadata: {
          interactionType: type,
          interactionId: id,
          commandName,
          guildId,
          channelId,
          interactionToken: asString(payload.token),
        },
      };
    }),
};
