import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Queue from "effect/Queue";

import type {
  FakeCloudflareState,
  FakeCloudflareTunnel,
  FakeDnsRecord,
} from "../story/Boundaries.ts";

export interface FakeCloudflareApiOptions {
  readonly accountId: string;
  readonly zoneId: string;
  /** Requests without this bearer token get Cloudflare's 403. */
  readonly apiToken: string;
}

export interface FakeCloudflareApiRequest {
  readonly method: string;
  readonly url: string;
  readonly authorization: string | undefined;
  readonly bodyText: string;
}

export interface FakeCloudflareApiResponse {
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly body: string;
}

interface ApiError {
  readonly status: number;
  readonly code: number;
  readonly message: string;
  readonly retryAfterSeconds?: number;
}

const envelope = (result: unknown, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ success: true, errors: [], messages: [], result, ...extra });

const ok = (result: unknown, extra?: Record<string, unknown>): FakeCloudflareApiResponse => ({
  status: 200,
  headers: { "content-type": "application/json" },
  body: envelope(result, extra),
});

const failed = (error: ApiError): FakeCloudflareApiResponse => ({
  status: error.status,
  headers: {
    "content-type": "application/json",
    ...(error.retryAfterSeconds === undefined
      ? {}
      : { "retry-after": String(error.retryAfterSeconds) }),
  },
  body: JSON.stringify({
    success: false,
    errors: [{ code: error.code, message: error.message }],
    messages: [],
    result: null,
  }),
});

const NOT_FOUND: ApiError = { status: 404, code: 1003, message: "Tunnel not found" };
const RECORD_NOT_FOUND: ApiError = { status: 404, code: 81044, message: "Record does not exist." };

const hasTag = (value: unknown, tag: string): boolean =>
  typeof value === "object" && value !== null && "_tag" in value && value._tag === tag;

const statusOf = (value: unknown): number | undefined =>
  typeof value === "object" &&
  value !== null &&
  "status" in value &&
  typeof value.status === "number"
    ? value.status
    : undefined;

/** Turns a failure a story injected at the client level into the HTTP answer Cloudflare gives. */
const errorForInjectedCause = (cause: unknown): ApiError => {
  if (hasTag(cause, "TooManyRequests") || statusOf(cause) === 429) {
    const retryAfter =
      typeof cause === "object" && cause !== null && "retryAfter" in cause
        ? cause.retryAfter
        : undefined;
    return {
      status: 429,
      code: 971,
      message: "Please wait and consider throttling your request speed",
      ...(Duration.isDuration(retryAfter)
        ? { retryAfterSeconds: Math.ceil(Duration.toSeconds(retryAfter)) }
        : {}),
    };
  }
  if (hasTag(cause, "NotFound") || statusOf(cause) === 404) return NOT_FOUND;
  const message =
    typeof cause === "object" && cause !== null && "message" in cause
      ? String(cause.message)
      : "Injected failure";
  // 400 is not retried by the SDK, so an injected failure surfaces once, as with the in-process fake.
  return { status: 400, code: 1000, message };
};

const tunnelView = (tunnel: FakeCloudflareTunnel, accountId: string) => ({
  id: tunnel.id,
  account_tag: accountId,
  name: tunnel.name,
  status: tunnel.status,
  created_at: tunnel.createdAt,
  conns_inactive_at: tunnel.connsInactiveAt,
  conns_active_at: null,
  deleted_at: tunnel.deletedAt,
  connections: [],
  remote_config: true,
  tun_type: "cfd_tunnel",
  metadata: {},
});

/** A record of another type, as the zone's owner may keep beside the relay's own. */
export type FakeZoneRecord = FakeDnsRecord & { readonly type?: string };

const recordView = (record: FakeZoneRecord) => ({
  id: record.id,
  name: record.name,
  type: record.type ?? "CNAME",
  content: record.content,
  proxied: record.proxied,
  proxiable: true,
  ttl: 1,
  settings: {},
  meta: {},
  comment: null,
  tags: [],
  created_on: "2026-01-01T00:00:00.000000Z",
  modified_on: "2026-01-01T00:00:00.000000Z",
});

const configurationView = (tunnel: FakeCloudflareTunnel, accountId: string) => ({
  tunnel_id: tunnel.id,
  account_id: accountId,
  version: 1,
  source: "cloudflare",
  created_at: tunnel.createdAt,
  config: { ingress: tunnel.ingress },
});

const parseBody = (text: string): Record<string, unknown> => {
  if (text === "") return {};
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
};

/**
 * Cloudflare's tunnel and DNS API as the relay uses it, answered from a `FakeCloudflareState`.
 * Call names and effects match the in-process fake in `testkit/story/Boundaries.ts`, so the same
 * stories can drive either. `handle` is transport-free: wrap it as an `HttpClient` or a server.
 */
export const make = (state: FakeCloudflareState, options: FakeCloudflareApiOptions) => {
  let nextTunnelNum = 1;
  let nextDnsNum = 1;
  const requests: Array<{ readonly method: string; readonly path: string }> = [];

  const beforeTunnelOp = Effect.fn("FakeCloudflareApi.beforeTunnelOp")(function* (
    op: string,
    target?: string,
  ) {
    const slow = state.slowTunnelOp?.op === op ? state.slowTunnelOp : undefined;
    if (slow) slow.inFlight += 1;
    return yield* Effect.gen(function* () {
      state.calls.push(target === undefined ? { op } : { op, target });
      const custom = state.onTunnelOp?.(op, target);
      if (custom !== undefined) {
        const exit = yield* Effect.exit(custom);
        if (Exit.isFailure(exit)) {
          const error = Cause.squash(exit.cause);
          return errorForInjectedCause(
            typeof error === "object" && error !== null && "cause" in error ? error.cause : error,
          );
        }
      }
      if (slow) {
        slow.waiting += 1;
        Queue.offerUnsafe(slow.changes, undefined);
        yield* Effect.sleep(slow.delay).pipe(
          Effect.ensuring(Effect.sync(() => (slow.waiting -= 1))),
        );
      }
      return null;
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          if (!slow) return;
          slow.inFlight -= 1;
          Queue.offerUnsafe(slow.changes, undefined);
        }),
      ),
    );
  });

  const beforeDnsOp = Effect.fn("FakeCloudflareApi.beforeDnsOp")(function* (
    op: string,
    target?: string,
  ) {
    state.calls.push(target === undefined ? { op } : { op, target });
    const custom = state.onDnsOp?.(op, target);
    if (custom === undefined) return null;
    const exit = yield* Effect.exit(custom);
    if (Exit.isSuccess(exit)) return null;
    const error = Cause.squash(exit.cause);
    return errorForInjectedCause(
      typeof error === "object" && error !== null && "cause" in error ? error.cause : error,
    );
  });

  const liveTunnel = (tunnelId: string) => {
    const tunnel = state.tunnels.get(tunnelId);
    return tunnel === undefined || tunnel.deletedAt !== null ? undefined : tunnel;
  };

  const listTunnels = (query: URLSearchParams) => {
    const name = query.get("name") ?? undefined;
    const includePrefix = query.get("include_prefix") ?? undefined;
    const status = query.get("status") ?? undefined;
    const isDeleted = query.get("is_deleted");
    const wasInactiveAt = query.get("was_inactive_at") ?? undefined;
    const all = Array.from(state.tunnels.values()).filter((tunnel) => {
      if (isDeleted === "false" && tunnel.deletedAt !== null) return false;
      if (name !== undefined && tunnel.name !== name) return false;
      if (includePrefix !== undefined && !tunnel.name.startsWith(includePrefix)) return false;
      if (status !== undefined && tunnel.status !== status) return false;
      if (
        wasInactiveAt !== undefined &&
        (tunnel.connsInactiveAt === null || tunnel.connsInactiveAt > wasInactiveAt)
      ) {
        return false;
      }
      return true;
    });
    const page = Number(query.get("page") ?? "1");
    const perPage = Number(query.get("per_page") ?? "1000");
    const start = (page - 1) * perPage;
    const items = all.slice(start, start + perPage);
    return ok(
      items.map((tunnel) => tunnelView(tunnel, options.accountId)),
      {
        result_info: {
          page,
          per_page: perPage,
          count: items.length,
          total_count: all.length,
        },
      },
    );
  };

  const handleTunnel = Effect.fn("FakeCloudflareApi.handleTunnel")(function* (
    method: string,
    segments: ReadonlyArray<string>,
    query: URLSearchParams,
    body: Record<string, unknown>,
  ) {
    const [tunnelId, sub] = segments;
    if (tunnelId === undefined) {
      if (method === "GET") {
        const injected = yield* beforeTunnelOp(
          "tunnel.list",
          query.get("name") ?? query.get("include_prefix") ?? query.get("status") ?? undefined,
        );
        return injected ? failed(injected) : listTunnels(query);
      }
      if (method === "POST") {
        const name = String(body.name ?? "");
        const injected = yield* beforeTunnelOp("tunnel.create", name);
        if (injected) return failed(injected);
        const id = `tun-${String(nextTunnelNum++).padStart(4, "0")}`;
        const created: FakeCloudflareTunnel = {
          id,
          name,
          status: "inactive",
          createdAt: DateTime.formatIso(yield* DateTime.now),
          connsInactiveAt: null,
          deletedAt: null,
          connections: 0,
          token: `token-${id}-v1`,
          ingress: [],
        };
        state.tunnels.set(id, created);
        return ok(tunnelView(created, options.accountId));
      }
      return failed({ status: 405, code: 10000, message: "Method not allowed" });
    }

    if (sub === undefined) {
      if (method === "GET") {
        const injected = yield* beforeTunnelOp("tunnel.get", tunnelId);
        if (injected) return failed(injected);
        const tunnel = liveTunnel(tunnelId);
        return tunnel ? ok(tunnelView(tunnel, options.accountId)) : failed(NOT_FOUND);
      }
      if (method === "PATCH") {
        // The relay patches a tunnel only to rotate its secret, the first half of a disconnect.
        const injected = yield* beforeTunnelOp("tunnel.disconnect", tunnelId);
        if (injected) return failed(injected);
        const tunnel = liveTunnel(tunnelId);
        if (!tunnel) return failed(NOT_FOUND);
        tunnel.token = `${tunnel.token}-rotated`;
        return ok(tunnelView(tunnel, options.accountId));
      }
      if (method === "DELETE") {
        const injected = yield* beforeTunnelOp("tunnel.delete", tunnelId);
        if (injected) return failed(injected);
        const tunnel = liveTunnel(tunnelId);
        if (!tunnel) return failed(NOT_FOUND);
        if (tunnel.connections > 0) {
          return failed({
            status: 400,
            code: 1022,
            message:
              "This tunnel has active connections. Please stop all cloudflared replicas, or wait a few minutes for connections to close, then try again.",
          });
        }
        tunnel.deletedAt = DateTime.formatIso(yield* DateTime.now);
        return ok(tunnelView(tunnel, options.accountId));
      }
    }

    if (sub === "token" && method === "GET") {
      const injected = yield* beforeTunnelOp("tunnel.getToken", tunnelId);
      if (injected) return failed(injected);
      const tunnel = liveTunnel(tunnelId);
      return tunnel ? ok(tunnel.token) : failed(NOT_FOUND);
    }

    if (sub === "configurations") {
      const put = method === "PUT";
      if (put || method === "GET") {
        const injected = yield* beforeTunnelOp(
          put ? "tunnel.putConfiguration" : "tunnel.getConfiguration",
          tunnelId,
        );
        if (injected) return failed(injected);
        const tunnel = liveTunnel(tunnelId);
        if (!tunnel) return failed(NOT_FOUND);
        if (put) {
          const config = body.config as { readonly ingress?: FakeCloudflareTunnel["ingress"] };
          tunnel.ingress = [...(config?.ingress ?? [])];
        }
        return ok(configurationView(tunnel, options.accountId));
      }
    }

    if (sub === "connections" && method === "DELETE") {
      // Second half of a disconnect; the call was already recorded by the secret rotation.
      const tunnel = liveTunnel(tunnelId);
      if (!tunnel) return failed(NOT_FOUND);
      tunnel.connections = 0;
      return ok(null);
    }

    return failed({ status: 404, code: 7003, message: "No route for that URI" });
  });

  const handleDns = Effect.fn("FakeCloudflareApi.handleDns")(function* (
    method: string,
    segments: ReadonlyArray<string>,
    query: URLSearchParams,
    body: Record<string, unknown>,
  ) {
    const [recordId] = segments;
    if (recordId === undefined) {
      if (method === "GET") {
        const hostname = query.get("search") ?? query.get("name") ?? query.get("name.exact");
        const injected = yield* beforeDnsOp("dns.list", hostname ?? undefined);
        if (injected) return failed(injected);
        const records = Array.from(state.dnsRecords.values()).filter(
          (record) => hostname === null || record.name === hostname,
        );
        return ok(records.map(recordView), {
          result_info: {
            page: 1,
            per_page: 100,
            count: records.length,
            total_count: records.length,
          },
        });
      }
      if (method === "POST") {
        const name = String(body.name ?? "");
        const injected = yield* beforeDnsOp("dns.create", name);
        if (injected) return failed(injected);
        const id = `dns-${String(nextDnsNum++).padStart(4, "0")}`;
        const record: FakeDnsRecord = {
          id,
          name,
          content: String(body.content ?? ""),
          proxied: body.proxied === true,
        };
        state.dnsRecords.set(id, record);
        return ok(recordView(record));
      }
      return failed({ status: 405, code: 10000, message: "Method not allowed" });
    }

    if (method === "GET") {
      const record = state.dnsRecords.get(recordId);
      return record ? ok(recordView(record)) : failed(RECORD_NOT_FOUND);
    }
    if (method === "PUT" || method === "PATCH") {
      const injected = yield* beforeDnsOp("dns.update", recordId);
      if (injected) return failed(injected);
      const record = state.dnsRecords.get(recordId);
      if (!record) return failed(RECORD_NOT_FOUND);
      record.name = String(body.name ?? record.name);
      record.content = String(body.content ?? record.content);
      record.proxied = body.proxied === undefined ? record.proxied : body.proxied === true;
      return ok(recordView(record));
    }
    if (method === "DELETE") {
      const injected = yield* beforeDnsOp("dns.delete", recordId);
      if (injected) return failed(injected);
      return state.dnsRecords.delete(recordId) ? ok({ id: recordId }) : failed(RECORD_NOT_FOUND);
    }
    return failed({ status: 404, code: 7003, message: "No route for that URI" });
  });

  const handle = Effect.fn("FakeCloudflareApi.handle")(function* (
    request: FakeCloudflareApiRequest,
  ) {
    const url = new URL(request.url);
    const segments = url.pathname.split("/").filter((segment) => segment !== "");
    const start = segments.findIndex((segment) => segment === "accounts" || segment === "zones");
    const [scope, scopeId, resource, ...rest] = start === -1 ? [] : segments.slice(start);
    requests.push({ method: request.method, path: url.pathname });
    if (request.authorization !== `Bearer ${options.apiToken}`) {
      return failed({ status: 403, code: 9109, message: "Invalid access token" });
    }
    const body = parseBody(request.bodyText);
    if (scope === "accounts" && resource === "cfd_tunnel") {
      // A token scoped to one account is refused on any other.
      if (scopeId !== options.accountId) {
        return failed({ status: 403, code: 10000, message: "Authentication error" });
      }
      return yield* handleTunnel(request.method, rest, url.searchParams, body);
    }
    if (scope === "zones" && resource === "dns_records") {
      if (scopeId !== options.zoneId) {
        return failed({ status: 403, code: 10000, message: "Authentication error" });
      }
      return yield* handleDns(request.method, rest, url.searchParams, body);
    }
    return failed({ status: 404, code: 7003, message: "No route for that URI" });
  });

  /** The fake as the `HttpClient` the relay's Cloudflare clients send their requests through. */
  const httpClient = HttpClient.make((request) =>
    Effect.gen(function* () {
      const bodyText =
        request.body._tag === "Uint8Array"
          ? new TextDecoder().decode(request.body.body)
          : request.body._tag === "Raw" && typeof request.body.body === "string"
            ? request.body.body
            : "";
      const query = new URLSearchParams();
      for (const [key, value] of request.urlParams.params) query.append(key, String(value));
      const search = query.toString();
      const response = yield* handle({
        method: request.method,
        url: `${request.url}${search === "" ? "" : `?${search}`}`,
        authorization: request.headers.authorization,
        bodyText,
      });
      return HttpClientResponse.fromWeb(
        request,
        new Response(response.body, { status: response.status, headers: response.headers }),
      );
    }),
  );

  return { handle, httpClient, requests };
};

export type FakeCloudflareApi = ReturnType<typeof make>;
