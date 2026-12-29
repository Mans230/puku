// oxlint-disable-next-line effecttsgo/node-builtin-import -- Secret header comparison uses Node's crypto module.
import * as NodeCrypto from "node:crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import {
  BotDriverError,
  type BotConnectorDriver,
  type DriverHttpClient,
  type DriverHttpMethod,
  type DriverHttpResponse,
  type DriverOperationDescriptor,
} from "./types.ts";

const TELEGRAM_API_BASE = "https://api.telegram.org";

const stringifyJson = (value: unknown): string => JSON.stringify(value);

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

const asIdString = (value: unknown): string | null => {
  if (typeof value === "string" && value.length > 0) return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return null;
};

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

const redactToken = (text: string, token: string): string => {
  if (token.length === 0) return text;
  return text.split(token).join("[REDACTED]");
};

const sanitizeTelegramError = (error: BotDriverError, token: string): BotDriverError =>
  driverError(error.code, redactToken(error.message, token), {
    retryable: error.retryable,
    ...(error.statusCode === undefined ? {} : { statusCode: error.statusCode }),
  });

const statusErrorCode = (status: number): string =>
  status === 400
    ? "bad_request"
    : status === 401
      ? "unauthorized"
      : status === 403
        ? "forbidden"
        : status === 404
          ? "not_found"
          : status === 429
            ? "rate_limited"
            : "http_error";

const mapTelegramResponseError = (
  response: DriverHttpResponse,
  body: Record<string, unknown> | null,
  token: string,
): BotDriverError => {
  const bodyCode = asNumber(body?.error_code);
  const status = bodyCode ?? response.status;
  const description = asString(body?.description);
  const detail =
    description === null
      ? `Telegram API returned HTTP ${status}.`
      : `Telegram API error: ${description}`;
  return driverError(statusErrorCode(status), redactToken(detail, token), {
    retryable: status === 429 || status >= 500,
    statusCode: status,
  });
};

const telegramRequest = Effect.fn("telegram.request")(function* (
  http: DriverHttpClient,
  token: string,
  method: string,
  options: {
    readonly query?: Readonly<Record<string, string | number | undefined>>;
    readonly body?: unknown;
  } = {},
) {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(options.query ?? {})) {
    if (value !== undefined) query.set(key, String(value));
  }
  const queryText = query.toString();
  const url = `${TELEGRAM_API_BASE}/bot${token}/${method}${queryText.length > 0 ? `?${queryText}` : ""}`;
  const headers: Record<string, string> =
    options.body === undefined ? {} : { "Content-Type": "application/json" };
  const response = yield* http
    .request({
      method: (options.body === undefined ? "GET" : "POST") as DriverHttpMethod,
      url,
      headers,
      ...(options.body === undefined ? {} : { body: stringifyJson(options.body) }),
    })
    .pipe(Effect.mapError((error) => sanitizeTelegramError(error, token)));

  const parsed = parseJson(response.bodyText);
  const body = asRecord(parsed);
  const succeeded = response.status >= 200 && response.status < 300 && body?.ok === true;
  if (!succeeded) {
    return yield* mapTelegramResponseError(response, body, token);
  }
  return body?.result ?? parsed;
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

const telegramOperations: ReadonlyArray<DriverOperationDescriptor> = [
  operation("telegram.get_me", "Get bot account", "Return the bot's Telegram account.", true, {}),
  operation("telegram.get_updates", "Get updates", "Read pending updates for the bot.", true, {
    offset: { type: "integer", description: "Update id to start from." },
    limit: { type: "integer", minimum: 1, maximum: 100, description: "Maximum updates." },
    timeout: { type: "integer", description: "Long-poll timeout in seconds." },
  }),
  operation(
    "telegram.send_message",
    "Send message",
    "Send a text message to an allowed Telegram chat.",
    false,
    {
      chatId: { type: "string", description: "Chat id. Defaults to the configured default chat." },
      text: { type: "string", description: "Message text (up to 4096 characters)." },
      parseMode: { type: "string", enum: ["Markdown", "MarkdownV2", "HTML"] },
      disableWebPagePreview: { type: "boolean" },
    },
    ["text"],
  ),
  operation(
    "telegram.reply_message",
    "Reply to message",
    "Reply to a message in an allowed Telegram chat.",
    false,
    {
      chatId: { type: "string", description: "Chat id. Defaults to the configured default chat." },
      messageId: { type: "integer", description: "Message id to reply to." },
      text: { type: "string", description: "Reply text (up to 4096 characters)." },
      parseMode: { type: "string", enum: ["Markdown", "MarkdownV2", "HTML"] },
    },
    ["messageId", "text"],
  ),
];

const telegramAliasOperations: ReadonlyArray<DriverOperationDescriptor> = [
  operation("messages.read", "Read messages", "Alias for telegram.get_updates.", true, {}),
  operation("messages.send", "Send message", "Alias for telegram.send_message.", false, {}),
];

const TELEGRAM_ALIASES: Readonly<Record<string, string>> = {
  "messages.read": "telegram.get_updates",
  "messages.send": "telegram.send_message",
};

const configStringList = (
  config: Readonly<Record<string, unknown>>,
  key: string,
): Array<string> => {
  const value = config[key];
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === "string" && entry.length > 0);
};

const chatAllowedError = (
  config: Readonly<Record<string, unknown>>,
  allowedDestinations: ReadonlyArray<string>,
  chatId: string,
): BotDriverError | null => {
  const allowAll = allowedDestinations.includes("*");
  if (allowedDestinations.length > 0 && !allowAll && !allowedDestinations.includes(chatId)) {
    return driverError(
      "destination_not_allowed",
      `Chat ${chatId} is not in the connection's allowed destinations.`,
    );
  }
  const configured = configStringList(config, "allowedChatIds");
  if (configured.length > 0 && !configured.includes(chatId)) {
    return driverError(
      "destination_not_allowed",
      `Chat ${chatId} is not in the connection's allowed chats.`,
    );
  }
  if (chatId.startsWith("-") && config.allowGroups !== true) {
    const explicitlyAllowed = allowedDestinations.includes(chatId) || configured.includes(chatId);
    if (!explicitlyAllowed) {
      return driverError(
        "destination_not_allowed",
        "Group chats are disabled for this Telegram connection.",
      );
    }
  }
  return null;
};

const resolveChatId = (
  config: Readonly<Record<string, unknown>>,
  args: Readonly<Record<string, unknown>>,
): string | null =>
  asIdString(args.chatId) ??
  asIdString(args.chat_id) ??
  asIdString(args.chat) ??
  asIdString(config.defaultChatId);

const timingSafeStringEqual = (left: string, right: string): boolean => {
  const leftDigest = NodeCrypto.createHash("sha256").update(left, "utf8").digest();
  const rightDigest = NodeCrypto.createHash("sha256").update(right, "utf8").digest();
  return NodeCrypto.timingSafeEqual(leftDigest, rightDigest);
};

const telegramText = (message: Record<string, unknown> | null): string => {
  if (message === null) return "";
  const text = message.text;
  if (typeof text === "string") return text;
  const caption = message.caption;
  if (typeof caption === "string") return caption;
  return "";
};

const extractTelegramEvent = (payload: Record<string, unknown>): Record<string, unknown> | null => {
  const direct = asRecord(payload.message) ?? asRecord(payload.edited_message);
  if (direct !== null) return direct;
  const callback = asRecord(payload.callback_query);
  if (callback !== null) {
    const message = asRecord(callback.message);
    return message === null ? null : { ...message, _callbackData: callback.data };
  }
  return (
    asRecord(payload.channel_post) ??
    asRecord(payload.edited_channel_post) ??
    asRecord(payload.business_message) ??
    asRecord(payload.edited_business_message)
  );
};

const validateTelegramConfig = Effect.fn("telegram.validateConfig")(function* (
  config: Readonly<Record<string, unknown>>,
) {
  const normalized: Record<string, unknown> = {};

  for (const key of ["botUsername", "defaultChatId"] as const) {
    const value = config[key];
    if (value === undefined || value === null) continue;
    if (typeof value !== "string" || value.trim().length === 0) {
      return yield* driverError("invalid_config", `${key} must be a non-empty string.`);
    }
    normalized[key] = value.trim();
  }

  const rawAllowed = config.allowedChatIds;
  if (rawAllowed === undefined) {
    normalized.allowedChatIds = [];
  } else {
    if (
      !Array.isArray(rawAllowed) ||
      rawAllowed.some((entry) => typeof entry !== "string" || entry.trim().length === 0)
    ) {
      return yield* driverError("invalid_config", "allowedChatIds must be an array of chat ids.");
    }
    normalized.allowedChatIds = rawAllowed.map((entry) => (entry as string).trim());
  }

  const rawAllowGroups = config.allowGroups;
  if (rawAllowGroups === undefined) {
    normalized.allowGroups = false;
  } else if (typeof rawAllowGroups !== "boolean") {
    return yield* driverError("invalid_config", "allowGroups must be a boolean.");
  } else {
    normalized.allowGroups = rawAllowGroups;
  }

  return normalized;
});

export const telegramDriver: BotConnectorDriver = {
  id: "telegram",
  kind: "app",
  capabilities: {
    supportsInbound: true,
    supportsOutbound: true,
    supportsToolDiscovery: false,
    supportsOAuth: false,
  },
  validateConfig: validateTelegramConfig,

  test: Effect.fn("telegram.test")(function* (input) {
    const token = yield* input.credentials.require("bot-token");
    const response = yield* input.http
      .request({
        method: "GET",
        url: `${TELEGRAM_API_BASE}/bot${token}/getMe`,
      })
      .pipe(Effect.mapError((error) => sanitizeTelegramError(error, token)));
    const body = asRecord(parseJson(response.bodyText));
    if (response.status < 200 || response.status >= 300 || body?.ok !== true) {
      const bodyCode = asNumber(body?.error_code) ?? response.status;
      if (bodyCode === 401 || bodyCode === 403) {
        return {
          ok: false,
          errorCode: "unauthorized",
          message: "Telegram rejected the bot token.",
        };
      }
      return {
        ok: false,
        errorCode: bodyCode === 429 ? "rate_limited" : "http_error",
        message: `Telegram API returned HTTP ${bodyCode}.`,
      };
    }
    const account = asRecord(body.result);
    if (account === null) {
      return {
        ok: false,
        errorCode: "invalid_response",
        message: "Telegram returned an invalid bot account response.",
      };
    }
    const id = asIdString(account.id);
    const username = asString(account.username);
    const firstName = asString(account.first_name);
    const label = username !== null ? `@${username}` : (firstName ?? id ?? undefined);
    return {
      ok: true,
      ...(label === undefined ? {} : { accountLabel: label }),
      ...(id === null ? {} : { externalAccountId: id }),
    };
  }),

  listOperations: () => Effect.succeed([...telegramOperations, ...telegramAliasOperations]),

  invoke: Effect.fn("telegram.invoke")(function* (ctx) {
    const canonical = TELEGRAM_ALIASES[ctx.operation] ?? ctx.operation;
    const args = ctx.arguments;

    switch (canonical) {
      case "telegram.get_me": {
        const token = yield* ctx.credentials.require("bot-token");
        const data = yield* telegramRequest(ctx.http, token, "getMe");
        return { ok: true, data };
      }

      case "telegram.get_updates": {
        const token = yield* ctx.credentials.require("bot-token");
        const rawLimit = asNumber(args.limit);
        const limit = rawLimit === null ? 100 : Math.max(1, Math.min(100, Math.floor(rawLimit)));
        const offset = asNumber(args.offset);
        const timeout = asNumber(args.timeout);
        const data = yield* telegramRequest(ctx.http, token, "getUpdates", {
          query: {
            limit,
            ...(offset === null ? {} : { offset: Math.floor(offset) }),
            ...(timeout === null ? {} : { timeout: Math.max(0, Math.floor(timeout)) }),
          },
        });
        return { ok: true, data };
      }

      case "telegram.send_message":
      case "telegram.reply_message": {
        const token = yield* ctx.credentials.require("bot-token");
        const chatId = resolveChatId(ctx.config, args);
        if (chatId === null) {
          return yield* driverError(
            "invalid_arguments",
            "chatId is required when the connection has no defaultChatId configured.",
          );
        }
        const denied = chatAllowedError(ctx.config, ctx.allowedDestinations, chatId);
        if (denied !== null) return yield* denied;
        const text = firstString(args.text, args.message);
        if (text === null) return yield* driverError("invalid_arguments", "text is required.");
        if (text.length > 4096) {
          return yield* driverError("invalid_arguments", "text must be at most 4096 characters.");
        }
        const parseMode = firstString(args.parseMode, args.parse_mode);
        const payload: Record<string, unknown> = {
          chat_id: chatId,
          text,
          ...(parseMode === null ? {} : { parse_mode: parseMode }),
        };
        if (canonical === "telegram.reply_message") {
          const messageId = asNumber(args.messageId) ?? asNumber(args.message_id);
          if (messageId === null) {
            return yield* driverError("invalid_arguments", "messageId is required.");
          }
          payload.reply_to_message_id = Math.floor(messageId);
        }
        const disablePreview = args.disableWebPagePreview ?? args.disable_web_page_preview;
        if (typeof disablePreview === "boolean") {
          payload.disable_web_page_preview = disablePreview;
        }
        const data = yield* telegramRequest(ctx.http, token, "sendMessage", { body: payload });
        const message = asRecord(data);
        const resultId = asIdString(message?.message_id);
        return {
          ok: true,
          data,
          ...(resultId === null ? {} : { externalResultId: resultId }),
          summary: `Sent a Telegram message to chat ${chatId}.`,
        };
      }

      default:
        return yield* driverError(
          "unsupported_operation",
          `Telegram driver does not support operation ${ctx.operation}.`,
        );
    }
  }),

  verifyInbound: Effect.fn("telegram.verifyInbound")(function* (input) {
    const secret =
      (yield* input.credentials.get("webhook-secret")) ??
      (yield* input.credentials.get("webhookSecret"));
    if (secret === null || secret.length === 0) {
      return { verified: false, errorCode: "webhook_secret_not_configured" };
    }
    const provided = headerValue(input.request.headers, "x-telegram-bot-api-secret-token");
    if (provided === null || provided.length === 0) {
      return { verified: false, errorCode: "missing_signature" };
    }
    if (!timingSafeStringEqual(provided, secret)) {
      return { verified: false, errorCode: "invalid_signature" };
    }
    return { verified: true };
  }),

  normalizeInbound: (input) =>
    Effect.sync(() => {
      const payload = asRecord(parseJson(input.request.rawBodyText));
      if (payload === null) return null;
      const message = extractTelegramEvent(payload);
      const chat = asRecord(message?.chat);
      const from = asRecord(message?.from);
      const chatId = asIdString(chat?.id);
      const fromId = asIdString(from?.id);
      const callback = asRecord(payload.callback_query);
      const updateId = asIdString(payload.update_id);
      const messageId = asIdString(message?.message_id);
      const externalEventId =
        updateId ?? (chatId !== null && messageId !== null ? `${chatId}:${messageId}` : null);
      if (externalEventId === null) return null;

      const isEdited =
        asRecord(payload.edited_message) !== null || asRecord(payload.edited_channel_post) !== null;
      const eventType =
        callback !== null
          ? "callback_query"
          : typeof payload.channel_post === "object" ||
              typeof payload.edited_channel_post === "object"
            ? isEdited
              ? "edited_channel_post"
              : "channel_post"
            : isEdited
              ? "edited_message"
              : "message";

      const username = asString(from?.username);
      const botUsernameRaw = asString(input.config.botUsername);
      const botUsername =
        botUsernameRaw === null ? null : botUsernameRaw.replace(/^@/, "").toLowerCase();
      const fromIsBot = from?.is_bot === true;
      const isSelfEvent =
        fromIsBot ||
        (username !== null && botUsername !== null && username.toLowerCase() === botUsername);

      const firstName = asString(from?.first_name);
      const lastName = asString(from?.last_name);
      const senderName =
        firstName !== null || lastName !== null
          ? [firstName, lastName].filter((part): part is string => part !== null).join(" ")
          : username;
      const title = asString(chat?.title);
      const text =
        typeof message?._callbackData === "string" ? message._callbackData : telegramText(message);
      const date = asNumber(message?.date);
      const timestamp = DateTime.formatIso(DateTime.makeUnsafe(date === null ? 0 : date * 1000));
      const threadId = asIdString(message?.message_thread_id);

      return {
        externalEventId,
        externalAccountId: chatId,
        externalChannelId: chatId,
        externalThreadId: threadId,
        senderId: fromId,
        senderName,
        isSelfEvent,
        eventType,
        text,
        timestamp,
        metadata: {
          updateId,
          messageId,
          chatType: asString(chat?.type),
          chatTitle: title,
          username,
          isBot: fromIsBot,
          edited: isEdited,
        },
      };
    }),
};
