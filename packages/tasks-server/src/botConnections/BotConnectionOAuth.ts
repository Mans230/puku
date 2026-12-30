import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { BotConnectionId, type BotConnectionOAuthStatus } from "@t3tools/tasks-contracts/v1";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Base64Url from "effect/encoding/Base64Url";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import { BotSafeHttpClient } from "./BotConnectionNetwork.ts";
import {
  BotSecretBackend,
  botConnectionOAuthGrantKey,
  matchesOAuthKey,
  versionedOAuthKey,
  redactSecretValues,
} from "./BotConnectionSecrets.ts";

// Providers, transports and secret stores can echo the request. Only local codes cross this boundary.
export class BotOAuthError extends Schema.TaggedError<BotOAuthError>()("BotOAuthError", {
  code: Schema.Literals([
    "INVALID_CONFIG",
    "UNKNOWN_STATE",
    "EXPIRED_STATE",
    "DRIVER_MISMATCH",
    "REDIRECT_URI_MISMATCH",
    "REVISION_MISMATCH",
    "AUTHORIZATION_DENIED",
    "MISSING_CODE",
    "ATTEMPT_CANCELLED",
    "TOKEN_REQUEST_FAILED",
    "TOKEN_REJECTED",
    "INVALID_TOKEN_RESPONSE",
    "GRANT_NOT_FOUND",
    "INVALID_GRANT",
    "GRANT_MISMATCH",
    "TOKEN_EXPIRED",
    "GRANT_READ_FAILED",
    "GRANT_SAVE_FAILED",
    "GRANT_REMOVE_FAILED",
  ]),
  cause: Schema.optional(Schema.Redacted(Schema.Unknown, { disallowJsonEncode: true })),
}) {
  static fromCause(code: BotOAuthError["code"]) {
    return (cause: unknown) => new BotOAuthError({ code, cause: Redacted.make(cause) });
  }

  override get message(): string {
    return `Bot OAuth failed (${this.code}).`;
  }
}

export interface BotOAuthEndpoints {
  readonly issuer: string;
  readonly authorizationEndpoint: string;
  readonly tokenEndpoint: string;
}

export const BOT_OAUTH_ENDPOINTS = {
  slack: {
    issuer: "https://slack.com",
    authorizationEndpoint: "https://slack.com/oauth/v2/authorize",
    tokenEndpoint: "https://slack.com/api/oauth.v2.access",
  },
  discord: {
    issuer: "https://discord.com",
    authorizationEndpoint: "https://discord.com/oauth2/authorize",
    tokenEndpoint: "https://discord.com/api/oauth2/token",
  },
  github: {
    issuer: "https://github.com",
    authorizationEndpoint: "https://github.com/login/oauth/authorize",
    tokenEndpoint: "https://github.com/login/oauth/access_token",
  },
  linear: {
    issuer: "https://linear.app",
    authorizationEndpoint: "https://linear.app/oauth/authorize",
    tokenEndpoint: "https://api.linear.app/oauth/token",
  },
  jira: {
    issuer: "https://auth.atlassian.com",
    authorizationEndpoint: "https://auth.atlassian.com/authorize",
    tokenEndpoint: "https://auth.atlassian.com/oauth/token",
  },
  notion: {
    issuer: "https://api.notion.com",
    authorizationEndpoint: "https://api.notion.com/v1/oauth/authorize",
    tokenEndpoint: "https://api.notion.com/v1/oauth/token",
  },
  google: {
    issuer: "https://accounts.google.com",
    authorizationEndpoint: "https://accounts.google.com/o/oauth2/v2/auth",
    tokenEndpoint: "https://oauth2.googleapis.com/token",
  },
} as const satisfies Record<string, BotOAuthEndpoints>;

export const resolveBotOAuthEndpoints = (
  driver: string,
  custom?: BotOAuthEndpoints,
): BotOAuthEndpoints | undefined => {
  if (driver === "custom-http" || driver === "custom-mcp") return custom;
  return Object.hasOwn(BOT_OAUTH_ENDPOINTS, driver)
    ? BOT_OAUTH_ENDPOINTS[driver as keyof typeof BOT_OAUTH_ENDPOINTS]
    : undefined;
};

interface OAuthClient {
  readonly tokenEndpoint: string;
  readonly clientId: string;
  readonly clientSecret?: string;
}

interface GrantHandle {
  readonly agentId: string;
  readonly connectionId: string;
  readonly storeKey: string;
}

interface StartInput extends BotOAuthEndpoints, OAuthClient {
  readonly agentId: string;
  readonly connectionId: string;
  readonly connectionRevision: number;
  readonly driver: string;
  readonly scopes: ReadonlyArray<string>;
  readonly redirectUri: string;
  readonly resource?: string | null;
  readonly actorSessionId: string;
}

interface CallbackInput {
  readonly driver: string;
  readonly state: string;
  readonly code?: string;
  readonly error?: string;
  readonly errorDescription?: string;
  readonly currentConnectionRevision: number;
  readonly expectedRedirectUri: string;
}

interface PendingAttempt extends StartInput {
  readonly storeKey: string;
  readonly codeVerifier: string;
  readonly expiresAt: number;
}

interface ConnectionState {
  readonly agentId: string;
  readonly storeKey: string;
  readonly pendingState?: string;
  readonly status: BotConnectionOAuthStatus;
}

const PENDING_TTL_MS = 10 * 60_000;
const REFRESH_SKEW_MS = 60_000;
const Token = Schema.String.check(Schema.isPattern(/^[\x21-\x7e]+$/));
const StoredGrant = Schema.fromJsonString(
  Schema.Struct({
    accessToken: Token,
    refreshToken: Schema.NullOr(Token),
    expiresAt: Schema.NullOr(Schema.Int),
    tokenType: Schema.NonEmptyString,
    scope: Schema.NullOr(Schema.String),
    issuer: Schema.NonEmptyString,
    resource: Schema.NullOr(Schema.String),
    // A changed client or endpoint must never receive the original refresh token.
    clientId: Schema.NonEmptyString,
    tokenEndpoint: Schema.NonEmptyString,
    driver: Schema.NonEmptyString,
  }),
);
type StoredGrant = typeof StoredGrant.Type;
const decodeGrant = Schema.decodeUnknownOption(StoredGrant);
const encodeGrant = Schema.encodeEffect(StoredGrant);
const decodeResponse = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      access_token: Token,
      refresh_token: Schema.optional(Token),
      expires_in: Schema.optional(
        Schema.Union([Schema.Int, Schema.String.check(Schema.isPattern(/^\d+$/))]),
      ),
      token_type: Schema.optional(Schema.NonEmptyString),
      scope: Schema.optional(Schema.String),
      ok: Schema.optional(Schema.Boolean),
      error: Schema.optional(Schema.Unknown),
    }),
  ),
);
const encodeFields = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)),
);

const grantKey = (input: Parameters<typeof botConnectionOAuthGrantKey>[0]) =>
  Effect.try({
    try: () => botConnectionOAuthGrantKey(input),
    catch: BotOAuthError.fromCause("INVALID_CONFIG"),
  });

const parseUrl = (value: string, redirect = false) => {
  const url = URL.parse(value);
  if (!url || url.username || url.password || url.hash) return null;
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(redirect && loopback && url.protocol === "http:")) return null;
  for (const name of url.searchParams.keys()) {
    if (
      /^(client_secret|code|code_verifier|access_token|refresh_token|id_token|token|api[_-]?key)$/i.test(
        name,
      )
    ) {
      return null;
    }
  }
  return url;
};

const status = (
  connectionId: string,
  state: BotConnectionOAuthStatus["state"],
  expiresAt: number | null = null,
  errorCode: BotOAuthError["code"] | null = null,
): BotConnectionOAuthStatus => ({
  connectionId: BotConnectionId.make(connectionId),
  state,
  authorizationUrl: null,
  expiresAt: expiresAt === null ? null : DateTime.formatIso(DateTime.makeUnsafe(expiresAt)),
  errorCode,
});

export class BotConnectionOAuth extends Context.Service<
  BotConnectionOAuth,
  {
    readonly startOAuth: (
      input: StartInput,
    ) => Effect.Effect<BotConnectionOAuthStatus, BotOAuthError>;
    readonly handleCallback: (
      input: CallbackInput,
    ) => Effect.Effect<
      GrantHandle & { readonly expiresAt: string | null; readonly scope: string | null },
      BotOAuthError
    >;
    readonly getStatus: (connectionId: string) => Effect.Effect<BotConnectionOAuthStatus>;
    readonly cancelOAuth: (connectionId: string) => Effect.Effect<BotConnectionOAuthStatus>;
    readonly disconnectOAuth: (
      input: GrantHandle,
      retireOnly?: boolean,
    ) => Effect.Effect<BotConnectionOAuthStatus, BotOAuthError>;
    readonly getValidAccessToken: (
      input: GrantHandle & OAuthClient,
    ) => Effect.Effect<string, BotOAuthError>;
  }
>()("@t3tools/tasks-server/botConnections/BotConnectionOAuth") {}

export const makeBotConnectionOAuth = Effect.fn("BotConnectionOAuth.make")(function* (
  options: { readonly pendingTtlMs?: number } = {},
) {
  const backend = yield* BotSecretBackend;
  const http = yield* BotSafeHttpClient;
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
  const grantLock = yield* KeyedLock.make<string>();
  const expirations = yield* FiberMap.make<string>();
  const pending = new Map<string, PendingAttempt>();
  const connections = new Map<string, ConnectionState>();
  const ttl = options.pendingTtlMs ?? PENDING_TTL_MS;

  const clear = (connectionId: string) => {
    const state = connections.get(connectionId)?.pendingState;
    if (state !== undefined) pending.delete(state);
    connections.delete(connectionId);
  };

  const failAttempt = (connectionId: string, state: string, code: BotOAuthError["code"]) => {
    const current = connections.get(connectionId);
    if (current?.pendingState !== state) return;
    pending.delete(state);
    connections.set(connectionId, {
      agentId: current.agentId,
      storeKey: current.storeKey,
      status: status(connectionId, "error", null, code),
    });
  };

  // Abandoned attempts must lose their verifier and client secret even if nobody polls again.
  const expire = (state: string) =>
    Effect.sleep(ttl).pipe(
      Effect.andThen(
        Effect.sync(() => {
          const attempt = pending.get(state);
          if (attempt) failAttempt(attempt.connectionId, state, "EXPIRED_STATE");
        }),
      ),
    );

  const startOAuth = Effect.fn("BotConnectionOAuth.startOAuth")(function* (input: StartInput) {
    const storeKey = versionedOAuthKey(
      yield* grantKey(input),
      Buffer.from(yield* random.randomBytes(16)).toString("hex"),
    );
    const url = parseUrl(input.authorizationEndpoint);
    if (
      !url ||
      !parseUrl(input.tokenEndpoint) ||
      !parseUrl(input.redirectUri, true) ||
      (input.resource && /^https?:/i.test(input.resource) && !parseUrl(input.resource, true)) ||
      !input.clientId.trim() ||
      input.clientSecret?.isWellFormed() === false ||
      !input.actorSessionId.trim() ||
      !input.driver.trim() ||
      !Number.isSafeInteger(input.connectionRevision) ||
      !Number.isSafeInteger(ttl) ||
      ttl <= 0
    ) {
      return yield* new BotOAuthError({ code: "INVALID_CONFIG" });
    }
    const state = Base64Url.encode(yield* random.randomBytes(32));
    const codeVerifier = Base64Url.encode(yield* random.randomBytes(32));
    const challenge = yield* digest.digest(Digest.sha256, new TextEncoder().encode(codeVerifier));
    const params = url.searchParams;
    params.set("response_type", "code");
    params.set("client_id", input.clientId);
    params.set("redirect_uri", input.redirectUri);
    params.set("state", state);
    params.set("code_challenge", Base64Url.encode(challenge));
    params.set("code_challenge_method", "S256");
    params.delete("scope");
    params.delete("resource");
    if (input.scopes.length) {
      const separator = input.driver === "slack" || input.driver === "linear" ? "," : " ";
      params.set("scope", input.scopes.join(separator));
    }
    if (input.resource) params.set("resource", input.resource);
    if (input.driver === "google") {
      params.set("access_type", "offline");
      params.set("prompt", "consent");
    } else if (input.driver === "jira") {
      params.set("audience", "api.atlassian.com");
      params.set("prompt", "consent");
    } else if (input.driver === "notion") {
      params.set("owner", "user");
    }
    const authorizationUrl = url.toString();
    if (
      authorizationUrl.length > 2048 ||
      (input.clientSecret &&
        redactSecretValues(authorizationUrl, input.clientSecret) !== authorizationUrl)
    ) {
      return yield* new BotOAuthError({ code: "INVALID_CONFIG" });
    }
    const expiresAt = (yield* Clock.currentTimeMillis) + ttl;
    if (Option.isNone(DateTime.make(expiresAt)))
      return yield* new BotOAuthError({ code: "INVALID_CONFIG" });
    const result = status(input.connectionId, "pending", expiresAt);
    yield* FiberMap.run(expirations, input.connectionId, expire(state));
    clear(input.connectionId);
    pending.set(state, { ...input, scopes: [...input.scopes], storeKey, codeVerifier, expiresAt });
    // Only the initiating session receives the one-time authorization URL.
    connections.set(input.connectionId, {
      agentId: input.agentId,
      storeKey,
      pendingState: state,
      status: result,
    });
    return { ...result, authorizationUrl };
  });

  const tokenRequest = Effect.fn("BotConnectionOAuth.tokenRequest")(function* (
    binding: PendingAttempt | StoredGrant,
    clientSecret: string | undefined,
    fields: Record<string, string>,
  ) {
    const { driver, issuer, tokenEndpoint, clientId } = binding;
    const resource = binding.resource ?? null;
    const previous = "accessToken" in binding ? binding : undefined;
    if (clientSecret?.isWellFormed() === false)
      return yield* new BotOAuthError({ code: "INVALID_CONFIG" });
    if (resource) fields.resource = resource;
    const json = driver === "notion" || driver === "jira";
    const headers: Record<string, string> = {
      accept: "application/json",
      "content-type": json ? "application/json" : "application/x-www-form-urlencoded",
    };
    if (driver === "notion" && clientSecret) {
      headers.authorization = `Basic ${Base64.encode(`${clientId}:${clientSecret}`)}`;
    } else {
      fields.client_id = clientId;
      if (clientSecret) fields.client_secret = clientSecret;
    }
    const body = json
      ? yield* encodeFields(fields).pipe(Effect.mapError(BotOAuthError.fromCause("INVALID_CONFIG")))
      : new URLSearchParams(fields).toString();
    const response = yield* http
      .request({
        url: tokenEndpoint,
        method: "POST",
        headers,
        body,
        allowAuthorization: headers.authorization !== undefined,
        maxResponseBytes: 256 * 1024,
      })
      .pipe(Effect.mapError(BotOAuthError.fromCause("TOKEN_REQUEST_FAILED")));
    if (response.status < 200 || response.status >= 300) {
      return yield* new BotOAuthError({ code: "TOKEN_REJECTED" });
    }
    const decoded = decodeResponse(response.bodyText);
    if (Option.isNone(decoded) || decoded.value.ok === false || decoded.value.error !== undefined) {
      return yield* new BotOAuthError({ code: "INVALID_TOKEN_RESPONSE" });
    }
    const token = decoded.value;
    const now = yield* Clock.currentTimeMillis;
    const expiresAt = token.expires_in === undefined ? null : now + Number(token.expires_in) * 1000;
    if (expiresAt !== null && (expiresAt < now || Option.isNone(DateTime.make(expiresAt)))) {
      return yield* new BotOAuthError({ code: "INVALID_TOKEN_RESPONSE" });
    }
    const refreshToken = token.refresh_token ?? previous?.refreshToken ?? null;
    const scope =
      token.scope ?? ("scopes" in binding ? binding.scopes.join(" ") || null : binding.scope);
    return {
      accessToken: token.access_token,
      refreshToken,
      expiresAt,
      tokenType: token.token_type ?? previous?.tokenType ?? "Bearer",
      scope:
        scope === null
          ? null
          : redactSecretValues(scope, [
              token.access_token,
              refreshToken ?? "",
              previous?.refreshToken ?? "",
              previous?.accessToken ?? "",
              clientSecret ?? "",
              "actorSessionId" in binding ? binding.actorSessionId : "",
              fields.code ?? "",
              fields.code_verifier ?? "",
            ]),
      issuer,
      resource,
      driver,
      tokenEndpoint,
      clientId,
    } satisfies StoredGrant;
  });

  const save = Effect.fn("BotConnectionOAuth.save")(function* (
    storeKey: string,
    grant: StoredGrant,
  ) {
    yield* encodeGrant(grant).pipe(
      Effect.flatMap((value) => backend.set(storeKey, value)),
      Effect.mapError(BotOAuthError.fromCause("GRANT_SAVE_FAILED")),
    );
  });

  const read = Effect.fn("BotConnectionOAuth.read")(function* (input: GrantHandle) {
    const value = yield* backend
      .get(input.storeKey)
      .pipe(Effect.mapError(BotOAuthError.fromCause("GRANT_READ_FAILED")));
    if (value === null) return null;
    const decoded = decodeGrant(value);
    if (Option.isNone(decoded)) return yield* new BotOAuthError({ code: "INVALID_GRANT" });
    const grant = decoded.value;
    if (grant.expiresAt !== null && Option.isNone(DateTime.make(grant.expiresAt))) {
      return yield* new BotOAuthError({ code: "INVALID_GRANT" });
    }
    const expected = yield* grantKey({ ...input, issuer: grant.issuer, resource: grant.resource });
    if (!matchesOAuthKey(expected, input.storeKey))
      return yield* new BotOAuthError({ code: "GRANT_MISMATCH" });
    return grant;
  });

  const handleCallback = Effect.fn("BotConnectionOAuth.handleCallback")(function* (
    input: CallbackInput,
  ) {
    const attempt = pending.get(input.state);
    if (!attempt) return yield* new BotOAuthError({ code: "UNKNOWN_STATE" });
    pending.delete(input.state);
    const { agentId, connectionId, storeKey } = attempt;
    return yield* Effect.gen(function* () {
      yield* FiberMap.remove(expirations, connectionId);
      if ((yield* Clock.currentTimeMillis) >= attempt.expiresAt) {
        return yield* new BotOAuthError({ code: "EXPIRED_STATE" });
      }
      if (input.driver !== attempt.driver)
        return yield* new BotOAuthError({ code: "DRIVER_MISMATCH" });
      if (input.expectedRedirectUri !== attempt.redirectUri)
        return yield* new BotOAuthError({ code: "REDIRECT_URI_MISMATCH" });
      if (input.currentConnectionRevision !== attempt.connectionRevision)
        return yield* new BotOAuthError({ code: "REVISION_MISMATCH" });
      if (input.error !== undefined)
        return yield* new BotOAuthError({ code: "AUTHORIZATION_DENIED" });
      if (!input.code?.trim() || !input.code.isWellFormed())
        return yield* new BotOAuthError({ code: "MISSING_CODE" });
      const grant = yield* tokenRequest(attempt, attempt.clientSecret, {
        grant_type: "authorization_code",
        code: input.code,
        code_verifier: attempt.codeVerifier,
        redirect_uri: attempt.redirectUri,
      });
      return yield* grantLock.withLock(
        storeKey,
        Effect.gen(function* () {
          const current = connections.get(connectionId);
          if (current?.pendingState !== input.state)
            return yield* new BotOAuthError({ code: "ATTEMPT_CANCELLED" });
          yield* save(storeKey, grant);
          const result = status(connectionId, "connected", grant.expiresAt);
          if (connections.get(connectionId) === current) {
            connections.set(connectionId, { agentId, storeKey, status: result });
          }
          return {
            connectionId,
            agentId,
            storeKey,
            expiresAt: result.expiresAt,
            scope: grant.scope,
          };
        }).pipe(Effect.uninterruptible),
      );
    }).pipe(
      Effect.tapError((error) =>
        Effect.sync(() => failAttempt(connectionId, input.state, error.code)),
      ),
      Effect.onInterrupt(() =>
        Effect.sync(() => failAttempt(connectionId, input.state, "ATTEMPT_CANCELLED")),
      ),
    );
  });

  const getStatus = Effect.fn("BotConnectionOAuth.getStatus")(function* (connectionId: string) {
    const now = yield* Clock.currentTimeMillis;
    const state = connections.get(connectionId)?.pendingState;
    if (state !== undefined) {
      const attempt = pending.get(state);
      if (attempt && attempt.expiresAt <= now) failAttempt(connectionId, state, "EXPIRED_STATE");
    }
    return connections.get(connectionId)?.status ?? status(connectionId, "idle");
  });

  const cancelOAuth = Effect.fn("BotConnectionOAuth.cancelOAuth")(function* (connectionId: string) {
    const current = connections.get(connectionId);
    if (!current || current.status.state === "connected") return yield* getStatus(connectionId);
    return yield* grantLock.withLock(
      current.storeKey,
      Effect.gen(function* () {
        if (connections.get(connectionId) === current) {
          clear(connectionId);
          yield* FiberMap.remove(expirations, connectionId);
        }
        return yield* getStatus(connectionId);
      }),
    );
  });

  const disconnectOAuth = Effect.fn("BotConnectionOAuth.disconnectOAuth")(
    function* (input: GrantHandle, retireOnly = false) {
      const { connectionId, agentId, storeKey } = input;
      const grant = yield* read(input);
      const current = connections.get(connectionId);
      if (
        grant === null &&
        current &&
        (current.agentId !== agentId || current.storeKey !== storeKey)
      ) {
        return yield* new BotOAuthError({ code: "GRANT_MISMATCH" });
      }
      if (grant !== null) {
        yield* backend
          .remove(storeKey)
          .pipe(Effect.mapError(BotOAuthError.fromCause("GRANT_REMOVE_FAILED")));
      }
      if (
        connections.get(connectionId) === current &&
        current?.agentId === agentId &&
        (current.storeKey === storeKey || (!retireOnly && current.pendingState !== undefined))
      ) {
        clear(connectionId);
        yield* FiberMap.remove(expirations, connectionId);
      }
      return status(connectionId, "idle");
    },
    (effect, input) => grantLock.withLock(input.storeKey, Effect.uninterruptible(effect)),
  );

  const loadForClient = Effect.fn("BotConnectionOAuth.loadForClient")(function* (
    input: GrantHandle & OAuthClient,
  ) {
    const grant = yield* read(input);
    if (!grant) return yield* new BotOAuthError({ code: "GRANT_NOT_FOUND" });
    if (grant.clientId !== input.clientId || grant.tokenEndpoint !== input.tokenEndpoint) {
      return yield* new BotOAuthError({ code: "GRANT_MISMATCH" });
    }
    return grant;
  });

  const recordGrantStatus = (input: GrantHandle, result: BotConnectionOAuthStatus) => {
    const { agentId, connectionId, storeKey } = input;
    const current = connections.get(connectionId);
    if (current && (current.storeKey !== storeKey || current.pendingState !== undefined)) return;
    connections.set(connectionId, { agentId, storeKey, status: result });
  };

  const refresh = Effect.fn("BotConnectionOAuth.refresh")(function* (
    input: GrantHandle & OAuthClient,
    grant: StoredGrant,
  ) {
    if (!grant.refreshToken) return yield* new BotOAuthError({ code: "TOKEN_EXPIRED" });
    const rotated = yield* tokenRequest(grant, input.clientSecret, {
      grant_type: "refresh_token",
      refresh_token: grant.refreshToken,
    });
    // The issuer may already have retired the previous credential. Only retry the idempotent save.
    yield* save(input.storeKey, rotated).pipe(Effect.retry({ times: 1 }));
    if (rotated.expiresAt !== null && rotated.expiresAt <= (yield* Clock.currentTimeMillis)) {
      return yield* new BotOAuthError({ code: "TOKEN_EXPIRED" });
    }
    return rotated;
  });

  const getValidAccessToken = Effect.fn("BotConnectionOAuth.getValidAccessToken")(function* (
    input: GrantHandle & OAuthClient,
  ) {
    const first = yield* loadForClient(input);
    const now = yield* Clock.currentTimeMillis;
    if (first.expiresAt === null || first.expiresAt > now + REFRESH_SKEW_MS) {
      if (!connections.has(input.connectionId)) {
        recordGrantStatus(input, status(input.connectionId, "connected", first.expiresAt));
      }
      return first.accessToken;
    }
    return yield* grantLock.withLock(
      input.storeKey,
      Effect.gen(function* () {
        // Another caller may have already rotated this single-use refresh token while we waited.
        const grant = yield* loadForClient(input);
        const time = yield* Clock.currentTimeMillis;
        const renewed =
          grant.accessToken !== first.accessToken ||
          grant.refreshToken !== first.refreshToken ||
          grant.expiresAt !== first.expiresAt;
        if (grant.expiresAt === null || grant.expiresAt > time + (renewed ? 0 : REFRESH_SKEW_MS))
          return grant.accessToken;
        const rotated = yield* refresh(input, grant).pipe(
          Effect.tapError((error) =>
            Effect.sync(() =>
              recordGrantStatus(input, status(input.connectionId, "error", null, error.code)),
            ),
          ),
        );
        recordGrantStatus(input, status(input.connectionId, "connected", rotated.expiresAt));
        return rotated.accessToken;
      }).pipe(Effect.uninterruptible),
    );
  });

  return BotConnectionOAuth.of({
    startOAuth,
    handleCallback,
    getStatus,
    cancelOAuth,
    disconnectOAuth,
    getValidAccessToken,
  });
});

export const BotConnectionOAuthLive = Layer.effect(BotConnectionOAuth, makeBotConnectionOAuth());
