// oxlint-disable effecttsgo/node-builtin-import -- The relay's loopback listener is a Node HTTP boundary.
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeStream from "node:stream";

export interface HttpFrontSettings {
  /** The origin clients use, such as `https://relay.example.com`. */
  readonly publicOrigin: string;
  /**
   * Reverse proxies between the client and this listener that append to `X-Forwarded-For`.
   * 0 means clients connect directly and the header is ignored.
   */
  readonly trustedProxyHops: number;
  readonly maxBodyBytes: number;
  /** Answer 404 for the API description pages (`/`, `/docs`, `/openapi.json`). */
  readonly hideApiDocs?: boolean;
  /**
   * Requests with rejected credentials one address may send per minute. Past that, its requests
   * that carry credentials get 429 until the minute ends. 0 or absent turns the limit off.
   */
  readonly authFailuresPerMinute?: number;
}

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-connection",
  "transfer-encoding",
  "upgrade",
  "te",
  "trailer",
  "host",
]);
// Anything a client could set to claim another address, host or scheme.
const UNTRUSTED_PREFIXES = ["cf-", "x-forwarded-", "x-real-", "x-client-", "true-client-"];
const UNTRUSTED_NAMES = new Set(["forwarded", "via", "x-original-url", "x-rewrite-url"]);

const isLoopback = (address: string | undefined) =>
  address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";

const normalizeAddress = (address: string) => {
  const trimmed = address.trim().replace(/^\[(.*)\]$/u, "$1");
  const unmapped = trimmed.startsWith("::ffff:") ? trimmed.slice(7) : trimmed;
  return NodeNet.isIP(unmapped) === 0 ? null : unmapped;
};

/**
 * The caller's address for per-address rate limits. The socket peer is the only thing known
 * for certain. Behind our own proxy the peer is loopback, and the proxy appended the address it
 * saw to `X-Forwarded-For`: the entry `trustedProxyHops` from the right is the one a client
 * cannot forge, since everything left of it came from the client.
 */
export const resolveClientAddress = (input: {
  readonly peerAddress: string | undefined;
  readonly forwardedFor: string | undefined;
  readonly trustedProxyHops: number;
}): string => {
  const peer = normalizeAddress(input.peerAddress ?? "") ?? "unknown";
  if (input.trustedProxyHops < 1 || !isLoopback(input.peerAddress)) return peer;
  const entries = (input.forwardedFor ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  const candidate = entries[entries.length - input.trustedProxyHops];
  return (candidate === undefined ? null : normalizeAddress(candidate)) ?? peer;
};

/**
 * Builds the request the relay sees. Its URL comes from the configured public origin, never
 * from `Host` or forwarding headers, because DPoP proofs are bound to that URL. The relay reads
 * the caller's address from `cf-connecting-ip`, as it does behind Cloudflare, so that header is
 * dropped from the client's request and set from `resolveClientAddress`.
 */
export const toRelayRequest = (
  incoming: {
    readonly method: string | undefined;
    readonly url: string | undefined;
    readonly rawHeaders: ReadonlyArray<string>;
    readonly peerAddress: string | undefined;
  },
  body: ReadableStream<Uint8Array> | undefined,
  settings: HttpFrontSettings,
): Request | null => {
  const target = incoming.url ?? "";
  // Origin-form only: an absolute-form target would name its own host.
  if (!target.startsWith("/")) return null;
  const publicUrl = new URL(settings.publicOrigin);
  const headers = new Headers();
  let forwardedFor: string | undefined;
  for (let index = 0; index + 1 < incoming.rawHeaders.length; index += 2) {
    const name = incoming.rawHeaders[index]!.toLowerCase();
    const value = incoming.rawHeaders[index + 1]!;
    if (name === "x-forwarded-for") {
      forwardedFor = forwardedFor === undefined ? value : `${forwardedFor}, ${value}`;
    }
    if (
      HOP_BY_HOP.has(name) ||
      UNTRUSTED_NAMES.has(name) ||
      UNTRUSTED_PREFIXES.some((prefix) => name.startsWith(prefix))
    ) {
      continue;
    }
    try {
      headers.append(name, value);
    } catch {
      return null;
    }
  }
  headers.set("host", publicUrl.host);
  headers.set(
    "cf-connecting-ip",
    resolveClientAddress({
      peerAddress: incoming.peerAddress,
      forwardedFor,
      trustedProxyHops: settings.trustedProxyHops,
    }),
  );
  const method = (incoming.method ?? "GET").toUpperCase();
  const hasBody = body !== undefined && method !== "GET" && method !== "HEAD";
  // Appended, not resolved: a target such as `//host/path` must stay a path of the public origin.
  const url = new URL(`${publicUrl.origin}${target}`);
  if (url.origin !== publicUrl.origin) return null;
  return new Request(url, {
    method,
    headers,
    ...(hasBody ? { body, duplex: "half" } : {}),
  } as RequestInit);
};

export interface HttpFrontAccess {
  readonly method: string;
  readonly path: string;
  readonly status: number;
  readonly durationMs: number;
}

/** Whether a request target names one of the relay's API description pages, however it is spelled. */
export const isApiDocsPath = (target: string): boolean => {
  const raw = target.split(/[?#]/u)[0] ?? "";
  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    // Not valid percent-encoding: no route matches it, so the plain text is compared.
  }
  const path = decoded
    .replaceAll("\\", "/")
    .replaceAll(/\/+/gu, "/")
    .replace(/\/$/u, "")
    .toLowerCase();
  return path === "" || path === "/docs" || path.startsWith("/docs/") || path === "/openapi.json";
};

// A /64 is one customer line, so one caller cannot spread its failures over its own addresses.
const addressGroup = (address: string) => {
  if (NodeNet.isIP(address) !== 6) return address;
  const [head = "", tail] = address.split("::");
  const left = head === "" ? [] : head.split(":");
  if (tail === undefined) return left.slice(0, 4).join(":");
  const right = tail === "" ? [] : tail.split(":");
  const zeros = new Array<string>(Math.max(8 - left.length - right.length, 0)).fill("0");
  return [...left, ...zeros, ...right].slice(0, 4).join(":");
};

const MAX_TRACKED_ADDRESSES = 50_000;

/** Counts rejected credentials per address in fixed windows. `now` is in milliseconds. */
export const makeAuthFailureLimiter = (
  limit: number,
  periodMs: number,
  now: () => number = () => performance.now(),
) => {
  const windows = new Map<string, { readonly startedAt: number; count: number }>();
  const current = (key: string) => {
    const window = windows.get(key);
    if (window === undefined) return undefined;
    if (now() - window.startedAt < periodMs) return window;
    windows.delete(key);
    return undefined;
  };
  return {
    /** Seconds until the address may send credentials again, or 0 when it is not blocked. */
    blockedForSeconds: (address: string): number => {
      if (limit < 1) return 0;
      const window = current(addressGroup(address));
      if (window === undefined || window.count < limit) return 0;
      return Math.max(Math.ceil((window.startedAt + periodMs - now()) / 1_000), 1);
    },
    recordFailure: (address: string): void => {
      if (limit < 1) return;
      const key = addressGroup(address);
      const window = current(key);
      if (window !== undefined) {
        window.count += 1;
        return;
      }
      // Past the cap the oldest window goes, so a flood of addresses cannot grow memory.
      if (windows.size >= MAX_TRACKED_ADDRESSES) {
        const oldest = windows.keys().next();
        if (!oldest.done) windows.delete(oldest.value);
      }
      windows.set(key, { startedAt: now(), count: 1 });
    },
  };
};

const AUTH_FAILURE_PERIOD_MS = 60_000;

/**
 * The request body as a web stream that fails past `maxBytes`. A chunked body declares no
 * length, so the bytes are counted as they arrive and `onOverflow` answers the client.
 */
const readBody = (incoming: NodeHttp.IncomingMessage, maxBytes: number, onOverflow: () => void) => {
  let total = 0;
  const limiter = new NodeStream.Transform({
    transform(chunk: Buffer, _encoding, callback) {
      total += chunk.length;
      if (total > maxBytes) {
        onOverflow();
        callback(new Error("Request body is too large."));
      } else {
        callback(null, chunk);
      }
    },
  });
  incoming.pipe(limiter);
  // `pipe` does not pass on a dropped connection: without this a reader would wait for more.
  incoming.once("close", () => {
    if (!incoming.complete) limiter.destroy(new Error("The request ended early."));
  });
  return {
    stream: NodeStream.Readable.toWeb(limiter) as ReadableStream<Uint8Array>,
    /** Reads what the relay left unread, within the same limit, so the connection can be reused. */
    discardRest: () => {
      if (incoming.complete || incoming.destroyed) return;
      incoming.unpipe(limiter);
      limiter.destroy();
      incoming.on("data", (chunk: Buffer) => {
        total += chunk.length;
        if (total > maxBytes) incoming.destroy();
      });
      incoming.resume();
    },
  };
};

/** A Node HTTP server that hands each request to the relay's web handler. */
export const createServer = (
  handler: (request: Request) => Promise<Response>,
  settings: HttpFrontSettings,
  onAccess?: (access: HttpFrontAccess) => void,
) => {
  const authFailures = makeAuthFailureLimiter(
    settings.authFailuresPerMinute ?? 0,
    AUTH_FAILURE_PERIOD_MS,
  );
  return NodeHttp.createServer(
    { requestTimeout: 60_000, headersTimeout: 15_000 },
    (incoming, outgoing) => {
      const startedAt = performance.now();
      const path = (incoming.url ?? "").split("?")[0] ?? "";
      let finished = false;
      const finish = (status: number) => {
        if (finished) return;
        finished = true;
        onAccess?.({
          method: incoming.method ?? "GET",
          path,
          status,
          durationMs: Math.round(performance.now() - startedAt),
        });
      };
      const refuse = (status: number, headers: NodeHttp.OutgoingHttpHeaders = {}) => {
        if (outgoing.headersSent) return;
        outgoing.writeHead(status, headers).end();
        finish(status);
      };

      if (settings.hideApiDocs === true && isApiDocsPath(incoming.url ?? "")) {
        refuse(404);
        return;
      }
      const declared = Number(incoming.headers["content-length"] ?? "0");
      if (Number.isFinite(declared) && declared > settings.maxBodyBytes) {
        refuse(413, { connection: "close" });
        return;
      }
      const address = resolveClientAddress({
        peerAddress: incoming.socket.remoteAddress,
        forwardedFor: [incoming.headers["x-forwarded-for"]].flat().join(", ") || undefined,
        trustedProxyHops: settings.trustedProxyHops,
      });
      // Only requests that carry credentials can make the relay ask the identity provider.
      const carriesCredentials = incoming.headers.authorization !== undefined;
      const blockedFor = carriesCredentials ? authFailures.blockedForSeconds(address) : 0;
      if (blockedFor > 0) {
        refuse(429, { "retry-after": String(blockedFor) });
        return;
      }

      const method = (incoming.method ?? "GET").toUpperCase();
      const body =
        method === "GET" || method === "HEAD"
          ? undefined
          : readBody(incoming, settings.maxBodyBytes, () => refuse(413, { connection: "close" }));
      const request = toRelayRequest(
        {
          method: incoming.method,
          url: incoming.url,
          rawHeaders: incoming.rawHeaders,
          peerAddress: incoming.socket.remoteAddress,
        },
        body?.stream,
        settings,
      );
      if (request === null) {
        refuse(400);
        body?.discardRest();
        return;
      }
      handler(request)
        .then(
          async (response) => {
            // Already answered 413: the relay's own reply to the cut-off body is dropped.
            if (outgoing.headersSent) return;
            const headers: Record<string, string | Array<string>> = {};
            response.headers.forEach((value, name) => {
              if (name !== "set-cookie") headers[name] = value;
            });
            const cookies = response.headers.getSetCookie();
            if (cookies.length > 0) headers["set-cookie"] = cookies;
            outgoing.writeHead(response.status, headers);
            if (response.body === null) {
              outgoing.end();
            } else {
              await NodeStream.promises.pipeline(
                NodeStream.Readable.fromWeb(response.body as never),
                outgoing,
              );
            }
            finish(response.status);
            if (response.status === 401 && carriesCredentials) authFailures.recordFailure(address);
            body?.discardRest();
          },
          () => {
            if (!outgoing.headersSent) outgoing.writeHead(500);
            if (!outgoing.writableEnded) outgoing.end();
            finish(500);
          },
        )
        .catch(() => {
          outgoing.destroy();
        });
    },
  );
};
