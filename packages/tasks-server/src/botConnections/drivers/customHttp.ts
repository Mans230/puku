// oxlint-disable-next-line effecttsgo/node-builtin-import -- Webhook signatures hash raw request bodies with HMAC-SHA256 and use a constant-time comparison.
import * as NodeCrypto from "node:crypto";
import { CustomHttpConnectionConfig, type CustomHttpOperation } from "@t3tools/tasks-contracts/v1";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import type {
  BotConnectorDriver,
  BotDriverError,
  DriverCredentialHandle,
  DriverHttpResponse,
  DriverInboundRequest,
  DriverInvokeContext,
  DriverInvokeResult,
  DriverNormalizedInboundEvent,
  DriverOperationDescriptor,
  DriverTestInput,
  DriverTestResult,
  DriverVerifyInboundInput,
} from "./types.ts";
import { BotDriverError as BotDriverErrorClass } from "./types.ts";

const WEBHOOK_SECRET_SLOTS = ["webhook-secret", "webhookSecret"] as const;
const SIGNATURE_HEADERS = [
  "x-webhook-signature-256",
  "x-hub-signature-256",
  "x-signature",
] as const;
const HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const HEADER_VALUE_INVALID_PATTERN = /[\u0000-\u0008\u000A-\u001F\u007F]/;
const PATH_FORBIDDEN_PATTERN = /[\s\\?#\u0000-\u001F\u007F]/;
const PATH_PARAM_VALUE_FORBIDDEN_PATTERN = /[/\\\u0000-\u001F\u007F]/;
const PATH_PARAM_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ALLOWED_TOP_LEVEL_ARGS = new Set(["path", "query", "body"]);

interface CustomHttpErrorOptions {
  readonly retryable?: boolean;
  readonly statusCode?: number;
  readonly cause?: unknown;
}

const httpError = (
  code: string,
  message: string,
  options: CustomHttpErrorOptions = {},
): BotDriverError =>
  new BotDriverErrorClass({
    code,
    message,
    retryable: options.retryable ?? false,
    ...(options.statusCode === undefined ? {} : { statusCode: options.statusCode }),
    ...(options.cause === undefined ? {} : { cause: options.cause }),
  });

const decodeCustomHttpConfig = Schema.decodeUnknownEffect(CustomHttpConnectionConfig);

type NormalizedConfig = CustomHttpConnectionConfig & {
  readonly healthPath?: string;
};

type PathParams =
  | { readonly ok: true; readonly params: ReadonlyArray<string> }
  | { readonly ok: false; readonly message: string };

const readPathParams = (template: string): PathParams => {
  const params: Array<string> = [];
  let index = 0;
  while (index < template.length) {
    const char = template.charAt(index);
    if (char === "{") {
      const close = template.indexOf("}", index + 1);
      if (close === -1) return { ok: false, message: "Path template has an unclosed placeholder." };
      const name = template.slice(index + 1, close);
      if (!PATH_PARAM_NAME_PATTERN.test(name)) {
        return { ok: false, message: `Path template placeholder ${name} is not valid.` };
      }
      params.push(name);
      index = close + 1;
    } else if (char === "}") {
      return { ok: false, message: "Path template has an unexpected closing brace." };
    } else {
      index += 1;
    }
  }
  return { ok: true, params };
};

const validatePathTemplate = (template: string): string | null => {
  if (!template.startsWith("/")) return "Path template must start with '/'.";
  if (template.length > 1024) return "Path template is too long.";
  if (template.includes("..")) return "Path template must not contain '..'.";
  if (template.includes("://")) return "Path template must not contain a URL scheme.";
  if (PATH_FORBIDDEN_PATTERN.test(template)) {
    return "Path template must not contain whitespace, backslashes, queries or fragments.";
  }
  const parsed = readPathParams(template);
  return parsed.ok ? null : parsed.message;
};

const parseBaseUrl = (raw: string): URL | null => {
  if (!/^https?:\/\//i.test(raw)) return null;
  if (/[\s?#]/.test(raw)) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (url.username.length > 0 || url.password.length > 0) return null;
    if (url.search.length > 0 || url.hash.length > 0) return null;
    if (url.hostname.length === 0) return null;
    return url;
  } catch {
    return null;
  }
};

const baseHref = (url: URL): string => {
  const path = url.pathname === "/" ? "" : url.pathname.replace(/\/+$/, "");
  return `${url.origin}${path}`;
};

const joinUrl = (base: URL, path: string): string => `${baseHref(base)}${path}`;

const validateCustomHttpConfig = (
  raw: Readonly<Record<string, unknown>>,
  decoded: CustomHttpConnectionConfig,
): string | null => {
  if (parseBaseUrl(decoded.baseUrl) === null) {
    return "baseUrl must be an http or https URL with a host and no credentials, query or fragment.";
  }
  if (decoded.authType === "api-key") {
    if (decoded.apiKeyHeader === undefined || decoded.apiKeyHeader.trim().length === 0) {
      return "apiKeyHeader is required when authType is api-key.";
    }
    if (!HEADER_NAME_PATTERN.test(decoded.apiKeyHeader)) {
      return "apiKeyHeader is not a valid header name.";
    }
  }
  for (const [name, value] of Object.entries(decoded.defaultHeaders)) {
    if (!HEADER_NAME_PATTERN.test(name)) return `Default header name ${name} is not valid.`;
    if (HEADER_VALUE_INVALID_PATTERN.test(value)) {
      return `Default header ${name} contains an invalid value.`;
    }
  }
  const operationNames = new Set<string>();
  for (const operation of decoded.operations) {
    if (operationNames.has(operation.name)) {
      return `Operation ${operation.name} is declared more than once.`;
    }
    operationNames.add(operation.name);
    const pathError = validatePathTemplate(operation.pathTemplate);
    if (pathError !== null) return `Operation ${operation.name}: ${pathError}`;
    const queryNames = new Set<string>();
    for (const param of operation.queryParams ?? []) {
      if (queryNames.has(param.name)) {
        return `Operation ${operation.name}: query parameter ${param.name} is declared more than once.`;
      }
      queryNames.add(param.name);
    }
  }
  const healthPath = raw["healthPath"];
  if (healthPath !== undefined) {
    if (typeof healthPath !== "string" || healthPath.length === 0 || healthPath.length > 1024) {
      return "healthPath must be a non-empty path under 1024 characters.";
    }
    const pathError = validatePathTemplate(healthPath);
    if (pathError !== null) return `healthPath: ${pathError}`;
    if (healthPath.includes("{")) return "healthPath must not contain path parameters.";
  }
  return null;
};

const loadConfig = Effect.fn("customHttp.loadConfig")(function* (
  raw: Readonly<Record<string, unknown>>,
) {
  const decoded = yield* decodeCustomHttpConfig(raw).pipe(
    Effect.mapError((cause) =>
      httpError("HTTP_INVALID_CONFIG", "Custom HTTP connection config is invalid.", { cause }),
    ),
  );
  const validationError = validateCustomHttpConfig(raw, decoded);
  if (validationError !== null) {
    return yield* httpError("HTTP_INVALID_CONFIG", validationError);
  }
  const healthPath = raw["healthPath"];
  const config: NormalizedConfig = {
    ...decoded,
    ...(typeof healthPath === "string" ? { healthPath } : {}),
  };
  return config;
});

const findCredential = Effect.fn("customHttp.findCredential")(function* (
  credentials: DriverCredentialHandle,
  slots: ReadonlyArray<string>,
) {
  for (const slot of slots) {
    const value = yield* credentials.get(slot);
    if (value !== null && value.trim().length > 0) return value;
  }
  return null;
});

type AuthResolution =
  | { readonly kind: "ok"; readonly headers: Readonly<Record<string, string>> }
  | { readonly kind: "missing"; readonly slot: string };

const resolveAuthHeaders = Effect.fn("customHttp.resolveAuthHeaders")(function* (
  config: NormalizedConfig,
  credentials: DriverCredentialHandle,
) {
  if (config.authType === "none") {
    const headers: Readonly<Record<string, string>> = {};
    return { kind: "ok", headers } satisfies AuthResolution;
  }
  if (config.authType === "bearer") {
    const token = yield* findCredential(credentials, ["bearer-token", "bearerToken", "token"]);
    if (token === null) return { kind: "missing", slot: "bearer-token" } satisfies AuthResolution;
    return { kind: "ok", headers: { Authorization: `Bearer ${token}` } } satisfies AuthResolution;
  }
  if (config.authType === "api-key") {
    const apiKey = yield* findCredential(credentials, ["api-key", "apiKey"]);
    if (apiKey === null) return { kind: "missing", slot: "api-key" } satisfies AuthResolution;
    const headerName = config.apiKeyHeader;
    if (headerName === undefined || headerName.trim().length === 0) {
      return { kind: "missing", slot: "apiKeyHeader" } satisfies AuthResolution;
    }
    return { kind: "ok", headers: { [headerName]: apiKey } } satisfies AuthResolution;
  }
  if (config.authType === "basic") {
    const username = yield* findCredential(credentials, ["username", "user"]);
    if (username === null) return { kind: "missing", slot: "username" } satisfies AuthResolution;
    const password = yield* findCredential(credentials, ["password", "pass"]);
    if (password === null) return { kind: "missing", slot: "password" } satisfies AuthResolution;
    const encoded = Buffer.from(`${username}:${password}`, "utf8").toString("base64");
    return { kind: "ok", headers: { Authorization: `Basic ${encoded}` } } satisfies AuthResolution;
  }
  const token = yield* findCredential(credentials, [
    "oauth-token",
    "oauth-access-token",
    "oauthAccessToken",
  ]);
  if (token === null) return { kind: "missing", slot: "oauth-token" } satisfies AuthResolution;
  return { kind: "ok", headers: { Authorization: `Bearer ${token}` } } satisfies AuthResolution;
});

const mergeHeaders = (
  base: Readonly<Record<string, string>>,
  override: Readonly<Record<string, string>>,
): Record<string, string> => {
  const merged: Record<string, string> = {};
  for (const [name, value] of Object.entries(base)) merged[name] = value;
  for (const [name, value] of Object.entries(override)) {
    const wanted = name.toLowerCase();
    for (const existing of Object.keys(merged)) {
      if (existing.toLowerCase() === wanted) delete merged[existing];
    }
    merged[name] = value;
  }
  return merged;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isPlainRecord = (value: unknown): value is Record<string, unknown> => isRecord(value);

const scalarToArgString = (value: unknown): string | null => {
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value === "boolean") return String(value);
  return null;
};

const stringifyJson = (value: unknown): string | null => {
  try {
    const text = JSON.stringify(value);
    return text === undefined ? null : text;
  } catch {
    return null;
  }
};

interface ParsedInvokeArguments {
  readonly path: Readonly<Record<string, string>>;
  readonly query: ReadonlyArray<readonly [string, string]>;
  readonly bodyText: string | undefined;
}

type ParsedInvoke =
  | { readonly ok: true; readonly value: ParsedInvokeArguments }
  | { readonly ok: false; readonly message: string };

const parseInvokeArguments = (
  operation: CustomHttpOperation,
  args: Readonly<Record<string, unknown>>,
): ParsedInvoke => {
  for (const key of Object.keys(args)) {
    if (!ALLOWED_TOP_LEVEL_ARGS.has(key)) {
      return {
        ok: false,
        message: `Argument ${key} is not allowed; use only path, query and body.`,
      };
    }
  }
  const rawPath = args["path"];
  if (rawPath !== undefined && !isPlainRecord(rawPath)) {
    return { ok: false, message: "Argument path must be an object." };
  }
  const pathArgs: Readonly<Record<string, unknown>> = rawPath === undefined ? {} : rawPath;
  const template = readPathParams(operation.pathTemplate);
  if (!template.ok) return { ok: false, message: "The operation path template is invalid." };
  const templateNames = new Set(template.params);
  for (const key of Object.keys(pathArgs)) {
    if (!templateNames.has(key)) return { ok: false, message: `Unknown path parameter: ${key}.` };
  }
  const pathValues: Record<string, string> = {};
  for (const name of templateNames) {
    const rawValue = pathArgs[name];
    if (rawValue === undefined || rawValue === null) {
      return { ok: false, message: `Path parameter ${name} is required.` };
    }
    const converted = scalarToArgString(rawValue);
    if (converted === null) {
      return { ok: false, message: `Path parameter ${name} must be a string, number or boolean.` };
    }
    if (
      converted.length === 0 ||
      converted === "." ||
      converted === ".." ||
      PATH_PARAM_VALUE_FORBIDDEN_PATTERN.test(converted)
    ) {
      return { ok: false, message: `Path parameter ${name} contains a forbidden value.` };
    }
    pathValues[name] = converted;
  }

  const rawQuery = args["query"];
  if (rawQuery !== undefined && !isPlainRecord(rawQuery)) {
    return { ok: false, message: "Argument query must be an object." };
  }
  const queryArgs: Readonly<Record<string, unknown>> = rawQuery === undefined ? {} : rawQuery;
  const declaredQuery = new Set<string>();
  for (const param of operation.queryParams ?? []) declaredQuery.add(param.name);
  for (const key of Object.keys(queryArgs)) {
    if (!declaredQuery.has(key)) {
      return { ok: false, message: `Query parameter ${key} is not declared for this operation.` };
    }
  }
  const queryPairs: Array<readonly [string, string]> = [];
  for (const param of operation.queryParams ?? []) {
    const rawValue = queryArgs[param.name];
    if (rawValue === undefined || rawValue === null) {
      if (param.required) {
        return { ok: false, message: `Query parameter ${param.name} is required.` };
      }
      continue;
    }
    const converted = scalarToArgString(rawValue);
    if (converted === null) {
      return {
        ok: false,
        message: `Query parameter ${param.name} must be a string, number or boolean.`,
      };
    }
    if (param.required && converted.length === 0) {
      return { ok: false, message: `Query parameter ${param.name} must not be empty.` };
    }
    queryPairs.push([param.name, converted]);
  }

  if (Object.prototype.hasOwnProperty.call(args, "body") && operation.method === "GET") {
    return { ok: false, message: "GET operations do not accept a body." };
  }
  const rawBody = args["body"];
  let bodyText: string | undefined;
  if (rawBody !== undefined) {
    const serialized = stringifyJson(rawBody);
    if (serialized === null) {
      return { ok: false, message: "Argument body must be JSON-serializable." };
    }
    bodyText = serialized;
  }
  return { ok: true, value: { path: pathValues, query: queryPairs, bodyText } };
};

const interpolatePath = (template: string, values: Readonly<Record<string, string>>): string => {
  let result = "";
  let index = 0;
  while (index < template.length) {
    const char = template.charAt(index);
    if (char === "{") {
      const close = template.indexOf("}", index + 1);
      if (close === -1) return result;
      const name = template.slice(index + 1, close);
      const value = values[name];
      result += encodeURIComponent(value ?? "");
      index = close + 1;
    } else {
      result += char;
      index += 1;
    }
  }
  return result;
};

const buildOperationUrl = (
  base: URL,
  path: string,
  query: ReadonlyArray<readonly [string, string]>,
): string => {
  const baseUrl = joinUrl(base, path);
  if (query.length === 0) return baseUrl;
  const search = query
    .map(([name, value]) => `${encodeURIComponent(name)}=${encodeURIComponent(value)}`)
    .join("&");
  return `${baseUrl}?${search}`;
};

const parseJsonValue = (
  text: string,
): { readonly ok: true; readonly value: unknown } | { readonly ok: false } => {
  if (text.trim().length === 0) return { ok: false };
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
};

const externalResultIdOf = (value: unknown): string | undefined => {
  if (!isRecord(value)) return undefined;
  const id = value["id"];
  if (typeof id === "string" && id.length > 0) return id;
  if (typeof id === "number" && Number.isFinite(id)) return String(id);
  return undefined;
};

const interpretHttpResponse = Effect.fn("customHttp.interpretResponse")(function* (
  response: DriverHttpResponse,
) {
  if (response.status === 429) {
    return yield* httpError("HTTP_RATE_LIMITED", "The API rate limited the request.", {
      retryable: true,
      statusCode: 429,
    });
  }
  if (response.status >= 500) {
    return yield* httpError("HTTP_REQUEST_FAILED", `The API returned HTTP ${response.status}.`, {
      retryable: true,
      statusCode: response.status,
    });
  }
  if (response.status >= 300) {
    return yield* httpError("HTTP_REQUEST_FAILED", `The API returned HTTP ${response.status}.`, {
      retryable: false,
      statusCode: response.status,
    });
  }
  const parsed = parseJsonValue(response.bodyText);
  const data = parsed.ok ? parsed.value : response.bodyText;
  const externalResultId = parsed.ok ? externalResultIdOf(parsed.value) : undefined;
  return {
    ok: true,
    data,
    ...(externalResultId === undefined ? {} : { externalResultId }),
  } satisfies DriverInvokeResult;
});

const buildOperationDescriptor = (operation: CustomHttpOperation): DriverOperationDescriptor => {
  const template = readPathParams(operation.pathTemplate);
  const pathNames = template.ok ? [...new Set(template.params)] : [];
  const pathProperties: Record<string, unknown> = {};
  for (const name of pathNames) pathProperties[name] = { type: "string" };
  const queryProperties: Record<string, unknown> = {};
  const requiredQuery: Array<string> = [];
  for (const param of operation.queryParams ?? []) {
    queryProperties[param.name] = {
      type: "string",
      ...(param.description.length === 0 ? {} : { description: param.description }),
    };
    if (param.required) requiredQuery.push(param.name);
  }
  const properties: Record<string, unknown> = {
    path: {
      type: "object",
      properties: pathProperties,
      ...(pathNames.length === 0 ? {} : { required: pathNames }),
      additionalProperties: false,
    },
    query: {
      type: "object",
      properties: queryProperties,
      ...(requiredQuery.length === 0 ? {} : { required: requiredQuery }),
      additionalProperties: false,
    },
  };
  if (operation.bodySchema !== undefined || operation.method !== "GET") {
    properties["body"] = operation.bodySchema ?? { type: "object" };
  }
  return {
    name: operation.name,
    title: operation.name,
    description:
      operation.description.length > 0
        ? operation.description
        : `${operation.method} ${operation.pathTemplate}`,
    readOnly: operation.readOnly,
    destructive:
      !operation.readOnly &&
      (operation.method === "DELETE" || operation.method === "PUT" || operation.method === "PATCH"),
    inputSchema: {
      type: "object",
      properties,
      additionalProperties: false,
    },
  };
};

const getHeader = (headers: Readonly<Record<string, string>>, name: string): string | null => {
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === wanted) return value;
  }
  return null;
};

const nonEmptyTrimmed = (value: string | null): string | null => {
  if (value === null) return null;
  const trimmed = value.trim();
  return trimmed.length === 0 ? null : trimmed;
};

const hmacHex = (secret: string, body: Uint8Array): string =>
  NodeCrypto.createHmac("sha256", secret).update(Buffer.from(body)).digest("hex");

const sha256Hex = (body: Uint8Array): string =>
  NodeCrypto.createHash("sha256").update(Buffer.from(body)).digest("hex");

const timingSafeStringEqual = (expected: string, provided: string): boolean => {
  const expectedBytes = Buffer.from(expected, "utf8");
  const providedBytes = Buffer.from(provided, "utf8");
  if (expectedBytes.length !== providedBytes.length) return false;
  return NodeCrypto.timingSafeEqual(expectedBytes, providedBytes);
};

const bearerTokenOf = (value: string): string | null => {
  const match = /^Bearer\s+(.+)$/i.exec(value.trim());
  const token = match?.[1];
  return token === undefined ? null : token.trim();
};

const scalarString = (value: unknown): string | undefined => {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length === 0 ? undefined : trimmed;
  }
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return undefined;
};

const firstScalarString = (...values: ReadonlyArray<unknown>): string | null => {
  for (const value of values) {
    const converted = scalarString(value);
    if (converted !== undefined) return converted;
  }
  return null;
};

const firstNonEmptyText = (...values: ReadonlyArray<unknown>): string | undefined => {
  for (const value of values) {
    if (typeof value === "string" && value.trim().length > 0) return value;
  }
  return undefined;
};

const sanitizeInboundText = (value: string): string =>
  value
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
    .trim()
    .slice(0, 4000);

const normalizeCustomHttpInbound = (
  request: DriverInboundRequest,
): DriverNormalizedInboundEvent | null => {
  const headerId = nonEmptyTrimmed(getHeader(request.headers, "x-webhook-id"));
  const bodyText = request.rawBodyText;
  const hasBody = request.rawBody.byteLength > 0 || bodyText.trim().length > 0;
  if (!hasBody && headerId === null) return null;
  const parsed = parseJsonValue(bodyText);
  const payload = parsed.ok && isRecord(parsed.value) ? parsed.value : null;
  const rawBytes =
    request.rawBody.byteLength > 0 ? request.rawBody : new TextEncoder().encode(bodyText);
  const externalEventId =
    headerId ??
    firstScalarString(payload?.["id"]) ??
    firstScalarString(payload?.["event_id"], payload?.["eventId"]) ??
    sha256Hex(rawBytes);
  const eventType =
    firstNonEmptyText(
      payload?.["type"],
      payload?.["eventType"],
      payload?.["event_type"],
      typeof payload?.["event"] === "string" ? payload["event"] : undefined,
    ) ??
    nonEmptyTrimmed(getHeader(request.headers, "x-webhook-event")) ??
    nonEmptyTrimmed(getHeader(request.headers, "x-webhook-event-type")) ??
    "webhook";
  const text = sanitizeInboundText(
    firstNonEmptyText(payload?.["summary"], payload?.["message"], payload?.["text"]) ??
      (parsed.ok ? "" : bodyText),
  );
  const senderNameRaw = firstNonEmptyText(
    payload?.["senderName"],
    payload?.["sender_name"],
    payload?.["user_name"],
    payload?.["username"],
  );
  return {
    externalEventId,
    externalAccountId: firstScalarString(
      payload?.["accountId"],
      payload?.["account_id"],
      payload?.["workspaceId"],
      payload?.["workspace_id"],
      payload?.["team_id"],
      payload?.["teamId"],
    ),
    externalChannelId: firstScalarString(
      payload?.["channel"],
      payload?.["channelId"],
      payload?.["channel_id"],
      payload?.["roomId"],
      payload?.["room_id"],
    ),
    externalThreadId: firstScalarString(
      payload?.["threadId"],
      payload?.["thread_id"],
      payload?.["thread_ts"],
      payload?.["threadTs"],
    ),
    senderId: firstScalarString(
      payload?.["senderId"],
      payload?.["sender_id"],
      payload?.["user"],
      payload?.["userId"],
      payload?.["user_id"],
      payload?.["sender"],
    ),
    senderName: senderNameRaw === undefined ? null : senderNameRaw.trim(),
    isSelfEvent: false,
    eventType,
    text,
    timestamp:
      firstScalarString(
        payload?.["timestamp"],
        payload?.["ts"],
        payload?.["createdAt"],
        payload?.["created_at"],
      ) ?? "",
    metadata: {},
  };
};

export const customHttpDriver: BotConnectorDriver = {
  id: "custom-http",
  kind: "http",
  capabilities: {
    supportsInbound: false,
    supportsOutbound: true,
    supportsToolDiscovery: false,
    supportsOAuth: true,
  },

  validateConfig: (config) =>
    loadConfig(config).pipe(
      Effect.map((decoded) => {
        const record: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(decoded)) record[key] = value;
        return record;
      }),
    ),

  test: Effect.fn("customHttp.test")(function* (input: DriverTestInput) {
    const loaded = yield* loadConfig(input.config).pipe(Effect.result);
    if (Result.isFailure(loaded)) {
      return {
        ok: false,
        errorCode: loaded.failure.code,
        message: loaded.failure.message,
      };
    }
    const config = loaded.success;
    const base = parseBaseUrl(config.baseUrl);
    if (base === null) {
      return {
        ok: false,
        errorCode: "HTTP_INVALID_CONFIG",
        message: "baseUrl is invalid.",
      };
    }
    const auth = yield* resolveAuthHeaders(config, input.credentials);
    if (auth.kind === "missing") {
      return {
        ok: false,
        errorCode: "HTTP_AUTH_MISSING",
        message: `Credential slot ${auth.slot} is not configured.`,
      };
    }
    const probeUrl =
      config.healthPath === undefined ? baseHref(base) : joinUrl(base, config.healthPath);
    const headers = mergeHeaders(config.defaultHeaders, auth.headers);
    const requestResult = yield* input.http
      .request({
        method: "GET",
        url: probeUrl,
        headers,
        allowPrivateNetwork: config.allowPrivateNetwork,
        ...(base.protocol === "http:" ? { allowHttpOnPrivate: true } : {}),
      })
      .pipe(Effect.result);
    if (Result.isFailure(requestResult)) {
      return {
        ok: false,
        errorCode: "HTTP_PROBE_FAILED",
        message: requestResult.failure.message,
      };
    }
    const response = requestResult.success;
    if (response.status === 401 || response.status === 403) {
      return {
        ok: false,
        errorCode: "HTTP_AUTH_FAILED",
        message: `The API rejected the configured credentials (HTTP ${response.status}).`,
      };
    }
    if (response.status < 200 || response.status >= 300) {
      return {
        ok: false,
        errorCode: "HTTP_PROBE_FAILED",
        message: `The API probe returned HTTP ${response.status}.`,
      };
    }
    const result: DriverTestResult = { ok: true, accountLabel: base.host };
    return result;
  }),

  listOperations: Effect.fn("customHttp.listOperations")(function* (input) {
    const config = yield* loadConfig(input.config);
    return config.operations.map((operation) => buildOperationDescriptor(operation));
  }),

  invoke: Effect.fn("customHttp.invoke")(function* (ctx: DriverInvokeContext) {
    const config = yield* loadConfig(ctx.config);
    const operation = config.operations.find((entry) => entry.name === ctx.operation);
    if (operation === undefined) {
      return yield* httpError(
        "HTTP_OPERATION_NOT_FOUND",
        `Operation ${ctx.operation} is not declared on this connection.`,
      );
    }
    const parsed = parseInvokeArguments(operation, ctx.arguments);
    if (!parsed.ok) return yield* httpError("HTTP_INVALID_ARGUMENTS", parsed.message);
    const base = parseBaseUrl(config.baseUrl);
    if (base === null) {
      return yield* httpError("HTTP_INVALID_CONFIG", "baseUrl is invalid.");
    }
    const auth = yield* resolveAuthHeaders(config, ctx.credentials);
    if (auth.kind === "missing") {
      return yield* httpError(
        "HTTP_AUTH_MISSING",
        `Credential slot ${auth.slot} is not configured.`,
      );
    }
    const path = interpolatePath(operation.pathTemplate, parsed.value.path);
    const url = buildOperationUrl(base, path, parsed.value.query);
    const defaultHeaders = mergeHeaders(
      config.defaultHeaders,
      parsed.value.bodyText === undefined ? {} : { "Content-Type": "application/json" },
    );
    const headers = mergeHeaders(defaultHeaders, auth.headers);
    const response = yield* ctx.http.request({
      method: operation.method,
      url,
      headers,
      ...(parsed.value.bodyText === undefined ? {} : { body: parsed.value.bodyText }),
      allowPrivateNetwork: config.allowPrivateNetwork,
      ...(base.protocol === "http:" ? { allowHttpOnPrivate: true } : {}),
    });
    return yield* interpretHttpResponse(response);
  }),

  verifyInbound: Effect.fn("customHttp.verifyInbound")(function* (input: DriverVerifyInboundInput) {
    const secret = yield* findCredential(input.credentials, WEBHOOK_SECRET_SLOTS);
    if (secret === null) {
      return { verified: false, errorCode: "HTTP_WEBHOOK_SECRET_MISSING" };
    }
    const providedSignatures = SIGNATURE_HEADERS.map((name) =>
      getHeader(input.request.headers, name),
    ).filter((value): value is string => value !== null);
    if (providedSignatures.length > 0) {
      const expected = `sha256=${hmacHex(secret, input.request.rawBody)}`;
      for (const provided of providedSignatures) {
        const normalized = provided.trim().toLowerCase();
        if (!normalized.startsWith("sha256=") || !timingSafeStringEqual(expected, normalized)) {
          return { verified: false, errorCode: "HTTP_WEBHOOK_SIGNATURE_INVALID" };
        }
      }
      return { verified: true };
    }
    const providedSecret = getHeader(input.request.headers, "x-webhook-secret");
    if (providedSecret !== null && timingSafeStringEqual(secret, providedSecret.trim())) {
      return { verified: true };
    }
    const authorization = getHeader(input.request.headers, "authorization");
    if (authorization !== null) {
      const token = bearerTokenOf(authorization);
      if (token !== null && timingSafeStringEqual(secret, token)) return { verified: true };
    }
    return { verified: false, errorCode: "HTTP_WEBHOOK_UNAUTHORIZED" };
  }),

  normalizeInbound: (input) => Effect.succeed(normalizeCustomHttpInbound(input.request)),
};
