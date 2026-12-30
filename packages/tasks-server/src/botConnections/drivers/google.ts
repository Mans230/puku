// oxlint-disable-next-line effecttsgo/node-builtin-import -- Constant-time secret comparison uses Node's crypto module.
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

const GOOGLE_USERINFO_URL = "https://www.googleapis.com/oauth2/v3/userinfo";
const GMAIL_API_BASE = "https://gmail.googleapis.com/gmail/v1/users/me";
const CALENDAR_API_BASE = "https://www.googleapis.com/calendar/v3";
const DRIVE_API_BASE = "https://www.googleapis.com/drive/v3";
const EMAIL_PATTERN = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;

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

const asNumber = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

const parseJson = (text: string): unknown => {
  if (text.trim().length === 0) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
};

const stringifyJson = (value: unknown): string => JSON.stringify(value);

const isoFromMillisOrNow = (millis: number): string =>
  Number.isNaN(millis)
    ? DateTime.formatIso(DateTime.nowUnsafe())
    : DateTime.formatIso(DateTime.makeUnsafe(millis));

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

const stringListFrom = (value: unknown): Array<string> => {
  if (Array.isArray(value)) {
    return value
      .filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
      .map((entry) => entry.trim());
  }
  if (typeof value === "string") {
    return value
      .split(",")
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
  }
  return [];
};

const mapGoogleHttpError = (response: DriverHttpResponse, service: string): BotDriverError => {
  const status = response.status;
  const body = asRecord(parseJson(response.bodyText));
  const error = body?.error;
  let detail: string | null = null;
  if (typeof error === "string") detail = error;
  else {
    const errorRecord = asRecord(error);
    detail = firstString(errorRecord?.message);
  }
  const code =
    status === 400
      ? "bad_request"
      : status === 401
        ? "unauthorized"
        : status === 403
          ? "forbidden"
          : status === 404
            ? "not_found"
            : status === 409
              ? "conflict"
              : status === 429
                ? "rate_limited"
                : "http_error";
  const message =
    detail === null
      ? `Google ${service} API returned HTTP ${status}.`
      : `Google ${service} API returned HTTP ${status}: ${detail}`;
  return driverError(code, message, {
    retryable: status === 429 || status >= 500,
    statusCode: status,
  });
};

const googleRequest = Effect.fn("google.request")(function* (
  http: DriverHttpClient,
  token: string,
  service: string,
  method: DriverHttpMethod,
  url: string,
  body?: unknown,
) {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    Accept: "application/json",
  };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const response = yield* http.request({
    method,
    url,
    headers,
    ...(body === undefined ? {} : { body: stringifyJson(body) }),
  });
  if (response.status < 200 || response.status >= 300) {
    return yield* mapGoogleHttpError(response, service);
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

const calendarIdProperty = {
  type: "string",
  description: "Calendar id or 'primary'. Defaults to the configured default calendar.",
};

const googleOperations: ReadonlyArray<DriverOperationDescriptor> = [
  operation(
    "google.gmail_list_messages",
    "List Gmail messages",
    "List Gmail messages matching an optional query.",
    true,
    {
      query: { type: "string", description: "Gmail search query (q)." },
      labelIds: { type: "array", items: { type: "string" } },
      maxResults: { type: "integer", minimum: 1, maximum: 500 },
      pageToken: { type: "string" },
      includeSpamTrash: { type: "boolean" },
    },
  ),
  operation(
    "google.gmail_get_message",
    "Get Gmail message",
    "Retrieve a Gmail message by id.",
    true,
    {
      messageId: { type: "string", description: "Gmail message id." },
      format: { type: "string", enum: ["full", "metadata", "minimal", "raw"] },
    },
    ["messageId"],
  ),
  operation(
    "google.gmail_send_message",
    "Send Gmail message",
    "Send an email from the connected Gmail account to allowed recipients.",
    false,
    {
      to: { type: "string", description: "Comma-separated To recipients." },
      cc: { type: "string" },
      bcc: { type: "string" },
      subject: { type: "string" },
      body: { type: "string", description: "Plain text message body." },
      threadId: { type: "string", description: "Optional Gmail thread id to reply in." },
      inReplyTo: { type: "string", description: "Optional Message-ID header to reply to." },
    },
    ["to", "subject", "body"],
  ),
  operation(
    "google.calendar_list_events",
    "List calendar events",
    "List events from a Google calendar.",
    true,
    {
      calendarId: calendarIdProperty,
      timeMin: { type: "string", description: "ISO 8601 lower bound." },
      timeMax: { type: "string", description: "ISO 8601 upper bound." },
      query: { type: "string", description: "Free text search (q)." },
      maxResults: { type: "integer", minimum: 1, maximum: 2500 },
      pageToken: { type: "string" },
      singleEvents: { type: "boolean" },
      orderBy: { type: "string", enum: ["startTime", "updated"] },
      timeZone: { type: "string" },
    },
  ),
  operation(
    "google.calendar_create_event",
    "Create calendar event",
    "Create an event on a Google calendar.",
    false,
    {
      calendarId: calendarIdProperty,
      summary: { type: "string", description: "Event title." },
      description: { type: "string" },
      location: { type: "string" },
      start: { type: "string", description: "ISO 8601 start time or a date object." },
      end: { type: "string", description: "ISO 8601 end time or a date object." },
      attendees: {
        type: "array",
        items: { type: "string" },
        description: "Attendee email addresses.",
      },
      timeZone: { type: "string" },
      sendUpdates: { type: "string", enum: ["all", "externalOnly", "none"] },
    },
    ["summary", "start", "end"],
  ),
  operation(
    "google.drive_search_files",
    "Search Drive files",
    "Search Google Drive files, optionally limited to the configured folder.",
    true,
    {
      query: { type: "string", description: "Drive query (q)." },
      pageSize: { type: "integer", minimum: 1, maximum: 1000 },
      pageToken: { type: "string" },
      orderBy: { type: "string" },
      fields: { type: "string" },
    },
  ),
  operation(
    "google.drive_create_file",
    "Create Drive file",
    "Create a Google Drive file in an allowed folder.",
    false,
    {
      name: { type: "string", description: "File name." },
      mimeType: { type: "string", description: "MIME type (default text/plain)." },
      content: { type: "string", description: "Optional text content." },
      description: { type: "string" },
      parents: { type: "array", items: { type: "string" }, description: "Parent folder ids." },
    },
    ["name"],
  ),
];

const googleAliasOperations: ReadonlyArray<DriverOperationDescriptor> = [
  operation(
    "gmail.read",
    "Read Gmail",
    "Alias for google.gmail_list_messages or google.gmail_get_message.",
    true,
    {},
  ),
  operation("gmail.send", "Send Gmail", "Alias for google.gmail_send_message.", false, {}),
  operation("calendar.read", "Read calendar", "Alias for google.calendar_list_events.", true, {}),
  operation(
    "calendar.write",
    "Write calendar",
    "Alias for google.calendar_create_event.",
    false,
    {},
  ),
  operation("drive.read", "Read Drive", "Alias for google.drive_search_files.", true, {}),
  operation("drive.write", "Write Drive", "Alias for google.drive_create_file.", false, {}),
];

const GOOGLE_ALIASES: Readonly<Record<string, string>> = {
  "gmail.read": "google.gmail.read_alias",
  "gmail.send": "google.gmail_send_message",
  "calendar.read": "google.calendar_list_events",
  "calendar.write": "google.calendar_create_event",
  "drive.read": "google.drive_search_files",
  "drive.write": "google.drive_create_file",
};

const messageIdFrom = (args: Readonly<Record<string, unknown>>): string | null =>
  firstString(args.messageId, args.message_id, args.id);

const normalizeEmail = (value: string): string =>
  value
    .trim()
    .replace(/^mailto:/i, "")
    .toLowerCase();

const allowedDestinationList = (allowedDestinations: ReadonlyArray<string>): Array<string> =>
  allowedDestinations.map(normalizeEmail).filter((entry) => entry.length > 0);

const emailAllowed = (allowed: ReadonlyArray<string>, email: string): boolean => {
  if (allowed.length === 0 || allowed.includes("*")) return true;
  const normalized = normalizeEmail(email);
  const domain = normalized.includes("@") ? normalized.slice(normalized.lastIndexOf("@") + 1) : "";
  return allowed.some((pattern) => {
    if (pattern === normalized) return true;
    if (pattern.startsWith("*@")) return domain === pattern.slice(2);
    return false;
  });
};

const recipientsFrom = (value: unknown): Array<string> =>
  stringListFrom(value)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);

const recipientAllowedError = (
  allowedDestinations: ReadonlyArray<string>,
  recipients: ReadonlyArray<string>,
): BotDriverError | null => {
  const allowed = allowedDestinationList(allowedDestinations);
  for (const recipient of recipients) {
    const email = normalizeEmail(recipient);
    if (!EMAIL_PATTERN.test(email)) {
      return driverError("invalid_arguments", `Invalid email recipient ${recipient}.`);
    }
    if (!emailAllowed(allowed, email)) {
      return driverError(
        "destination_not_allowed",
        `Recipient ${recipient} is not in the connection's allowed destinations.`,
      );
    }
  }
  return null;
};

const resourceAllowed = (
  allowedDestinations: ReadonlyArray<string>,
  resourceId: string,
): boolean => {
  const allowed = allowedDestinationList(allowedDestinations);
  if (allowed.length === 0 || allowed.includes("*")) return true;
  const nonEmail = allowed.filter((entry) => !entry.includes("@"));
  if (nonEmail.length === 0) return true;
  return nonEmail.includes(resourceId.toLowerCase());
};

const resourceAllowedError = (
  allowedDestinations: ReadonlyArray<string>,
  resourceId: string,
  kind: string,
): BotDriverError | null =>
  resourceAllowed(allowedDestinations, resourceId)
    ? null
    : driverError(
        "destination_not_allowed",
        `Google ${kind} ${resourceId} is not in the connection's allowed destinations.`,
      );

const base64Url = (value: string): string => Buffer.from(value, "utf8").toString("base64url");

const encodeHeaderValue = (value: string): string => value.replace(/[\r\n]+/g, " ").trim();

const buildRawMimeMessage = (options: {
  readonly from: string | null;
  readonly to: ReadonlyArray<string>;
  readonly cc: ReadonlyArray<string>;
  readonly bcc: ReadonlyArray<string>;
  readonly subject: string;
  readonly body: string;
  readonly inReplyTo: string | null;
}): string => {
  const lines: Array<string> = [];
  if (options.from !== null) lines.push(`From: ${encodeHeaderValue(options.from)}`);
  lines.push(`To: ${options.to.map(encodeHeaderValue).join(", ")}`);
  if (options.cc.length > 0) lines.push(`Cc: ${options.cc.map(encodeHeaderValue).join(", ")}`);
  if (options.bcc.length > 0) lines.push(`Bcc: ${options.bcc.map(encodeHeaderValue).join(", ")}`);
  lines.push(`Subject: ${encodeHeaderValue(options.subject)}`);
  if (options.inReplyTo !== null) {
    lines.push(`In-Reply-To: ${encodeHeaderValue(options.inReplyTo)}`);
    lines.push(`References: ${encodeHeaderValue(options.inReplyTo)}`);
  }
  lines.push("MIME-Version: 1.0");
  lines.push("Content-Type: text/plain; charset=UTF-8");
  lines.push("Content-Transfer-Encoding: 8bit");
  lines.push("");
  lines.push(options.body);
  return lines.join("\r\n");
};

const calendarIdOf = (
  config: Readonly<Record<string, unknown>>,
  args: Readonly<Record<string, unknown>>,
): string => firstString(args.calendarId, args.calendar_id, config.defaultCalendarId) ?? "primary";

const calendarEventTime = (
  value: unknown,
  timeZone: string | null,
): Record<string, unknown> | null => {
  if (typeof value === "string" && value.trim().length > 0) {
    const trimmed = value.trim();
    return /^\d{4}-\d{2}-\d{2}$/.test(trimmed)
      ? { date: trimmed }
      : { dateTime: trimmed, ...(timeZone === null ? {} : { timeZone }) };
  }
  const record = asRecord(value);
  if (record === null) return null;
  const date = firstString(record.date);
  if (date !== null) return { date };
  const dateTime = firstString(record.dateTime, record.datetime);
  if (dateTime !== null) {
    const zone = firstString(record.timeZone) ?? timeZone;
    return { dateTime, ...(zone === null ? {} : { timeZone: zone }) };
  }
  return null;
};

const attendeeEmailsFrom = (value: unknown): Array<string> => {
  if (Array.isArray(value)) {
    const emails: Array<string> = [];
    for (const entry of value) {
      if (typeof entry === "string" && entry.trim().length > 0) {
        emails.push(entry.trim());
      } else {
        const record = asRecord(entry);
        const email = firstString(record?.email);
        if (email !== null) emails.push(email);
      }
    }
    return emails;
  }
  return stringListFrom(value);
};

const escapeDriveQueryValue = (value: string): string =>
  value.replace(/\\/g, "\\\\").replace(/'/g, "\\'");

const timingSafeStringEqual = (left: string, right: string): boolean => {
  const leftDigest = NodeCrypto.createHash("sha256").update(left, "utf8").digest();
  const rightDigest = NodeCrypto.createHash("sha256").update(right, "utf8").digest();
  return NodeCrypto.timingSafeEqual(leftDigest, rightDigest);
};

const decodeBase64UrlJson = (value: string): Record<string, unknown> | null => {
  try {
    const decoded = Buffer.from(value, "base64url").toString("utf8");
    return asRecord(parseJson(decoded));
  } catch {
    return null;
  }
};

const validateGoogleConfig = Effect.fn("google.validateConfig")(function* (
  config: Readonly<Record<string, unknown>>,
) {
  const normalized: Record<string, unknown> = {};

  for (const key of ["accountEmail", "defaultCalendarId", "defaultDriveFolderId"] as const) {
    const value = config[key];
    if (value === undefined || value === null) continue;
    if (typeof value !== "string" || value.trim().length === 0) {
      return yield* driverError("invalid_config", `${key} must be a non-empty string.`);
    }
    normalized[key] = value.trim();
  }

  const rawScopes = config.scopes;
  if (rawScopes === undefined) {
    normalized.scopes = [];
  } else {
    if (
      !Array.isArray(rawScopes) ||
      rawScopes.some((entry) => typeof entry !== "string" || entry.trim().length === 0)
    ) {
      return yield* driverError(
        "invalid_config",
        "scopes must be an array of OAuth scope strings.",
      );
    }
    normalized.scopes = rawScopes.map((entry) => (entry as string).trim());
  }

  return normalized;
});

export const googleDriver: BotConnectorDriver = {
  id: "google",
  kind: "app",
  capabilities: {
    supportsInbound: false,
    supportsOutbound: true,
    supportsToolDiscovery: true,
    supportsOAuth: true,
  },
  validateConfig: validateGoogleConfig,

  test: Effect.fn("google.test")(function* (input) {
    const token = yield* input.credentials.require("oauth-token");
    const response = yield* input.http.request({
      method: "GET",
      url: GOOGLE_USERINFO_URL,
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
    });
    if (response.status === 401 || response.status === 403) {
      return {
        ok: false,
        errorCode: "unauthorized",
        message: "Google rejected the OAuth token.",
      };
    }
    if (response.status < 200 || response.status >= 300) {
      return {
        ok: false,
        errorCode: response.status === 429 ? "rate_limited" : "http_error",
        message: `Google OAuth API returned HTTP ${response.status}.`,
      };
    }
    const body = asRecord(parseJson(response.bodyText));
    if (body === null) {
      return {
        ok: false,
        errorCode: "invalid_response",
        message: "Google returned an invalid userinfo response.",
      };
    }
    const sub =
      firstString(body.sub) ?? (asNumber(body.sub) === null ? null : String(asNumber(body.sub)));
    const email = firstString(body.email);
    const name = firstString(body.name);
    const label = email ?? name ?? sub ?? undefined;
    return {
      ok: true,
      ...(label === undefined ? {} : { accountLabel: label }),
      ...(sub === null ? {} : { externalAccountId: sub }),
    };
  }),

  listOperations: () => Effect.succeed([...googleOperations, ...googleAliasOperations]),

  invoke: Effect.fn("google.invoke")(function* (ctx) {
    let canonical = GOOGLE_ALIASES[ctx.operation] ?? ctx.operation;
    const args = ctx.arguments;
    const messageIdArg = messageIdFrom(args);
    if (canonical === "google.gmail.read_alias") {
      canonical = messageIdArg !== null ? "google.gmail_get_message" : "google.gmail_list_messages";
    }

    switch (canonical) {
      case "google.gmail_list_messages": {
        const token = yield* ctx.credentials.require("oauth-token");
        const query = new URLSearchParams();
        const q = firstString(args.query, args.q);
        if (q !== null) query.set("q", q);
        const labelIds = stringListFrom(args.labelIds ?? args.label_ids);
        if (labelIds.length > 0) {
          const existing = query.getAll("labelIds");
          for (const label of [...existing, ...labelIds]) query.append("labelIds", label);
        }
        const rawMax = asNumber(args.maxResults) ?? asNumber(args.max_results);
        if (rawMax !== null) {
          query.set("maxResults", String(Math.max(1, Math.min(500, Math.floor(rawMax)))));
        }
        const pageToken = firstString(args.pageToken, args.page_token);
        if (pageToken !== null) query.set("pageToken", pageToken);
        if (args.includeSpamTrash === true || args.include_spam_trash === true) {
          query.set("includeSpamTrash", "true");
        }
        const data = yield* googleRequest(
          ctx.http,
          token,
          "Gmail",
          "GET",
          `${GMAIL_API_BASE}/messages${query.size > 0 ? `?${query.toString()}` : ""}`,
        );
        return { ok: true, data };
      }

      case "google.gmail_get_message": {
        if (messageIdArg === null) {
          return yield* driverError("invalid_arguments", "messageId is required.");
        }
        const token = yield* ctx.credentials.require("oauth-token");
        const query = new URLSearchParams();
        const format = firstString(args.format);
        if (format !== null) query.set("format", format);
        const data = yield* googleRequest(
          ctx.http,
          token,
          "Gmail",
          "GET",
          `${GMAIL_API_BASE}/messages/${encodeURIComponent(messageIdArg)}${query.size > 0 ? `?${query.toString()}` : ""}`,
        );
        return { ok: true, data };
      }

      case "google.gmail_send_message": {
        const to = recipientsFrom(args.to);
        const cc = recipientsFrom(args.cc);
        const bcc = recipientsFrom(args.bcc);
        const allRecipients = [...to, ...cc, ...bcc];
        if (allRecipients.length === 0) {
          return yield* driverError(
            "invalid_arguments",
            "At least one recipient in to, cc or bcc is required.",
          );
        }
        const denied = recipientAllowedError(ctx.allowedDestinations, allRecipients);
        if (denied !== null) return yield* denied;
        const subject = firstString(args.subject);
        if (subject === null) {
          return yield* driverError("invalid_arguments", "subject is required.");
        }
        const body =
          typeof args.body === "string"
            ? args.body
            : typeof args.text === "string"
              ? args.text
              : null;
        if (body === null) {
          return yield* driverError("invalid_arguments", "body is required.");
        }
        const token = yield* ctx.credentials.require("oauth-token");
        const from = firstString(args.from, ctx.config.accountEmail);
        const inReplyTo = firstString(args.inReplyTo, args.in_reply_to);
        const raw = buildRawMimeMessage({ from, to, cc, bcc, subject, body, inReplyTo });
        const threadId = firstString(args.threadId, args.thread_id);
        const payload: Record<string, unknown> = {
          raw: base64Url(raw),
          ...(threadId === null ? {} : { threadId }),
        };
        const data = yield* googleRequest(
          ctx.http,
          token,
          "Gmail",
          "POST",
          `${GMAIL_API_BASE}/messages/send`,
          payload,
        );
        const sent = asRecord(data);
        const id = firstString(sent?.id);
        return {
          ok: true,
          data,
          ...(id === null ? {} : { externalResultId: id }),
          summary: `Sent Gmail message${id === null ? "" : ` ${id}`}.`,
        };
      }

      case "google.calendar_list_events": {
        const token = yield* ctx.credentials.require("oauth-token");
        const calendarId = calendarIdOf(ctx.config, args);
        const denied = resourceAllowedError(ctx.allowedDestinations, calendarId, "calendar");
        if (denied !== null) return yield* denied;
        const query = new URLSearchParams();
        for (const [argKey, queryKey] of [
          ["timeMin", "timeMin"],
          ["timeMax", "timeMax"],
          ["pageToken", "pageToken"],
          ["timeZone", "timeZone"],
          ["orderBy", "orderBy"],
        ] as const) {
          const value = firstString(args[argKey]);
          if (value !== null) query.set(queryKey, value);
        }
        const q = firstString(args.query, args.q);
        if (q !== null) query.set("q", q);
        const rawMax = asNumber(args.maxResults) ?? asNumber(args.max_results);
        if (rawMax !== null) {
          query.set("maxResults", String(Math.max(1, Math.min(2500, Math.floor(rawMax)))));
        }
        if (args.singleEvents === true || args.single_events === true) {
          query.set("singleEvents", "true");
        }
        const data = yield* googleRequest(
          ctx.http,
          token,
          "Calendar",
          "GET",
          `${CALENDAR_API_BASE}/calendars/${encodeURIComponent(calendarId)}/events${query.size > 0 ? `?${query.toString()}` : ""}`,
        );
        return { ok: true, data };
      }

      case "google.calendar_create_event": {
        const token = yield* ctx.credentials.require("oauth-token");
        const calendarId = calendarIdOf(ctx.config, args);
        const denied = resourceAllowedError(ctx.allowedDestinations, calendarId, "calendar");
        if (denied !== null) return yield* denied;
        const summary = firstString(args.summary, args.title);
        if (summary === null)
          return yield* driverError("invalid_arguments", "summary is required.");
        const timeZone = firstString(args.timeZone, args.time_zone);
        const start = calendarEventTime(args.start, timeZone);
        const end = calendarEventTime(args.end, timeZone);
        if (start === null) {
          return yield* driverError("invalid_arguments", "start must be an ISO date or dateTime.");
        }
        if (end === null) {
          return yield* driverError("invalid_arguments", "end must be an ISO date or dateTime.");
        }
        const attendees = attendeeEmailsFrom(args.attendees);
        if (attendees.length > 0) {
          const attendeeDenied = recipientAllowedError(ctx.allowedDestinations, attendees);
          if (attendeeDenied !== null) return yield* attendeeDenied;
        }
        const payload: Record<string, unknown> = {
          summary,
          start,
          end,
          ...(typeof args.description === "string" && args.description.length > 0
            ? { description: args.description }
            : {}),
          ...(typeof args.location === "string" && args.location.length > 0
            ? { location: args.location }
            : {}),
          ...(attendees.length === 0 ? {} : { attendees: attendees.map((email) => ({ email })) }),
        };
        const query = new URLSearchParams();
        const sendUpdates = firstString(args.sendUpdates, args.send_updates);
        if (sendUpdates !== null) query.set("sendUpdates", sendUpdates);
        const data = yield* googleRequest(
          ctx.http,
          token,
          "Calendar",
          "POST",
          `${CALENDAR_API_BASE}/calendars/${encodeURIComponent(calendarId)}/events${query.size > 0 ? `?${query.toString()}` : ""}`,
          payload,
        );
        const created = asRecord(data);
        const id = firstString(created?.id);
        const htmlLink = firstString(created?.htmlLink);
        return {
          ok: true,
          data,
          ...(id === null ? {} : { externalResultId: id }),
          summary: `Created calendar event${id === null ? "" : ` ${id}`}${htmlLink === null ? "" : ` (${htmlLink})`}.`,
        };
      }

      case "google.drive_search_files": {
        const token = yield* ctx.credentials.require("oauth-token");
        const query = new URLSearchParams();
        let q = firstString(args.query, args.q);
        const defaultFolder = firstString(ctx.config.defaultDriveFolderId);
        if (defaultFolder !== null) {
          const folderClause = `'${escapeDriveQueryValue(defaultFolder)}' in parents`;
          q = q === null ? folderClause : `(${q}) and ${folderClause}`;
        }
        if (q !== null) query.set("q", q);
        const rawPageSize = asNumber(args.pageSize) ?? asNumber(args.page_size);
        if (rawPageSize !== null) {
          query.set("pageSize", String(Math.max(1, Math.min(1000, Math.floor(rawPageSize)))));
        }
        const pageToken = firstString(args.pageToken, args.page_token);
        if (pageToken !== null) query.set("pageToken", pageToken);
        const orderBy = firstString(args.orderBy, args.order_by);
        if (orderBy !== null) query.set("orderBy", orderBy);
        query.set(
          "fields",
          firstString(args.fields) ??
            "files(id,name,mimeType,parents,webViewLink,modifiedTime),nextPageToken",
        );
        const data = yield* googleRequest(
          ctx.http,
          token,
          "Drive",
          "GET",
          `${DRIVE_API_BASE}/files?${query.toString()}`,
        );
        return { ok: true, data };
      }

      case "google.drive_create_file": {
        const token = yield* ctx.credentials.require("oauth-token");
        const name = firstString(args.name, args.title);
        if (name === null) return yield* driverError("invalid_arguments", "name is required.");
        const rawParents = stringListFrom(args.parents ?? args.parentIds ?? args.parent_ids);
        const defaultFolder = firstString(ctx.config.defaultDriveFolderId);
        const parents =
          rawParents.length > 0 ? rawParents : defaultFolder === null ? [] : [defaultFolder];
        for (const parent of parents) {
          const denied = resourceAllowedError(ctx.allowedDestinations, parent, "Drive folder");
          if (denied !== null) return yield* denied;
        }
        const mimeType =
          firstString(args.mimeType, args.mime_type) ??
          (typeof args.content === "string" ? "text/plain" : "application/octet-stream");
        const content = typeof args.content === "string" ? args.content : null;
        const metadata: Record<string, unknown> = {
          name,
          mimeType,
          ...(typeof args.description === "string" && args.description.length > 0
            ? { description: args.description }
            : {}),
          ...(parents.length === 0 ? {} : { parents }),
        };
        const boundary = "puku-drive-boundary";
        const body =
          content === null
            ? stringifyJson(metadata)
            : [
                `--${boundary}`,
                "Content-Type: application/json; charset=UTF-8",
                "",
                stringifyJson(metadata),
                `--${boundary}`,
                `Content-Type: ${mimeType}`,
                "",
                content,
                `--${boundary}--`,
                "",
              ].join("\r\n");
        const url =
          content === null
            ? `${DRIVE_API_BASE}/files`
            : `${DRIVE_API_BASE}/files?uploadType=multipart`;
        const response = yield* ctx.http.request({
          method: "POST",
          url,
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: "application/json",
            "Content-Type":
              content === null ? "application/json" : `multipart/related; boundary=${boundary}`,
          },
          body,
        });
        if (response.status < 200 || response.status >= 300) {
          return yield* mapGoogleHttpError(response, "Drive");
        }
        const data = parseJson(response.bodyText);
        const created = asRecord(data);
        const id = firstString(created?.id);
        return {
          ok: true,
          data,
          ...(id === null ? {} : { externalResultId: id }),
          summary: `Created Drive file${id === null ? "" : ` ${id}`}.`,
        };
      }

      default:
        return yield* driverError(
          "unsupported_operation",
          `Google driver does not support operation ${ctx.operation}.`,
        );
    }
  }),

  verifyInbound: Effect.fn("google.verifyInbound")(function* (input) {
    const secret =
      (yield* input.credentials.get("webhook-secret")) ??
      (yield* input.credentials.get("webhookSecret"));
    if (secret === null || secret.length === 0) {
      return { verified: false, errorCode: "webhook_secret_not_configured" };
    }
    const channelToken = headerValue(input.request.headers, "x-goog-channel-token");
    if (channelToken !== null && channelToken.length > 0) {
      return timingSafeStringEqual(channelToken, secret)
        ? { verified: true }
        : { verified: false, errorCode: "invalid_signature" };
    }
    const authorization = headerValue(input.request.headers, "authorization");
    if (authorization !== null) {
      const match = /^Bearer\s+(.+)$/i.exec(authorization.trim());
      if (match === null) return { verified: false, errorCode: "invalid_signature" };
      return timingSafeStringEqual(match[1]!, secret)
        ? { verified: true }
        : { verified: false, errorCode: "invalid_signature" };
    }
    return { verified: false, errorCode: "missing_signature" };
  }),

  normalizeInbound: (input) =>
    Effect.sync(() => {
      const request = input.request;
      const payload = asRecord(parseJson(request.rawBodyText));
      const message = asRecord(payload?.message);
      const dataText = firstString(message?.data);
      if (message !== null && dataText !== null) {
        const data = decodeBase64UrlJson(dataText);
        if (data !== null) {
          const emailAddress = firstString(data.emailAddress, data.email_address);
          const historyId =
            firstString(data.historyId, data.history_id) ??
            (asNumber(data.historyId) === null ? null : String(data.historyId));
          const messageId = firstString(message.messageId, message.message_id);
          const publishTime = firstString(message.publishTime, message.publish_time);
          const timestamp =
            publishTime === null
              ? DateTime.formatIso(DateTime.nowUnsafe())
              : isoFromMillisOrNow(Date.parse(publishTime));
          const externalEventId =
            messageId ??
            [emailAddress ?? "gmail", historyId ?? "", publishTime ?? ""]
              .filter((part) => part.length > 0)
              .join(":");
          return {
            externalEventId,
            externalAccountId: emailAddress,
            externalChannelId: emailAddress,
            externalThreadId: firstString(data.threadId, data.thread_id),
            senderId: null,
            senderName: null,
            isSelfEvent: false,
            eventType: "gmail.push",
            text: "",
            timestamp,
            metadata: {
              emailAddress,
              historyId,
              messageId,
              subscription: firstString(payload?.subscription),
              publishTime,
            },
          };
        }
      }

      const state = headerValue(request.headers, "x-goog-resource-state");
      if (state === null || state.length === 0) return null;
      const resourceId = headerValue(request.headers, "x-goog-resource-id");
      const channelId = headerValue(request.headers, "x-goog-channel-id");
      const messageNumber = headerValue(request.headers, "x-goog-message-number");
      const changed = headerValue(request.headers, "x-goog-changed");
      const resourceUri = headerValue(request.headers, "x-goog-resource-uri");
      const expiration = headerValue(request.headers, "x-goog-channel-expiration");
      const uriLower = (resourceUri ?? "").toLowerCase();
      const eventType = uriLower.includes("calendar")
        ? `calendar.${state}`
        : uriLower.includes("drive")
          ? `drive.${state}`
          : `google.${state}`;
      const externalEventId =
        channelId !== null && messageNumber !== null
          ? `${channelId}:${messageNumber}${resourceId === null ? "" : `:${resourceId}`}`
          : [channelId ?? "", resourceId ?? "", state, messageNumber ?? ""]
              .filter((part) => part.length > 0)
              .join(":");
      return {
        externalEventId,
        externalAccountId: resourceId,
        externalChannelId: channelId,
        externalThreadId: resourceId,
        senderId: null,
        senderName: null,
        isSelfEvent: false,
        eventType,
        text: "",
        timestamp: DateTime.formatIso(DateTime.nowUnsafe()),
        metadata: {
          state,
          channelId,
          resourceId,
          resourceUri,
          messageNumber,
          changed,
          expiration,
        },
      };
    }),
};
