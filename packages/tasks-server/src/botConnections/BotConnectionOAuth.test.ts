import { assert, it } from "@effect/vitest";
import { BotConnectionId, BotConnectionOAuthStatus } from "@t3tools/tasks-contracts/v1";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import {
  BotConnectionNetworkError,
  BotSafeHttpClient,
  type SafeHttpRequest,
  type SafeHttpResponse,
} from "./BotConnectionNetwork.ts";
import {
  BOT_OAUTH_ENDPOINTS,
  BotConnectionOAuth,
  BotConnectionOAuthLive,
  BotOAuthError,
  makeBotConnectionOAuth,
  resolveBotOAuthEndpoints,
} from "./BotConnectionOAuth.ts";
import {
  BotConnectionSecretsError,
  BotSecretBackend,
  botConnectionOAuthGrantKey,
  matchesOAuthKey,
} from "./BotConnectionSecrets.ts";

type Manager = BotConnectionOAuth["Service"];
type Start = Parameters<Manager["startOAuth"]>[0];
const isStatus = Schema.is(BotConnectionOAuthStatus);
const expectString = (value: unknown) => {
  if (typeof value !== "string") throw new Error("Expected an OAuth parameter string");
  return value;
};
const access = "access-sentinel+/=";
const refresh = "refresh-sentinel+/=";
const secret = "client-secret-sentinel+/=";
const code = "code-sentinel+/=";
const session = "session-sentinel";
const start: Start = {
  agentId: "bot-a",
  connectionId: "connection-a",
  connectionRevision: 7,
  driver: "slack",
  ...BOT_OAUTH_ENDPOINTS.slack,
  clientId: "bot-client",
  clientSecret: secret,
  scopes: ["chat:write", "channels:read"],
  redirectUri: "https://bots.example.com/oauth/slack",
  resource: "https://shared.slack.com",
  actorSessionId: session,
};
const client = {
  tokenEndpoint: start.tokenEndpoint,
  clientId: start.clientId,
  clientSecret: secret,
};
const tokens = {
  access_token: access,
  refresh_token: refresh,
  expires_in: 3600,
  token_type: "bot",
  scope: "chat:write",
};

const response = (value: unknown = tokens, status = 200): SafeHttpResponse => {
  const bodyText = typeof value === "string" ? value : JSON.stringify(value);
  return {
    bodyText,
    body: new TextEncoder().encode(bodyText),
    status,
    statusText: "",
    headers: {},
    url: start.tokenEndpoint,
  };
};

const harness = Effect.fn("BotConnectionOAuth.test.harness")(function* (
  respond: (
    request: SafeHttpRequest,
    call: number,
  ) => ReturnType<BotSafeHttpClient["Service"]["request"]> = () => Effect.succeed(response()),
  options: {
    readonly pendingTtlMs?: number;
    readonly backend?: Partial<BotSecretBackend["Service"]>;
  } = {},
) {
  const values = new Map<string, string>();
  const requests: Array<SafeHttpRequest> = [];
  const dependencies = Layer.mergeAll(
    Digest.layerWebCrypto,
    SecureRandom.layerWebCrypto,
    Layer.succeed(BotSecretBackend, {
      get: (key) => Effect.sync(() => values.get(key) ?? null),
      set: (key, value) =>
        Effect.sync(() => {
          values.set(key, value);
        }),
      remove: (key) =>
        Effect.sync(() => {
          values.delete(key);
        }),
      resolveReference: () => Effect.die("OAuth never resolves credential references"),
      ...options.backend,
    }),
    Layer.succeed(BotSafeHttpClient, {
      request: (request) =>
        Effect.suspend(() => {
          requests.push(request);
          return respond(request, requests.length);
        }),
      requestStream: () => Effect.die("Token exchanges must use bounded requests"),
    }),
  );
  const layer =
    options.pendingTtlMs === undefined
      ? BotConnectionOAuthLive
      : Layer.effect(
          BotConnectionOAuth,
          makeBotConnectionOAuth({ pendingTtlMs: options.pendingTtlMs }),
        );
  const services = yield* Layer.build(layer.pipe(Layer.provide(dependencies)));
  return { oauth: Context.get(services, BotConnectionOAuth), values, requests };
});

const callback = (pending: BotConnectionOAuthStatus, config = start) => {
  const url = new URL(expectString(pending.authorizationUrl));
  return {
    state: expectString(url.searchParams.get("state")),
    code,
    driver: config.driver,
    currentConnectionRevision: config.connectionRevision,
    expectedRedirectUri: config.redirectUri,
  };
};

const connect = Effect.fn("BotConnectionOAuth.test.connect")(function* (
  oauth: Manager,
  config = start,
) {
  return yield* oauth.handleCallback(callback(yield* oauth.startOAuth(config), config));
});

const form = (request: SafeHttpRequest) => new URLSearchParams(expectString(request.body));

const assertSafe = (value: unknown, ...extra: ReadonlyArray<string>) => {
  const text = [
    JSON.stringify(value),
    String(value),
    value instanceof Error ? value.stack : "",
  ].join(" ");
  for (const sentinel of [access, refresh, code, secret, session, ...extra]) {
    assert.notInclude(text, sentinel);
    assert.notInclude(text, encodeURIComponent(sentinel));
    assert.notInclude(text, Buffer.from(sentinel).toString("base64"));
  }
};

it.effect("uses independent 32-byte state and S256 PKCE, then returns only grant metadata", () =>
  Effect.gen(function* () {
    const { oauth, requests, values } = yield* harness();
    const pending = yield* oauth.startOAuth(start);
    assert.isTrue(isStatus(pending));
    assert.equal(pending.state, "pending");
    assert.equal(pending.expiresAt, "1970-01-01T00:10:00.000Z");
    assertSafe(pending);
    const input = callback(pending);
    const url = new URL(pending.authorizationUrl!);
    const params = url.searchParams;
    assert.equal(url.origin + url.pathname, start.authorizationEndpoint);
    assert.equal(params.get("response_type"), "code");
    assert.equal(params.get("client_id"), start.clientId);
    assert.equal(params.get("redirect_uri"), start.redirectUri);
    assert.equal(params.get("scope"), "chat:write,channels:read");
    assert.equal(params.get("resource"), start.resource);
    assert.equal(params.get("code_challenge_method"), "S256");
    assert.match(input.state, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(Buffer.from(input.state, "base64url").length, 32);
    assert.isFalse(params.has("code_verifier"));
    assert.isFalse(params.has("client_secret"));
    const polling = yield* oauth.getStatus(start.connectionId);
    assert.deepEqual(polling, { ...pending, authorizationUrl: null });
    assertSafe(polling, input.state);

    const result = yield* oauth.handleCallback(input);
    const request = requests[0]!;
    assert.equal(request.url, start.tokenEndpoint);
    assert.equal(request.method, "POST");
    assert.equal(request.headers?.["content-type"], "application/x-www-form-urlencoded");
    const fields = form(request);
    assert.equal(fields.get("grant_type"), "authorization_code");
    assert.equal(fields.get("client_id"), start.clientId);
    assert.equal(fields.get("client_secret"), secret);
    assert.equal(fields.get("code"), code);
    assert.equal(fields.get("redirect_uri"), start.redirectUri);
    assert.equal(fields.get("resource"), start.resource);
    const verifier = expectString(fields.get("code_verifier"));
    assert.match(verifier, /^[A-Za-z0-9_-]{43}$/);
    assert.notEqual(verifier, input.state);
    const digest = yield* Effect.promise(() =>
      globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)),
    );
    assert.equal(params.get("code_challenge"), Buffer.from(digest).toString("base64url"));
    assert.deepEqual(result, {
      agentId: start.agentId,
      connectionId: start.connectionId,
      storeKey: result.storeKey,
      expiresAt: "1970-01-01T01:00:00.000Z",
      scope: tokens.scope,
    });
    assertSafe(result, verifier, input.state);
    assert.isTrue(matchesOAuthKey(botConnectionOAuthGrantKey(start), result.storeKey));
    assert.notEqual(result.storeKey, botConnectionOAuthGrantKey(start));
    const stored = values.get(result.storeKey)!;
    assert.deepInclude(JSON.parse(stored), {
      accessToken: access,
      refreshToken: refresh,
      expiresAt: 3_600_000,
      tokenType: "bot",
      scope: tokens.scope,
      issuer: start.issuer,
      resource: start.resource,
    });
    for (const temporary of [secret, code, verifier, session, input.state])
      assert.notInclude(stored, temporary);
    const connected = yield* oauth.getStatus(start.connectionId);
    assert.deepEqual(connected, { ...polling, state: "connected", expiresAt: result.expiresAt });
    assertSafe(connected, verifier, input.state);
    assert.equal((yield* Effect.flip(oauth.handleCallback(input))).code, "UNKNOWN_STATE");
    assert.deepEqual(yield* oauth.getStatus(start.connectionId), connected);
    assert.lengthOf(requests, 1);
  }),
);

it.effect(
  "consumes every rejected attempt before validating callback bindings or provider errors",
  () =>
    Effect.gen(function* () {
      const { oauth, requests, values } = yield* harness();
      for (const [override, errorCode] of [
        [{ driver: "discord" }, "DRIVER_MISMATCH"],
        [{ currentConnectionRevision: 8 }, "REVISION_MISMATCH"],
        [{ expectedRedirectUri: start.redirectUri + "/" }, "REDIRECT_URI_MISMATCH"],
        [{ error: access, errorDescription: refresh }, "AUTHORIZATION_DENIED"],
        [{ code: "" }, "MISSING_CODE"],
      ] as const) {
        const input = callback(yield* oauth.startOAuth(start));
        const failure = yield* Effect.flip(oauth.handleCallback({ ...input, ...override }));
        assert.instanceOf(failure, BotOAuthError);
        assert.equal(failure.code, errorCode);
        assertSafe(failure, input.state);
        const status = yield* oauth.getStatus(start.connectionId);
        assert.equal(status.state, "error");
        assert.equal(status.errorCode, errorCode);
        assertSafe(status, input.state);
        assert.equal((yield* Effect.flip(oauth.handleCallback(input))).code, "UNKNOWN_STATE");
      }
      assert.isEmpty(requests);
      assert.equal(values.size, 0);
    }),
);

it.effect(
  "expires abandoned sign-ins without polling at the ten-minute deadline or configured TTL",
  () =>
    Effect.gen(function* () {
      const { oauth, requests } = yield* harness();
      const input = callback(yield* oauth.startOAuth(start));
      yield* TestClock.adjust("10 minutes");
      assert.equal((yield* Effect.flip(oauth.handleCallback(input))).code, "UNKNOWN_STATE");
      assert.equal((yield* oauth.getStatus(start.connectionId)).errorCode, "EXPIRED_STATE");
      assert.isEmpty(requests);
      const fast = yield* harness(undefined, { pendingTtlMs: 2_000 });
      const abandoned = callback(yield* fast.oauth.startOAuth(start));
      yield* TestClock.adjust("2 seconds");
      assert.equal((yield* fast.oauth.getStatus(start.connectionId)).errorCode, "EXPIRED_STATE");
      assert.equal(
        (yield* Effect.flip(fast.oauth.handleCallback(abandoned))).code,
        "UNKNOWN_STATE",
      );
      assert.isEmpty(fast.requests);
    }),
);

it.effect(
  "supersedes a previous sign-in and cancels an already consumed callback during exchange",
  () =>
    Effect.gen(function* () {
      const release = yield* Deferred.make<void>();
      const exchangingCode = yield* Deferred.make<void>();
      const { oauth, requests, values } = yield* harness(() =>
        Deferred.succeed(exchangingCode, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.as(response()),
        ),
      );
      const old = callback(yield* oauth.startOAuth(start));
      const latest = callback(yield* oauth.startOAuth(start));
      assert.notEqual(latest.state, old.state);
      assert.equal((yield* Effect.flip(oauth.handleCallback(old))).code, "UNKNOWN_STATE");
      const exchanging = yield* Effect.forkChild(Effect.flip(oauth.handleCallback(latest)), {
        startImmediately: true,
      });
      yield* Deferred.await(exchangingCode);
      assert.lengthOf(requests, 1);
      assert.equal((yield* Effect.flip(oauth.handleCallback(latest))).code, "UNKNOWN_STATE");
      assert.equal((yield* oauth.cancelOAuth(start.connectionId)).state, "idle");
      yield* Deferred.succeed(release, undefined);
      assert.equal((yield* Fiber.join(exchanging)).code, "ATTEMPT_CANCELLED");
      const cancelled = callback(yield* oauth.startOAuth(start));
      yield* oauth.cancelOAuth(start.connectionId);
      assert.equal((yield* Effect.flip(oauth.handleCallback(cancelled))).code, "UNKNOWN_STATE");
      assert.equal((yield* oauth.getStatus(start.connectionId)).state, "idle");
      assert.equal(values.size, 0);
    }),
);

it.effect(
  "isolates grants even with an identical connection ID, issuer and resource across bots",
  () =>
    Effect.gen(function* () {
      const { oauth, requests, values } = yield* harness((_, call) =>
        Effect.succeed(
          response({
            access_token: `access-${call}`,
            refresh_token: `refresh-${call}`,
          }),
        ),
      );
      const a = yield* connect(oauth);
      const b = yield* connect(oauth, { ...start, agentId: "bot-b" });
      assert.notEqual(a.storeKey, b.storeKey);
      assert.equal(values.size, 2);
      assert.equal(yield* oauth.getValidAccessToken({ ...a, ...client }), "access-1");
      assert.equal(yield* oauth.getValidAccessToken({ ...b, ...client }), "access-2");
      const wrongOwner = { ...a, storeKey: b.storeKey };
      assert.equal(
        (yield* Effect.flip(oauth.getValidAccessToken({ ...wrongOwner, ...client }))).code,
        "GRANT_MISMATCH",
      );
      assert.equal((yield* Effect.flip(oauth.disconnectOAuth(wrongOwner))).code, "GRANT_MISMATCH");
      yield* oauth.disconnectOAuth(a);
      assert.isFalse(values.has(a.storeKey));
      assert.equal(yield* oauth.getValidAccessToken({ ...b, ...client }), "access-2");
      assert.lengthOf(requests, 2);
    }),
);

it.effect(
  "runs one refresh for concurrent calls even when the new token also falls within the skew window",
  () =>
    Effect.gen(function* () {
      const release = yield* Deferred.make<void>();
      const { oauth, values, requests } = yield* harness((_, call) => {
        if (call === 1) return Effect.succeed(response({ ...tokens, expires_in: 61 }));
        if (call === 2)
          return Deferred.await(release).pipe(
            Effect.as(
              response({
                access_token: "rotated-access",
                refresh_token: "rotated-refresh",
                expires_in: 30,
              }),
            ),
          );
        return Effect.succeed(response({ access_token: "next-access", expires_in: 3600 }));
      });
      const input = { ...(yield* connect(oauth)), ...client };
      assert.equal(yield* oauth.getValidAccessToken(input), access);
      assert.lengthOf(requests, 1);
      yield* TestClock.adjust("1 second");
      const callers = yield* Effect.forEach(Array.from({ length: 12 }), () =>
        Effect.forkChild(oauth.getValidAccessToken(input), { startImmediately: true }),
      );
      const whileBlocked = requests.length;
      yield* Deferred.succeed(release, undefined);
      const results = yield* Effect.forEach(callers, Fiber.join);
      assert.equal(whileBlocked, 2);
      assert.lengthOf(requests, 2);
      assert.deepEqual(
        results,
        Array.from({ length: 12 }, () => "rotated-access"),
      );
      const fields = form(requests[1]!);
      assert.equal(fields.get("grant_type"), "refresh_token");
      assert.equal(fields.get("refresh_token"), refresh);
      assert.equal(fields.get("resource"), start.resource);
      assert.isFalse(fields.has("code_verifier"));
      assert.deepInclude(JSON.parse(values.get(input.storeKey)!), {
        accessToken: "rotated-access",
        refreshToken: "rotated-refresh",
        scope: tokens.scope,
      });
      const status = yield* oauth.getStatus(input.connectionId);
      assert.equal(status.expiresAt, "1970-01-01T00:00:31.000Z");
      assertSafe(status, "rotated-access", "rotated-refresh");
      yield* TestClock.adjust("30 seconds");
      assert.equal(yield* oauth.getValidAccessToken(input), "next-access");
      assert.equal(form(requests[2]!).get("refresh_token"), "rotated-refresh");
      assert.deepInclude(JSON.parse(values.get(input.storeKey)!), {
        accessToken: "next-access",
        refreshToken: "rotated-refresh",
      });
    }),
);

it.effect(
  "rejects changed clients and token destinations, and never uses expired grants without a refresh token",
  () =>
    Effect.gen(function* () {
      const { oauth, requests } = yield* harness(() =>
        Effect.succeed(response({ access_token: access, expires_in: 120 })),
      );
      const input = { ...(yield* connect(oauth)), ...client };
      for (const override of [
        { tokenEndpoint: "https://other.example.com/token" },
        { clientId: "changed-client" },
        { connectionId: "another-connection" },
      ]) {
        assert.equal(
          (yield* Effect.flip(oauth.getValidAccessToken({ ...input, ...override }))).code,
          "GRANT_MISMATCH",
        );
      }
      yield* TestClock.adjust("2 minutes");
      assert.equal((yield* Effect.flip(oauth.getValidAccessToken(input))).code, "TOKEN_EXPIRED");
      assert.equal((yield* oauth.getStatus(input.connectionId)).errorCode, "TOKEN_EXPIRED");
      assert.lengthOf(requests, 1);
    }),
);

it.effect(
  "disconnect clears pending sign-ins, deletes the stored grant and restores idle status",
  () =>
    Effect.gen(function* () {
      const { oauth, values, requests } = yield* harness();
      const handle = yield* connect(oauth);
      const input = callback(yield* oauth.startOAuth(start));
      const idle = yield* oauth.disconnectOAuth(handle);
      assert.deepEqual(idle, {
        connectionId: BotConnectionId.make(start.connectionId),
        state: "idle",
        authorizationUrl: null,
        expiresAt: null,
        errorCode: null,
      });
      assert.deepEqual(yield* oauth.getStatus(handle.connectionId), idle);
      assert.isFalse(values.has(handle.storeKey));
      assert.equal((yield* Effect.flip(oauth.handleCallback(input))).code, "UNKNOWN_STATE");
      assert.equal(
        (yield* Effect.flip(oauth.getValidAccessToken({ ...handle, ...client }))).code,
        "GRANT_NOT_FOUND",
      );
      assert.lengthOf(requests, 1);
    }),
);

it.effect(
  "uses public custom endpoints and provider-specific authorization and token formats",
  () =>
    Effect.gen(function* () {
      const { oauth, requests } = yield* harness();
      const custom = {
        issuer: "https://id.example.org",
        authorizationEndpoint: "https://id.example.org/authorize?audience=tools",
        tokenEndpoint: "https://id.example.org/token",
      };
      const config: Start = {
        ...custom,
        driver: "custom-mcp",
        agentId: "bot-b",
        connectionId: "mcp",
        actorSessionId: session,
        connectionRevision: 1,
        clientId: "public-client",
        scopes: ["tools.read", "tools.list"],
        redirectUri: "http://127.0.0.1:8123/callback",
        resource: "https://tools.example.org/mcp",
      };
      assert.deepEqual(resolveBotOAuthEndpoints(config.driver, custom), custom);
      assert.deepEqual(resolveBotOAuthEndpoints("custom-http", custom), custom);
      const pending = yield* oauth.startOAuth(config);
      const params = new URL(expectString(pending.authorizationUrl)).searchParams;
      assert.equal(params.get("audience"), "tools");
      assert.equal(params.get("scope"), "tools.read tools.list");
      const handle = yield* oauth.handleCallback(callback(pending, config));
      assert.isTrue(matchesOAuthKey(botConnectionOAuthGrantKey(config), handle.storeKey));
      assert.equal(requests[0]!.url, custom.tokenEndpoint);
      assert.isFalse(form(requests[0]!).has("client_secret"));
      assert.equal(form(requests[0]!).get("resource"), config.resource);

      for (const driver of ["notion", "jira", "google"] as const) {
        const endpoints = resolveBotOAuthEndpoints(driver, custom);
        assert.deepEqual(endpoints, BOT_OAUTH_ENDPOINTS[driver]);
        const provider = { ...start, ...endpoints, driver, resource: null };
        const signIn = yield* oauth.startOAuth(provider);
        const query = new URL(expectString(signIn.authorizationUrl)).searchParams;
        yield* oauth.handleCallback(callback(signIn, provider));
        const request = requests.at(-1)!;
        assert.equal(request.url, BOT_OAUTH_ENDPOINTS[driver].tokenEndpoint);
        if (driver === "google") {
          assert.equal(query.get("access_type"), "offline");
          assert.equal(query.get("prompt"), "consent");
          assert.isFalse(form(request).has("resource"));
          continue;
        }
        assert.equal(request.headers?.["content-type"], "application/json");
        const body: Record<string, unknown> = JSON.parse(expectString(request.body));
        assert.equal(body.code, code);
        assert.isString(body.code_verifier);
        if (driver === "notion") {
          assert.equal(query.get("owner"), "user");
          assert.equal(
            request.headers?.authorization,
            "Basic " + Buffer.from(start.clientId + ":" + secret).toString("base64"),
          );
          assert.isTrue(request.allowAuthorization);
          assert.notProperty(body, "client_secret");
        } else {
          assert.equal(query.get("audience"), "api.atlassian.com");
          assert.equal(body.client_secret, secret);
        }
      }
    }),
);

it.effect(
  "refuses insecure endpoints and credential-bearing authorization URLs before publishing state",
  () =>
    Effect.gen(function* () {
      const { oauth, requests } = yield* harness();
      for (const override of [
        { authorizationEndpoint: "javascript:alert(1)" },
        {
          authorizationEndpoint:
            start.authorizationEndpoint + "?access_token=" + encodeURIComponent(access),
        },
        { tokenEndpoint: "http://identity.example.org/token" },
        { resource: "https://tools.example.org/mcp?token=" + encodeURIComponent(access) },
        { redirectUri: "https://name:password@bots.example.com/callback" },
        { redirectUri: "https://bots.example.com/callback#fragment" },
      ]) {
        const failure = yield* Effect.flip(oauth.startOAuth({ ...start, ...override }));
        assert.equal(failure.code, "INVALID_CONFIG");
        assertSafe(failure);
      }
      assert.equal((yield* oauth.getStatus(start.connectionId)).state, "idle");
      assert.isEmpty(requests);
    }),
);

it.effect("lets another grant refresh while disconnect waits for an in-flight rotation", () =>
  Effect.gen(function* () {
    const release = yield* Deferred.make<void>();
    const { oauth, requests, values } = yield* harness((_, call) => {
      if (call <= 2)
        return Effect.succeed(
          response({ ...tokens, expires_in: 30, refresh_token: `initial-${call}` }),
        );
      const renewed = response({ ...tokens, access_token: `new-${call}` });
      return call === 3
        ? Deferred.await(release).pipe(Effect.as(renewed))
        : Effect.succeed(renewed);
    });
    const a = yield* connect(oauth);
    const b = yield* connect(oauth, { ...start, connectionId: "connection-b", agentId: "bot-b" });
    const rotating = yield* Effect.forkChild(oauth.getValidAccessToken({ ...a, ...client }), {
      startImmediately: true,
    });
    const disconnecting = yield* Effect.forkChild(oauth.disconnectOAuth(a), {
      startImmediately: true,
    });
    const independent = yield* Effect.forkChild(oauth.getValidAccessToken({ ...b, ...client }), {
      startImmediately: true,
    });
    const beforeRelease = requests.length;
    yield* Deferred.succeed(release, undefined);
    assert.equal(yield* Fiber.join(rotating), "new-3");
    assert.equal((yield* Fiber.join(disconnecting)).state, "idle");
    assert.equal(yield* Fiber.join(independent), "new-4");
    assert.equal(beforeRelease, 4);
    assert.equal(form(requests[2]!).get("refresh_token"), "initial-1");
    assert.equal(form(requests[3]!).get("refresh_token"), "initial-2");
    assert.isFalse(values.has(a.storeKey));
    assert.isTrue(values.has(b.storeKey));
    assert.equal((yield* oauth.getStatus(a.connectionId)).state, "idle");
  }),
);

it.effect(
  "retries a transient save of the same rotated grant and can reload it after restart",
  () =>
    Effect.gen(function* () {
      const values = new Map<string, string>();
      const writes: Array<string> = [];
      const backend: Partial<BotSecretBackend["Service"]> = {
        get: (key) => Effect.sync(() => values.get(key) ?? null),
        set: (key, value) =>
          Effect.gen(function* () {
            writes.push(value);
            if (writes.length === 2) {
              return yield* new BotConnectionSecretsError({
                operation: "set",
                reason: "store-busy",
              });
            }
            values.set(key, value);
          }),
      };
      const { oauth, requests } = yield* harness(
        (_, call) =>
          Effect.succeed(
            response(
              call === 1
                ? { ...tokens, expires_in: 30 }
                : { ...tokens, access_token: "renewed", refresh_token: "next-refresh" },
            ),
          ),
        { backend },
      );
      const input = { ...(yield* connect(oauth)), ...client };
      assert.equal(yield* oauth.getValidAccessToken(input), "renewed");
      assert.lengthOf(writes, 3);
      assert.equal(writes[1], writes[2]);
      assert.equal(values.get(input.storeKey), writes[2]);
      assert.lengthOf(requests, 2);
      const restarted = yield* harness(undefined, { backend });
      assert.equal(yield* restarted.oauth.getValidAccessToken(input), "renewed");
      assert.isEmpty(restarted.requests);
      const status = yield* restarted.oauth.getStatus(input.connectionId);
      assert.equal(status.state, "connected");
      assertSafe(status, "renewed", "next-refresh");
    }),
);

it.effect("does not report a successful disconnect when deleting the grant fails", () =>
  Effect.gen(function* () {
    const { oauth, values } = yield* harness(undefined, {
      backend: {
        remove: () =>
          Effect.fail(new BotConnectionSecretsError({ operation: "remove", reason: refresh })),
      },
    });
    const handle = yield* connect(oauth);
    const failure = yield* Effect.flip(oauth.disconnectOAuth(handle));
    assert.equal(failure.code, "GRANT_REMOVE_FAILED");
    assertSafe(failure);
    assert.isTrue(values.has(handle.storeKey));
    assert.equal((yield* oauth.getStatus(handle.connectionId)).state, "connected");
  }),
);

it.effect(
  "keeps provider echoes, transport failures and backend causes out of errors and status",
  () =>
    Effect.gen(function* () {
      const echo = [access, refresh, code, secret, session].join(" ");
      const { oauth, values } = yield* harness((_, call) => {
        if (call === 1) return Effect.succeed(response({ ...tokens, ok: false, error: echo }));
        if (call === 2) return Effect.succeed(response(echo, 400));
        if (call === 3) return Effect.succeed(response({ ...tokens, expires_in: 1, scope: echo }));
        return Effect.fail(
          new BotConnectionNetworkError({
            code: "REQUEST_FAILED",
            message: echo,
            cause: new Error(echo),
          }),
        );
      });
      for (const expected of ["INVALID_TOKEN_RESPONSE", "TOKEN_REJECTED"]) {
        const failure = yield* Effect.flip(connect(oauth));
        assert.equal(failure.code, expected);
        assertSafe(failure);
        assertSafe(yield* oauth.getStatus(start.connectionId));
        assert.isEmpty(values);
      }
      const handle = yield* connect(oauth);
      assertSafe(handle);
      const before = values.get(handle.storeKey);
      const failure = yield* Effect.flip(oauth.getValidAccessToken({ ...handle, ...client }));
      assert.equal(failure.code, "TOKEN_REQUEST_FAILED");
      assertSafe(failure);
      assertSafe(yield* oauth.getStatus(start.connectionId));
      assert.equal(values.get(handle.storeKey), before);
      const broken = yield* harness(undefined, {
        backend: {
          set: () =>
            Effect.fail(
              new BotConnectionSecretsError({
                operation: "set",
                reason: echo,
                cause: new Error(echo),
              }),
            ),
        },
      });
      const saveFailure = yield* Effect.flip(connect(broken.oauth));
      assert.equal(saveFailure.code, "GRANT_SAVE_FAILED");
      assertSafe(saveFailure);
      assertSafe(yield* broken.oauth.getStatus(start.connectionId));
    }),
);
