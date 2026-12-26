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

const limitBody = (stream: NodeStream.Readable, maxBytes: number) => {
  let total = 0;
  return NodeStream.Readable.toWeb(
    stream.pipe(
      new NodeStream.Transform({
        transform(chunk: Buffer, _encoding, callback) {
          total += chunk.length;
          if (total > maxBytes) callback(new Error("Request body is too large."));
          else callback(null, chunk);
        },
      }),
    ),
  ) as ReadableStream<Uint8Array>;
};

/** A Node HTTP server that hands each request to the relay's web handler. */
export const createServer = (
  handler: (request: Request) => Promise<Response>,
  settings: HttpFrontSettings,
  onAccess?: (access: HttpFrontAccess) => void,
) =>
  NodeHttp.createServer(
    { requestTimeout: 60_000, headersTimeout: 15_000 },
    (incoming, outgoing) => {
      const startedAt = performance.now();
      const path = (incoming.url ?? "").split("?")[0] ?? "";
      const finish = (status: number) =>
        onAccess?.({
          method: incoming.method ?? "GET",
          path,
          status,
          durationMs: Math.round(performance.now() - startedAt),
        });
      const declared = Number(incoming.headers["content-length"] ?? "0");
      if (Number.isFinite(declared) && declared > settings.maxBodyBytes) {
        outgoing.writeHead(413).end();
        finish(413);
        return;
      }
      const request = toRelayRequest(
        {
          method: incoming.method,
          url: incoming.url,
          rawHeaders: incoming.rawHeaders,
          peerAddress: incoming.socket.remoteAddress,
        },
        limitBody(incoming, settings.maxBodyBytes),
        settings,
      );
      if (request === null) {
        outgoing.writeHead(400).end();
        finish(400);
        return;
      }
      handler(request)
        .then(
          async (response) => {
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
          },
          () => {
            if (!outgoing.headersSent) outgoing.writeHead(500);
            outgoing.end();
            finish(500);
          },
        )
        .catch(() => {
          outgoing.destroy();
        });
    },
  );
