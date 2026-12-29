// oxlint-disable-next-line effecttsgo/node-builtin-import -- The safe HTTP client is built on Node's HTTP client so the connection-time lookup can be guarded.
import * as NodeHttp from "node:http";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- HTTPS requests go through Node's TLS-aware HTTPS client.
import * as NodeHttps from "node:https";
import * as NodeDns from "node:dns";
import * as NodeNet from "node:net";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

export class BotConnectionNetworkError extends Schema.TaggedError<BotConnectionNetworkError>()(
  "BotConnectionNetworkError",
  {
    code: Schema.String,
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

const isBotConnectionNetworkError = Schema.is(BotConnectionNetworkError);

const networkError = (code: string, message: string, cause?: unknown): BotConnectionNetworkError =>
  new BotConnectionNetworkError({
    code,
    message,
    ...(cause === undefined ? {} : { cause }),
  });

const describeCause = (cause: unknown): string => {
  if (cause instanceof Error) return cause.message;
  if (typeof cause === "string") return cause;
  return "Unknown error";
};

// The IANA special-purpose ranges that are not globally reachable. An IPv6 address must also be
// in global unicast (2000::/3), which leaves out every form that embeds an IPv4 address.
// Copied from apps/server/src/mcp/McpWebhookTransport.ts so both guards make the same decision.
const notGlobalV4 = new NodeNet.BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  notGlobalV4.addSubnet(network, prefix, "ipv4");
}
const globalUnicastV6 = new NodeNet.BlockList();
globalUnicastV6.addSubnet("2000::", 3, "ipv6");
const notGlobalV6 = new NodeNet.BlockList();
for (const [network, prefix] of [
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["3fff::", 20],
] as const) {
  notGlobalV6.addSubnet(network, prefix, "ipv6");
}

export const isGloballyRoutableIp = (address: string): boolean => {
  const family = NodeNet.isIP(address);
  if (family === 4) return !notGlobalV4.check(address, "ipv4");
  return (
    family === 6 && globalUnicastV6.check(address, "ipv6") && !notGlobalV6.check(address, "ipv6")
  );
};

export interface DnsLookupResult {
  readonly address: string;
  readonly family: number | string;
}

export type DnsLookup = (
  hostname: string,
) => Promise<ReadonlyArray<DnsLookupResult>> | ReadonlyArray<DnsLookupResult>;

const defaultDnsLookup: DnsLookup = (hostname) =>
  new Promise((resolve, reject) => {
    NodeDns.lookup(hostname, { all: true }, (error, addresses) => {
      if (error !== null) reject(error);
      else resolve(addresses);
    });
  });

const resolveHost = async (
  lookup: DnsLookup,
  hostname: string,
): Promise<ReadonlyArray<DnsLookupResult>> => await lookup(hostname);

const hostOf = (url: URL): string => stripIpv6Brackets(url.hostname).toLowerCase();

function stripIpv6Brackets(hostname: string): string {
  return hostname.replace(/^\[(.*)\]$/, "$1");
}

const isPrivateHostname = (hostname: string): boolean => {
  const host = hostname.replace(/\.+$/, "").toLowerCase();
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "local" ||
    host.endsWith(".local") ||
    host === "internal" ||
    host.endsWith(".internal")
  );
};

export interface DestinationUrlOptions {
  readonly allowPrivateNetwork?: boolean;
  readonly allowHttpOnPrivate?: boolean;
  readonly dnsLookup?: DnsLookup;
}

export const validateDestinationUrl = Effect.fn("BotConnectionNetwork.validateDestinationUrl")(
  function* (rawUrl: string, options: DestinationUrlOptions = {}) {
    const url = yield* Effect.try({
      try: () => new URL(rawUrl),
      catch: (cause) =>
        networkError("INVALID_URL", `Destination URL is not valid: ${describeCause(cause)}`, cause),
    });
    if (url.username !== "" || url.password !== "") {
      return yield* networkError(
        "USERINFO_NOT_ALLOWED",
        "Destination URL must not include credentials.",
      );
    }
    const allowPrivate = options.allowPrivateNetwork === true;
    if (url.protocol === "http:") {
      if (!(allowPrivate && options.allowHttpOnPrivate === true)) {
        return yield* networkError("HTTP_NOT_ALLOWED", "Plain http destinations are not allowed.");
      }
    } else if (url.protocol !== "https:") {
      return yield* networkError(
        "PROTOCOL_NOT_ALLOWED",
        `URL scheme ${url.protocol} is not allowed.`,
      );
    }
    const host = hostOf(url);
    if (host === "") {
      return yield* networkError("INVALID_URL", "Destination URL must include a host.");
    }
    if (allowPrivate) return url;
    if (isPrivateHostname(host)) {
      return yield* networkError(
        "PRIVATE_HOSTNAME_BLOCKED",
        `Destination host ${host} is not allowed.`,
      );
    }
    if (NodeNet.isIP(host) !== 0) {
      if (!isGloballyRoutableIp(host)) {
        return yield* networkError(
          "ADDRESS_NOT_ALLOWED",
          `Destination address ${host} is not publicly routable.`,
        );
      }
      return url;
    }
    const lookup = options.dnsLookup ?? defaultDnsLookup;
    const resolved = yield* Effect.tryPromise({
      try: () => resolveHost(lookup, host),
      catch: (cause) =>
        networkError(
          "DNS_RESOLUTION_FAILED",
          `Destination host ${host} could not be resolved.`,
          cause,
        ),
    }).pipe(Effect.timeoutOption(Duration.seconds(5)));
    return yield* Option.match(resolved, {
      onNone: () =>
        Effect.fail(
          networkError(
            "DNS_RESOLUTION_FAILED",
            `Destination host ${host} could not be resolved in time.`,
          ),
        ),
      onSome: (addresses) => {
        if (addresses.length === 0) {
          return Effect.fail(
            networkError(
              "DNS_RESOLUTION_FAILED",
              `Destination host ${host} did not resolve to an address.`,
            ),
          );
        }
        if (!addresses.every((entry) => isGloballyRoutableIp(entry.address))) {
          return Effect.fail(
            networkError(
              "ADDRESS_NOT_ALLOWED",
              `Destination host ${host} resolves to an address that is not publicly routable.`,
            ),
          );
        }
        return Effect.succeed(url);
      },
    });
  },
);

const HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const HEADER_VALUE_FORBIDDEN_PATTERN = /[\u0000-\u0008\u000A-\u001F\u007F]/;
const FORBIDDEN_HEADERS = new Set([
  "host",
  "content-length",
  "transfer-encoding",
  "connection",
  "keep-alive",
  "upgrade",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "cookie",
  "forwarded",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
]);

const setRecordValue = (record: Record<string, string>, name: string, value: string): void => {
  Object.defineProperty(record, name, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
};

export interface HeaderSanitizationOptions {
  readonly allowAuthorization?: boolean;
}

export const sanitizeHeaders = Effect.fn("BotConnectionNetwork.sanitizeHeaders")(function* (
  headers: Readonly<Record<string, string>> | undefined,
  options: HeaderSanitizationOptions = {},
) {
  const sanitized: Record<string, string> = {};
  const seen = new Set<string>();
  for (const [name, value] of Object.entries(headers ?? {})) {
    if (!HEADER_NAME_PATTERN.test(name) || HEADER_VALUE_FORBIDDEN_PATTERN.test(value)) {
      return yield* networkError("INVALID_HEADER", `Header ${name} is not valid.`);
    }
    const lower = name.toLowerCase();
    if (seen.has(lower)) {
      return yield* networkError("INVALID_HEADER", `Header ${name} is specified more than once.`);
    }
    seen.add(lower);
    if (FORBIDDEN_HEADERS.has(lower)) {
      return yield* networkError("FORBIDDEN_HEADER", `Header ${name} is not allowed.`);
    }
    if (lower === "authorization" && options.allowAuthorization !== true) {
      return yield* networkError(
        "AUTHORIZATION_HEADER_NOT_ALLOWED",
        "Authorization header requires explicit permission.",
      );
    }
    setRecordValue(sanitized, name, value);
  }
  return sanitized;
});

export interface SafeHttpRequest {
  readonly url: string;
  readonly method?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string | Uint8Array;
  readonly timeoutMs?: number;
  readonly maxRequestBytes?: number;
  readonly maxResponseBytes?: number;
  readonly allowPrivateNetwork?: boolean;
  readonly allowHttpOnPrivate?: boolean;
  readonly allowAuthorization?: boolean;
  readonly dnsLookup?: DnsLookup;
}

export interface SafeHttpResponse {
  readonly status: number;
  readonly statusText: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array;
  readonly bodyText: string;
  readonly url: string;
}

export interface SafeHttpStreamResponse {
  readonly status: number;
  readonly statusText: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly url: string;
  readonly body: Stream.Stream<Uint8Array, BotConnectionNetworkError>;
  readonly close: Effect.Effect<void>;
}

export interface BotSafeHttpClientConfig {
  readonly maxRequestBytes?: number;
  readonly maxResponseBytes?: number;
  readonly timeoutMs?: number;
  readonly maxConcurrentRequests?: number;
}

export interface BotSafeHttpClientShape {
  readonly request: (
    input: SafeHttpRequest,
  ) => Effect.Effect<SafeHttpResponse, BotConnectionNetworkError>;
  readonly requestStream: (
    input: SafeHttpRequest,
  ) => Effect.Effect<SafeHttpStreamResponse, BotConnectionNetworkError>;
}

export class BotSafeHttpClient extends Context.Service<BotSafeHttpClient, BotSafeHttpClientShape>()(
  "@t3tools/tasks-server/botConnections/BotConnectionNetwork/BotSafeHttpClient",
) {}

export const DEFAULT_MAX_REQUEST_BYTES = 1024 * 1024;
export const DEFAULT_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
export const DEFAULT_TIMEOUT_MS = 15_000;
export const MAX_TIMEOUT_MS = 60_000;
export const DEFAULT_MAX_CONCURRENT_REQUESTS = 16;

const positiveLimit = (value: number | undefined, fallback: number): number =>
  typeof value === "number" && Number.isFinite(value) && value >= 1 ? Math.floor(value) : fallback;

const resolveTimeoutMs = (value: number | undefined, fallback: number): number => {
  const requested =
    typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
  return Math.max(1, Math.min(Math.floor(requested), MAX_TIMEOUT_MS));
};

const METHOD_PATTERN = /^[A-Z][A-Z0-9-]*$/;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

interface NetworkDefaults {
  readonly timeoutMs: number;
  readonly maxRequestBytes: number;
  readonly maxResponseBytes: number;
}

interface PreparedRequest {
  readonly url: URL;
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body: Uint8Array | undefined;
  readonly timeoutMs: number;
  readonly maxResponseBytes: number;
  readonly allowPrivateNetwork: boolean;
  readonly dnsLookup: DnsLookup;
}

const prepareRequest = Effect.fn("BotConnectionNetwork.prepareRequest")(function* (
  input: SafeHttpRequest,
  defaults: NetworkDefaults,
) {
  const url = yield* validateDestinationUrl(input.url, {
    ...(input.allowPrivateNetwork === undefined
      ? {}
      : { allowPrivateNetwork: input.allowPrivateNetwork }),
    ...(input.allowHttpOnPrivate === undefined
      ? {}
      : { allowHttpOnPrivate: input.allowHttpOnPrivate }),
    ...(input.dnsLookup === undefined ? {} : { dnsLookup: input.dnsLookup }),
  });
  const method = (input.method ?? "GET").toUpperCase();
  if (!METHOD_PATTERN.test(method)) {
    return yield* networkError("INVALID_REQUEST", `HTTP method "${method}" is not valid.`);
  }
  const headers = yield* sanitizeHeaders(input.headers, {
    allowAuthorization: input.allowAuthorization === true,
  });
  const maxRequestBytes = positiveLimit(input.maxRequestBytes, defaults.maxRequestBytes);
  const maxResponseBytes = positiveLimit(input.maxResponseBytes, defaults.maxResponseBytes);
  const timeoutMs = resolveTimeoutMs(input.timeoutMs, defaults.timeoutMs);
  let body: Uint8Array | undefined;
  if (input.body !== undefined) {
    body = typeof input.body === "string" ? textEncoder.encode(input.body) : input.body;
    if (body.byteLength > maxRequestBytes) {
      return yield* networkError(
        "REQUEST_BODY_TOO_LARGE",
        `Request body exceeds the ${maxRequestBytes} byte limit.`,
      );
    }
    setRecordValue(headers, "Content-Length", String(body.byteLength));
  }
  const prepared: PreparedRequest = {
    url,
    method,
    headers,
    body,
    timeoutMs,
    maxResponseBytes,
    allowPrivateNetwork: input.allowPrivateNetwork === true,
    dnsLookup: input.dnsLookup ?? defaultDnsLookup,
  };
  return prepared;
});

interface TaggedLookupError extends NodeJS.ErrnoException {
  botConnectionNetworkCode?: string;
}

const lookupError = (
  code: "ADDRESS_NOT_ALLOWED" | "DNS_RESOLUTION_FAILED",
  message: string,
  cause?: unknown,
): NodeJS.ErrnoException =>
  Object.assign(new Error(message), {
    ...(cause === undefined ? {} : { cause }),
    code: code === "ADDRESS_NOT_ALLOWED" ? "ECONNREFUSED" : "ENOTFOUND",
    botConnectionNetworkCode: code,
  });

const normalizeFamily = (entry: DnsLookupResult): number => {
  if (typeof entry.family === "number" && entry.family !== 0) return entry.family;
  return NodeNet.isIP(entry.address);
};

// The connect-time lookup resolves and validates in one step, so a name that passed
// preflight validation cannot be rebound to a private address before the socket opens.
const makeLookup = (dnsLookup: DnsLookup, allowPrivateNetwork: boolean): NodeNet.LookupFunction => {
  const guarded = !allowPrivateNetwork;
  return (hostname, options, callback) => {
    const literal = NodeNet.isIP(hostname);
    if (literal !== 0) {
      if (guarded && !isGloballyRoutableIp(hostname)) {
        callback(lookupError("ADDRESS_NOT_ALLOWED", `${hostname} is not a public address`), "");
        return;
      }
      if (options.all === true) callback(null, [{ address: hostname, family: literal }]);
      else callback(null, hostname, literal);
      return;
    }
    resolveHost(dnsLookup, hostname).then(
      (addresses) => {
        if (addresses.length === 0) {
          callback(
            lookupError("DNS_RESOLUTION_FAILED", `${hostname} did not resolve to an address`),
            "",
          );
          return;
        }
        if (guarded && !addresses.every((entry) => isGloballyRoutableIp(entry.address))) {
          callback(
            lookupError("ADDRESS_NOT_ALLOWED", `${hostname} resolved to a non-public address`),
            "",
          );
          return;
        }
        if (options.all === true) {
          callback(
            null,
            addresses.map((entry) => ({
              address: entry.address,
              family: normalizeFamily(entry),
            })),
          );
          return;
        }
        const first = addresses[0]!;
        callback(null, first.address, normalizeFamily(first));
      },
      (cause: unknown) => {
        callback(
          lookupError("DNS_RESOLUTION_FAILED", `${hostname} could not be resolved`, cause),
          "",
        );
      },
    );
  };
};

const flattenHeaders = (headers: NodeHttp.IncomingHttpHeaders): Record<string, string> => {
  const flattened: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    setRecordValue(flattened, name.toLowerCase(), Array.isArray(value) ? value.join(", ") : value);
  }
  return flattened;
};

const parseContentLength = (
  value: string | ReadonlyArray<string> | undefined,
): number | undefined => {
  const raw = Array.isArray(value) ? value[0] : value;
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
};

interface ResponseErrorState {
  error: unknown;
}

interface OpenedNodeResponse {
  readonly url: string;
  readonly status: number;
  readonly statusText: string;
  readonly headers: Record<string, string>;
  readonly response: NodeHttp.IncomingMessage;
  readonly errorState: ResponseErrorState;
  readonly abort: () => void;
}

const openNodeRequest = (
  prepared: PreparedRequest,
): Effect.Effect<OpenedNodeResponse, BotConnectionNetworkError> =>
  Effect.callback<OpenedNodeResponse, BotConnectionNetworkError>((resume) => {
    const { url } = prepared;
    const isHttps = url.protocol === "https:";
    const hostname = stripIpv6Brackets(url.hostname);
    const port = url.port === "" ? (isHttps ? 443 : 80) : Number(url.port);
    const errorState: ResponseErrorState = { error: undefined };
    let settled = false;
    let response: NodeHttp.IncomingMessage | undefined;
    let request: NodeHttp.ClientRequest | undefined;

    const abort = () => {
      response?.destroy();
      request?.destroy();
    };

    const failBeforeResponse = (error: BotConnectionNetworkError) => {
      if (settled) return;
      settled = true;
      abort();
      resume(Effect.fail(error));
    };

    const mapRequestError = (cause: unknown): BotConnectionNetworkError => {
      const marker =
        typeof cause === "object" && cause !== null && "botConnectionNetworkCode" in cause
          ? (cause as TaggedLookupError).botConnectionNetworkCode
          : undefined;
      if (marker === "ADDRESS_NOT_ALLOWED") {
        return networkError(
          "ADDRESS_NOT_ALLOWED",
          `Destination host ${hostname} resolved to an address that is not publicly routable.`,
          cause,
        );
      }
      if (marker === "DNS_RESOLUTION_FAILED") {
        return networkError(
          "DNS_RESOLUTION_FAILED",
          `Destination host ${hostname} could not be resolved.`,
          cause,
        );
      }
      return networkError(
        "REQUEST_FAILED",
        `Request to ${url.origin} failed: ${describeCause(cause)}`,
        cause,
      );
    };

    const onRequestError = (cause: Error) => {
      if (settled) {
        if (errorState.error === undefined) errorState.error = cause;
        return;
      }
      failBeforeResponse(mapRequestError(cause));
    };

    const onResponse = (res: NodeHttp.IncomingMessage) => {
      if (settled) {
        res.destroy();
        return;
      }
      response = res;
      res.on("error", (cause) => {
        if (errorState.error === undefined) errorState.error = cause;
      });
      res.on("aborted", () => {
        if (errorState.error === undefined) {
          errorState.error = new Error("The response was aborted.");
        }
      });
      res.on("close", () => {
        if (!res.complete && errorState.error === undefined) {
          errorState.error = new Error("The response closed before completion.");
        }
      });
      const status = res.statusCode ?? 0;
      if (status >= 300 && status < 400) {
        failBeforeResponse(
          networkError("REDIRECT_BLOCKED", `Redirect from ${url.origin} was blocked.`),
        );
        return;
      }
      const declared = parseContentLength(res.headers["content-length"]);
      if (declared !== undefined && declared > prepared.maxResponseBytes) {
        failBeforeResponse(
          networkError(
            "RESPONSE_BODY_TOO_LARGE",
            `Response body exceeds the ${prepared.maxResponseBytes} byte limit.`,
          ),
        );
        return;
      }
      settled = true;
      resume(
        Effect.succeed({
          url: url.toString(),
          status,
          statusText: res.statusMessage ?? "",
          headers: flattenHeaders(res.headers),
          response: res,
          errorState,
          abort,
        }),
      );
    };

    const options: NodeHttps.RequestOptions = {
      agent: false,
      hostname,
      port,
      path: `${url.pathname}${url.search}`,
      method: prepared.method,
      headers: prepared.headers,
      lookup: makeLookup(prepared.dnsLookup, prepared.allowPrivateNetwork),
    };

    try {
      request = isHttps ? NodeHttps.request(options) : NodeHttp.request(options);
    } catch (cause) {
      failBeforeResponse(
        networkError(
          "REQUEST_FAILED",
          `Request to ${url.origin} could not be created: ${describeCause(cause)}`,
          cause,
        ),
      );
      return;
    }

    request.on("error", onRequestError);
    request.on("response", onResponse);
    if (prepared.body === undefined) request.end();
    else request.end(prepared.body);

    return Effect.sync(() => {
      if (!settled) {
        settled = true;
        abort();
      }
    });
  });

const readResponseBody = (
  opened: OpenedNodeResponse,
  maxResponseBytes: number,
): Effect.Effect<Uint8Array, BotConnectionNetworkError> =>
  Effect.callback<Uint8Array, BotConnectionNetworkError>((resume) => {
    const { response } = opened;
    const chunks: Array<Buffer> = [];
    let total = 0;
    let settled = false;

    const detach = () => {
      response.off("data", onData);
      response.off("end", onEnd);
      response.off("error", onError);
      response.off("aborted", onAborted);
      response.off("close", onClose);
    };

    const finish = (effect: Effect.Effect<Uint8Array, BotConnectionNetworkError>) => {
      if (settled) return;
      settled = true;
      detach();
      resume(effect);
    };

    const failWith = (error: BotConnectionNetworkError) => {
      if (settled) return;
      settled = true;
      detach();
      opened.abort();
      resume(Effect.fail(error));
    };

    const onData = (chunk: Buffer) => {
      total += chunk.byteLength;
      if (total > maxResponseBytes) {
        failWith(
          networkError(
            "RESPONSE_BODY_TOO_LARGE",
            `Response body exceeds the ${maxResponseBytes} byte limit.`,
          ),
        );
        return;
      }
      chunks.push(chunk);
    };

    const onEnd = () => {
      if (opened.errorState.error !== undefined) {
        finish(
          Effect.fail(
            networkError(
              "REQUEST_FAILED",
              `Reading the response failed: ${describeCause(opened.errorState.error)}`,
              opened.errorState.error,
            ),
          ),
        );
        return;
      }
      if (!response.complete) {
        finish(
          Effect.fail(
            networkError("REQUEST_FAILED", "The response ended before it was completed."),
          ),
        );
        return;
      }
      finish(Effect.succeed(Buffer.concat(chunks)));
    };

    const onError = (cause: Error) => {
      failWith(
        networkError(
          "REQUEST_FAILED",
          `Reading the response failed: ${describeCause(cause)}`,
          cause,
        ),
      );
    };

    const onAborted = () => {
      failWith(networkError("REQUEST_FAILED", "The response was aborted."));
    };

    const onClose = () => {
      if (response.complete) return;
      failWith(networkError("REQUEST_FAILED", "The response closed before completion."));
    };

    response.on("data", onData);
    response.once("end", onEnd);
    response.on("error", onError);
    response.once("aborted", onAborted);
    response.once("close", onClose);

    return Effect.sync(() => {
      if (!settled) {
        settled = true;
        detach();
        opened.abort();
      }
    });
  });

export const makeBotSafeHttpClient = (
  config: BotSafeHttpClientConfig = {},
): BotSafeHttpClient["Service"] => {
  const defaults: NetworkDefaults = {
    timeoutMs: resolveTimeoutMs(config.timeoutMs, DEFAULT_TIMEOUT_MS),
    maxRequestBytes: positiveLimit(config.maxRequestBytes, DEFAULT_MAX_REQUEST_BYTES),
    maxResponseBytes: positiveLimit(config.maxResponseBytes, DEFAULT_MAX_RESPONSE_BYTES),
  };
  const semaphore = Semaphore.makeUnsafe(
    positiveLimit(config.maxConcurrentRequests, DEFAULT_MAX_CONCURRENT_REQUESTS),
  );

  const request: BotSafeHttpClientShape["request"] = Effect.fn("BotSafeHttpClient.request")(
    function* (input) {
      const prepared = yield* prepareRequest(input, defaults);
      const result = yield* semaphore.withPermit(
        Effect.gen(function* () {
          const opened = yield* openNodeRequest(prepared);
          return yield* Effect.gen(function* () {
            const body = yield* readResponseBody(opened, prepared.maxResponseBytes);
            return { opened, body };
          }).pipe(Effect.ensuring(Effect.sync(() => opened.abort())));
        }).pipe(Effect.timeoutOption(Duration.millis(prepared.timeoutMs))),
      );
      return yield* Option.match(result, {
        onNone: () =>
          Effect.fail(
            networkError(
              "REQUEST_TIMEOUT",
              `Request to ${prepared.url.origin} timed out after ${prepared.timeoutMs} ms.`,
            ),
          ),
        onSome: ({ opened, body }) =>
          Effect.succeed({
            status: opened.status,
            statusText: opened.statusText,
            headers: opened.headers,
            body,
            bodyText: textDecoder.decode(body),
            url: opened.url,
          } satisfies SafeHttpResponse),
      });
    },
  );

  const requestStream: BotSafeHttpClientShape["requestStream"] = Effect.fn(
    "BotSafeHttpClient.requestStream",
  )(function* (input) {
    const prepared = yield* prepareRequest(input, defaults);
    yield* semaphore.take(1);
    let permitReleased = false;
    const releasePermit = Effect.suspend(() => {
      if (permitReleased) return Effect.void;
      permitReleased = true;
      return semaphore.release(1).pipe(Effect.asVoid);
    });

    const openedOption = yield* openNodeRequest(prepared).pipe(
      Effect.timeoutOption(Duration.millis(prepared.timeoutMs)),
      Effect.onError(() => releasePermit),
    );
    if (Option.isNone(openedOption)) {
      yield* releasePermit;
      return yield* networkError(
        "REQUEST_TIMEOUT",
        `Request to ${prepared.url.origin} timed out after ${prepared.timeoutMs} ms.`,
      );
    }
    const opened = openedOption.value;

    let finalized = false;
    const finalize = Effect.suspend(() => {
      if (finalized) return Effect.void;
      finalized = true;
      return Effect.sync(() => opened.abort()).pipe(Effect.andThen(releasePermit));
    });

    const maxResponseBytes = prepared.maxResponseBytes;
    const { response, errorState } = opened;
    const body = Stream.fromAsyncIterable(
      (async function* () {
        let total = 0;
        try {
          for await (const raw of response) {
            const chunk = raw instanceof Uint8Array ? raw : Buffer.from(String(raw));
            total += chunk.byteLength;
            if (total > maxResponseBytes) {
              throw networkError(
                "RESPONSE_BODY_TOO_LARGE",
                `Response body exceeds the ${maxResponseBytes} byte limit.`,
              );
            }
            yield chunk;
          }
        } catch (cause) {
          if (isBotConnectionNetworkError(cause)) throw cause;
          throw networkError(
            "RESPONSE_STREAM_FAILED",
            `Reading the response stream failed: ${describeCause(cause)}`,
            cause,
          );
        }
        if (errorState.error !== undefined) {
          throw networkError(
            "RESPONSE_STREAM_FAILED",
            `Reading the response stream failed: ${describeCause(errorState.error)}`,
            errorState.error,
          );
        }
        if (!response.complete) {
          throw networkError(
            "RESPONSE_STREAM_FAILED",
            "The response stream ended before completion.",
          );
        }
      })(),
      (cause) =>
        isBotConnectionNetworkError(cause)
          ? cause
          : networkError(
              "RESPONSE_STREAM_FAILED",
              `Reading the response stream failed: ${describeCause(cause)}`,
              cause,
            ),
    ).pipe(Stream.ensuring(finalize));

    return {
      status: opened.status,
      statusText: opened.statusText,
      headers: opened.headers,
      url: opened.url,
      body,
      close: finalize,
    } satisfies SafeHttpStreamResponse;
  });

  return { request, requestStream };
};

export const BotSafeHttpClientLive = Layer.succeed(BotSafeHttpClient, makeBotSafeHttpClient());
