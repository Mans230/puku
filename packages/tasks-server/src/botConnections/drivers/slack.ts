// oxlint-disable-next-line effecttsgo/node-builtin-import -- Slack request signing verifies HMAC-SHA256 signatures with a constant-time comparison.
import * as NodeCrypto from "node:crypto";
import { SlackConnectionConfig } from "@t3tools/tasks-contracts/v1";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type {
  BotConnectorDriver,
  BotDriverError,
  DriverCredentialHandle,
  DriverHttpRequest,
  DriverHttpResponse,
  DriverInboundRequest,
  DriverInboundVerification,
  DriverInvokeContext,
  DriverInvokeResult,
  DriverNormalizedInboundEvent,
  DriverOperationDescriptor,
  DriverTestInput,
  DriverTestResult,
  DriverVerifyInboundInput,
} from "./types.ts";
import { BotDriverError as BotDriverErrorClass } from "./types.ts";

const SLACK_API_BASE = "https://slack.com/api";
const SLACK_MAX_CLOCK_SKEW_SECONDS = 300;
const SLACK_TOKEN_SLOTS = [
  "bot-token",
  "oauth-access-token",
  "oauth-token",
  "botToken",
  "oauthAccessToken",
] as const;
const SLACK_SIGNING_SECRET_SLOTS = ["signing-secret", "signingSecret"] as const;
const SLACK_INBOUND_EVENT_TYPES = new Set(["app_mention", "message", "message.im"]);

interface SlackErrorOptions {
  readonly retryable?: boolean;
  readonly statusCode?: number;
  readonly cause?: unknown;
}

const slackError = (
  code: string,
  message: string,
  options: SlackErrorOptions = {},
): BotDriverError =>
  new BotDriverErrorClass({
    code,
    message,
    retryable: options.retryable ?? false,
    ...(options.statusCode === undefined ? {} : { statusCode: options.statusCode }),
    ...(options.cause === undefined ? {} : { cause: options.cause }),
  });

const decodeSlackConfig = Schema.decodeUnknownEffect(SlackConnectionConfig);

const loadSlackConfig = Effect.fn("slack.loadConfig")(function* (
  config: Readonly<Record<string, unknown>>,
) {
  return yield* decodeSlackConfig(config).pipe(
    Effect.mapError((cause) =>
      slackError("INVALID_CONFIG", "Slack connection config is invalid.", { cause }),
    ),
  );
});

const findCredential = Effect.fn("slack.findCredential")(function* (
  credentials: DriverCredentialHandle,
  slots: ReadonlyArray<string>,
) {
  for (const slot of slots) {
    const value = yield* credentials.get(slot);
    if (value !== null && value.trim().length > 0) return value;
  }
  return null;
});

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const parseJsonRecord = (text: string): Record<string, unknown> | null => {
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
};

const nonEmptyString = (value: unknown): string | null =>
  typeof value === "string" && value.length > 0 ? value : null;

const stringField = (record: Record<string, unknown>, key: string): string | null =>
  nonEmptyString(record[key]);

const getHeader = (headers: Readonly<Record<string, string>>, name: string): string | null => {
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === wanted) return value;
  }
  return null;
};

type ArgKind = "string" | "optional-string" | "optional-integer" | "optional-boolean";

type ArgValue = string | number | boolean;

type ParsedSlackArgs =
  | { readonly ok: true; readonly values: Readonly<Record<string, ArgValue>> }
  | { readonly ok: false; readonly message: string };

const parseSlackArgs = (
  args: Readonly<Record<string, unknown>>,
  spec: Readonly<Record<string, ArgKind>>,
): ParsedSlackArgs => {
  for (const key of Object.keys(args)) {
    if (!Object.prototype.hasOwnProperty.call(spec, key)) {
      return { ok: false, message: `Unknown argument: ${key}.` };
    }
  }
  const values: Record<string, ArgValue> = {};
  for (const [key, kind] of Object.entries(spec)) {
    const raw = args[key];
    if (raw === undefined) {
      if (kind === "string") return { ok: false, message: `Argument ${key} is required.` };
      continue;
    }
    if (kind === "string" || kind === "optional-string") {
      if (typeof raw !== "string" || raw.trim().length === 0) {
        return { ok: false, message: `Argument ${key} must be a non-empty string.` };
      }
      values[key] = raw;
      continue;
    }
    if (kind === "optional-integer") {
      if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1) {
        return { ok: false, message: `Argument ${key} must be a positive integer.` };
      }
      values[key] = raw;
      continue;
    }
    if (typeof raw !== "boolean") {
      return { ok: false, message: `Argument ${key} must be a boolean.` };
    }
    values[key] = raw;
  }
  return { ok: true, values };
};

const ARG_SPECS: ReadonlyMap<string, Readonly<Record<string, ArgKind>>> = new Map([
  ["slack.list_channels", { limit: "optional-integer", cursor: "optional-string" }],
  [
    "slack.read_messages",
    {
      channel: "string",
      limit: "optional-integer",
      cursor: "optional-string",
      oldest: "optional-string",
      latest: "optional-string",
      inclusive: "optional-boolean",
    },
  ],
  [
    "slack.read_thread",
    {
      channel: "string",
      ts: "string",
      limit: "optional-integer",
      cursor: "optional-string",
    },
  ],
  [
    "slack.search_messages",
    {
      query: "string",
      sort: "optional-string",
      sort_dir: "optional-string",
      count: "optional-integer",
      page: "optional-integer",
    },
  ],
  ["slack.send_message", { channel: "string", text: "string" }],
  ["slack.reply_thread", { channel: "string", thread_ts: "string", text: "string" }],
  ["slack.add_reaction", { channel: "string", timestamp: "string", name: "string" }],
]);

const textProperty = { type: "string" };

const objectSchema = (
  properties: Readonly<Record<string, unknown>>,
  required: ReadonlyArray<string>,
) => ({
  type: "object",
  properties,
  ...(required.length === 0 ? {} : { required: [...required] }),
  additionalProperties: false,
});

const SLACK_OPERATIONS: ReadonlyArray<DriverOperationDescriptor> = [
  {
    name: "slack.list_channels",
    title: "List Slack channels",
    description: "List the channels the bot can see.",
    readOnly: true,
    destructive: false,
    inputSchema: objectSchema({ limit: { type: "integer" }, cursor: textProperty }, []),
  },
  {
    name: "slack.read_messages",
    title: "Read Slack messages",
    description: "Read recent messages from a channel.",
    readOnly: true,
    destructive: false,
    inputSchema: objectSchema(
      {
        channel: textProperty,
        limit: { type: "integer" },
        cursor: textProperty,
        oldest: textProperty,
        latest: textProperty,
        inclusive: { type: "boolean" },
      },
      ["channel"],
    ),
  },
  {
    name: "slack.read_thread",
    title: "Read a Slack thread",
    description: "Read the replies in a message thread.",
    readOnly: true,
    destructive: false,
    inputSchema: objectSchema(
      {
        channel: textProperty,
        ts: textProperty,
        limit: { type: "integer" },
        cursor: textProperty,
      },
      ["channel", "ts"],
    ),
  },
  {
    name: "slack.search_messages",
    title: "Search Slack messages",
    description: "Search messages visible to the bot.",
    readOnly: true,
    destructive: false,
    inputSchema: objectSchema(
      {
        query: textProperty,
        sort: textProperty,
        sort_dir: textProperty,
        count: { type: "integer" },
        page: { type: "integer" },
      },
      ["query"],
    ),
  },
  {
    name: "slack.send_message",
    title: "Send a Slack message",
    description: "Post a message to an allowed channel.",
    readOnly: false,
    destructive: false,
    inputSchema: objectSchema({ channel: textProperty, text: textProperty }, ["channel", "text"]),
  },
  {
    name: "slack.reply_thread",
    title: "Reply in a Slack thread",
    description: "Post a reply in an existing Slack thread.",
    readOnly: false,
    destructive: false,
    inputSchema: objectSchema(
      { channel: textProperty, thread_ts: textProperty, text: textProperty },
      ["channel", "thread_ts", "text"],
    ),
  },
  {
    name: "slack.add_reaction",
    title: "Add a Slack reaction",
    description: "Add an emoji reaction to a Slack message.",
    readOnly: false,
    destructive: false,
    inputSchema: objectSchema(
      { channel: textProperty, timestamp: textProperty, name: textProperty },
      ["channel", "timestamp", "name"],
    ),
  },
];

const isDirectChannel = (channel: string): boolean =>
  channel.startsWith("@") || /^[DUW]/i.test(channel);

const destinationMatches = (allowed: string, channel: string): boolean => {
  const value = allowed.trim();
  return value === channel || value === `channel:${channel}` || value === `slack:${channel}`;
};

const checkWriteDestination = (
  channel: string,
  config: SlackConnectionConfig,
  allowedDestinations: ReadonlyArray<string>,
): BotDriverError | null => {
  if (isDirectChannel(channel) && !config.allowDirectMessages) {
    return slackError(
      "SLK_DM_NOT_ALLOWED",
      "Direct messages are not allowed for this Slack connection.",
    );
  }
  if (config.allowedChannelIds.length > 0 && !config.allowedChannelIds.includes(channel)) {
    return slackError(
      "SLK_DESTINATION_NOT_ALLOWED",
      `Channel ${channel} is not in the allowed channels for this Slack connection.`,
    );
  }
  if (
    allowedDestinations.length > 0 &&
    !allowedDestinations.some((entry) => destinationMatches(entry, channel))
  ) {
    return slackError(
      "SLK_DESTINATION_NOT_ALLOWED",
      `Channel ${channel} is not in the allowed destinations for this Slack connection.`,
    );
  }
  return null;
};

interface SlackCall {
  readonly method: "GET" | "POST";
  readonly path: string;
  readonly query: Readonly<Record<string, string>>;
  readonly bodyText?: string;
  readonly channel?: string;
  readonly write: boolean;
}

const valueOf = (values: Readonly<Record<string, ArgValue>>, key: string): string | undefined => {
  const value = values[key];
  return value === undefined ? undefined : String(value);
};

const compactQuery = (
  entries: Readonly<Record<string, string | undefined>>,
): Readonly<Record<string, string>> => {
  const query: Record<string, string> = {};
  for (const [key, value] of Object.entries(entries)) {
    if (value !== undefined) query[key] = value;
  }
  return query;
};

const buildSlackCall = (
  operation: string,
  values: Readonly<Record<string, ArgValue>>,
): SlackCall | null => {
  switch (operation) {
    case "slack.list_channels":
      return {
        method: "GET",
        path: "conversations.list",
        query: compactQuery({ limit: valueOf(values, "limit"), cursor: valueOf(values, "cursor") }),
        write: false,
      };
    case "slack.read_messages":
      return {
        method: "GET",
        path: "conversations.history",
        query: compactQuery({
          channel: valueOf(values, "channel"),
          limit: valueOf(values, "limit"),
          cursor: valueOf(values, "cursor"),
          oldest: valueOf(values, "oldest"),
          latest: valueOf(values, "latest"),
          inclusive: valueOf(values, "inclusive"),
        }),
        write: false,
      };
    case "slack.read_thread":
      return {
        method: "GET",
        path: "conversations.replies",
        query: compactQuery({
          channel: valueOf(values, "channel"),
          ts: valueOf(values, "ts"),
          limit: valueOf(values, "limit"),
          cursor: valueOf(values, "cursor"),
        }),
        write: false,
      };
    case "slack.search_messages":
      return {
        method: "GET",
        path: "search.messages",
        query: compactQuery({
          query: valueOf(values, "query"),
          sort: valueOf(values, "sort"),
          sort_dir: valueOf(values, "sort_dir"),
          count: valueOf(values, "count"),
          page: valueOf(values, "page"),
        }),
        write: false,
      };
    case "slack.send_message": {
      const channel = valueOf(values, "channel") ?? "";
      return {
        method: "POST",
        path: "chat.postMessage",
        query: {},
        bodyText: JSON.stringify({ channel, text: valueOf(values, "text") ?? "" }),
        channel,
        write: true,
      };
    }
    case "slack.reply_thread": {
      const channel = valueOf(values, "channel") ?? "";
      return {
        method: "POST",
        path: "chat.postMessage",
        query: {},
        bodyText: JSON.stringify({
          channel,
          text: valueOf(values, "text") ?? "",
          thread_ts: valueOf(values, "thread_ts") ?? "",
        }),
        channel,
        write: true,
      };
    }
    case "slack.add_reaction": {
      const channel = valueOf(values, "channel") ?? "";
      return {
        method: "POST",
        path: "reactions.add",
        query: {},
        bodyText: JSON.stringify({
          channel,
          timestamp: valueOf(values, "timestamp") ?? "",
          name: valueOf(values, "name") ?? "",
        }),
        channel,
        write: true,
      };
    }
    default:
      return null;
  }
};

const buildSlackUrl = (path: string, query: Readonly<Record<string, string>>): string => {
  const entries = Object.entries(query);
  const base = `${SLACK_API_BASE}/${path}`;
  if (entries.length === 0) return base;
  const search = entries
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
    .join("&");
  return `${base}?${search}`;
};

const authErrorCodes = new Set(["invalid_auth", "token_revoked", "not_authed", "account_inactive"]);

const interpretSlackAuthTest = (response: DriverHttpResponse): DriverTestResult => {
  const payload = parseJsonRecord(response.bodyText);
  const apiError = payload === null ? null : stringField(payload, "error");
  if (response.status === 429 || apiError === "ratelimited") {
    return {
      ok: false,
      errorCode: "SLK_RATELIMITED",
      message: "Slack rate limited the auth test.",
    };
  }
  if (
    response.status >= 400 ||
    payload === null ||
    payload["ok"] !== true ||
    (apiError !== null && authErrorCodes.has(apiError))
  ) {
    if (
      response.status === 401 ||
      response.status === 403 ||
      (apiError !== null && authErrorCodes.has(apiError))
    ) {
      return {
        ok: false,
        errorCode: "SLK_AUTH_FAILED",
        message:
          apiError === null
            ? `Slack auth test failed with HTTP ${response.status}.`
            : `Slack rejected the bot token (${apiError}).`,
      };
    }
    return {
      ok: false,
      errorCode: "SLK_API_ERROR",
      message:
        apiError === null
          ? `Slack auth test failed with HTTP ${response.status}.`
          : `Slack auth test failed (${apiError}).`,
    };
  }
  const teamId = stringField(payload, "team_id");
  const team = stringField(payload, "team") ?? stringField(payload, "user");
  return {
    ok: true,
    ...(team === null ? {} : { accountLabel: team }),
    ...(teamId === null ? {} : { externalAccountId: teamId }),
  };
};

const signSlackRequest = (secret: string, timestamp: string, rawBodyText: string): string =>
  `v0=${NodeCrypto.createHmac("sha256", secret)
    .update(`v0:${timestamp}:${rawBodyText}`)
    .digest("hex")}`;

const timingSafeStringEqual = (expected: string, provided: string): boolean => {
  const expectedBytes = Buffer.from(expected, "utf8");
  const providedBytes = Buffer.from(provided, "utf8");
  if (expectedBytes.length !== providedBytes.length) return false;
  return NodeCrypto.timingSafeEqual(expectedBytes, providedBytes);
};

const verifiedSlackInbound = (rawBodyText: string): DriverInboundVerification => {
  const payload = parseJsonRecord(rawBodyText);
  if (payload !== null && payload["type"] === "url_verification") {
    const challenge = stringField(payload, "challenge");
    if (challenge !== null) {
      return {
        verified: true,
        challengeResponse: {
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ challenge }),
        },
      };
    }
  }
  return { verified: true };
};

const normalizeSlackInbound = (
  config: SlackConnectionConfig,
  request: DriverInboundRequest,
): DriverNormalizedInboundEvent | null => {
  const payload = parseJsonRecord(request.rawBodyText);
  if (payload === null || payload["type"] !== "event_callback") return null;
  const rawEvent = payload["event"];
  if (!isRecord(rawEvent)) return null;
  const eventType = stringField(rawEvent, "type");
  if (eventType === null || !SLACK_INBOUND_EVENT_TYPES.has(eventType)) return null;
  const eventId = stringField(payload, "event_id");
  if (eventId === null) return null;
  const teamId = stringField(payload, "team_id");
  const channel = stringField(rawEvent, "channel");
  const ts = stringField(rawEvent, "ts");
  const threadTs = stringField(rawEvent, "thread_ts");
  const eventTs = stringField(rawEvent, "event_ts");
  const userId = stringField(rawEvent, "user");
  const text = typeof rawEvent["text"] === "string" ? rawEvent["text"] : "";
  const subtype = stringField(rawEvent, "subtype");
  const channelType = stringField(rawEvent, "channel_type");
  const botId = stringField(rawEvent, "bot_id");
  const senderName = stringField(rawEvent, "username");
  const isSelfEvent =
    botId !== null ||
    subtype === "bot_message" ||
    (config.botUserId !== undefined && userId !== null && userId === config.botUserId);
  const metadata: Record<string, unknown> = {};
  if (subtype !== null) metadata["subtype"] = subtype;
  if (channelType !== null) metadata["channelType"] = channelType;
  if (eventTs !== null) metadata["eventTs"] = eventTs;
  if (threadTs !== null) metadata["threadTs"] = threadTs;
  if (typeof payload["event_time"] === "number") metadata["eventTime"] = payload["event_time"];
  return {
    externalEventId: eventId,
    externalAccountId: teamId,
    externalChannelId: channel,
    externalThreadId: threadTs ?? ts,
    senderId: userId,
    senderName,
    isSelfEvent,
    eventType,
    text,
    timestamp: ts ?? eventTs ?? "",
    metadata,
  };
};

export const slackDriver: BotConnectorDriver = {
  id: "slack",
  kind: "app",
  capabilities: {
    supportsInbound: true,
    supportsOutbound: true,
    supportsToolDiscovery: false,
    supportsOAuth: true,
  },

  validateConfig: (config) =>
    loadSlackConfig(config).pipe(Effect.map((decoded) => ({ ...decoded }))),

  test: Effect.fn("slack.test")(function* (input: DriverTestInput) {
    const token = yield* findCredential(input.credentials, SLACK_TOKEN_SLOTS);
    if (token === null) {
      return {
        ok: false,
        errorCode: "SLK_AUTH_MISSING",
        message: "Slack bot token is not configured.",
      };
    }
    const response = yield* input.http.request({
      method: "GET",
      url: `${SLACK_API_BASE}/auth.test`,
      headers: { Authorization: `Bearer ${token}` },
    });
    return interpretSlackAuthTest(response);
  }),

  listOperations: Effect.fn("slack.listOperations")(function* (input) {
    yield* loadSlackConfig(input.config);
    return SLACK_OPERATIONS;
  }),

  invoke: Effect.fn("slack.invoke")(function* (ctx: DriverInvokeContext) {
    const config = yield* loadSlackConfig(ctx.config);
    const argSpec = ARG_SPECS.get(ctx.operation);
    if (argSpec === undefined) {
      return yield* slackError(
        "SLK_UNKNOWN_OPERATION",
        `Operation ${ctx.operation} is not supported by the Slack driver.`,
      );
    }
    const parsedArgs = parseSlackArgs(ctx.arguments, argSpec);
    if (!parsedArgs.ok) {
      return yield* slackError("SLK_INVALID_ARGUMENTS", parsedArgs.message);
    }
    const call = buildSlackCall(ctx.operation, parsedArgs.values);
    if (call === null) {
      return yield* slackError(
        "SLK_UNKNOWN_OPERATION",
        `Operation ${ctx.operation} is not supported by the Slack driver.`,
      );
    }
    if (call.write) {
      const channel = call.channel ?? "";
      const destinationError = checkWriteDestination(channel, config, ctx.allowedDestinations);
      if (destinationError !== null) return yield* destinationError;
    }
    const token = yield* findCredential(ctx.credentials, SLACK_TOKEN_SLOTS);
    if (token === null) {
      return yield* slackError("SLK_AUTH_MISSING", "Slack bot token is not configured.");
    }
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
    };
    if (call.bodyText !== undefined) {
      headers["Content-Type"] = "application/json; charset=utf-8";
    }
    const request: DriverHttpRequest = {
      method: call.method,
      url: buildSlackUrl(call.path, call.query),
      headers,
      ...(call.bodyText === undefined ? {} : { body: call.bodyText }),
    };
    const response = yield* ctx.http.request(request);
    const payload = parseJsonRecord(response.bodyText);
    const apiError = payload === null ? null : stringField(payload, "error");
    if (response.status === 429 || apiError === "ratelimited") {
      return yield* slackError("SLK_RATELIMITED", "Slack rate limited the request.", {
        retryable: true,
        statusCode: response.status === 429 ? 429 : response.status,
      });
    }
    if (apiError !== null && authErrorCodes.has(apiError)) {
      return yield* slackError("SLK_AUTH_FAILED", `Slack rejected the bot token (${apiError}).`, {
        retryable: false,
        statusCode: response.status,
      });
    }
    if (response.status >= 400 || payload === null || payload["ok"] !== true) {
      return yield* slackError(
        "SLK_API_ERROR",
        apiError === null
          ? `Slack request failed with HTTP ${response.status}.`
          : `Slack request failed (${apiError}).`,
        { retryable: false, statusCode: response.status },
      );
    }
    const ts = stringField(payload, "ts");
    const result: DriverInvokeResult = {
      ok: true,
      data: payload,
      ...(ts === null ? {} : { externalResultId: ts }),
    };
    return result;
  }),

  verifyInbound: Effect.fn("slack.verifyInbound")(function* (input: DriverVerifyInboundInput) {
    const secret = yield* findCredential(input.credentials, SLACK_SIGNING_SECRET_SLOTS);
    if (secret === null) {
      return { verified: false, errorCode: "SLK_SIGNING_SECRET_MISSING" };
    }
    const rawTimestamp = getHeader(input.request.headers, "x-slack-request-timestamp");
    if (rawTimestamp === null) {
      return { verified: false, errorCode: "SLK_TIMESTAMP_INVALID" };
    }
    const timestamp = rawTimestamp.trim();
    if (!/^\d+$/.test(timestamp)) {
      return { verified: false, errorCode: "SLK_TIMESTAMP_INVALID" };
    }
    const nowSeconds = Math.floor((yield* Clock.currentTimeMillis) / 1000);
    if (Math.abs(nowSeconds - Number(timestamp)) > SLACK_MAX_CLOCK_SKEW_SECONDS) {
      return { verified: false, errorCode: "SLK_TIMESTAMP_EXPIRED" };
    }
    const providedSignature = getHeader(input.request.headers, "x-slack-signature");
    if (providedSignature === null) {
      return { verified: false, errorCode: "SLK_SIGNATURE_INVALID" };
    }
    const expectedSignature = signSlackRequest(secret, timestamp, input.request.rawBodyText);
    if (!timingSafeStringEqual(expectedSignature, providedSignature.trim())) {
      return { verified: false, errorCode: "SLK_SIGNATURE_INVALID" };
    }
    return verifiedSlackInbound(input.request.rawBodyText);
  }),

  normalizeInbound: Effect.fn("slack.normalizeInbound")(function* (input) {
    const config = yield* loadSlackConfig(input.config);
    return normalizeSlackInbound(config, input.request);
  }),
};
