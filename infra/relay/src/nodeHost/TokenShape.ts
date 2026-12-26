import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as IdentityProvider from "../auth/IdentityProvider.ts";

// Clerk's own limits are far below these; they only bound what is decoded here.
const MAX_TOKEN_LENGTH = 8_192;
const JWT = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u;
const OPAQUE_OAUTH_TOKEN = /^oat_[A-Za-z0-9._~+/=-]{8,1024}$/u;
const OAUTH_JWT_TYPES = new Set(["at+jwt", "application/at+jwt"]);
const KEY_REFRESH_COOLDOWN_MS = 10_000;

const decodeHeader = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      alg: Schema.String,
      kid: Schema.String,
      typ: Schema.optional(Schema.String),
    }),
  ),
);
const decodeClaims = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ iss: Schema.optional(Schema.String) })),
);

const decodePart = <A>(part: string | undefined, decode: (text: string) => Option.Option<A>) => {
  const text = Base64Url.decodeString(part ?? "");
  return Result.isFailure(text) ? null : Option.getOrNull(decode(text.success));
};

/** The unverified header and issuer of a signed token, or null when it is not one. */
const readJwt = (token: string) => {
  if (token.length > MAX_TOKEN_LENGTH || !JWT.test(token)) return null;
  const [headerPart, claimsPart] = token.split(".");
  const header = decodePart(headerPart, decodeHeader);
  const claims = decodePart(claimsPart, decodeClaims);
  return header === null || claims === null ? null : { ...header, iss: claims.iss };
};

const isOAuthJwt = (jwt: { readonly typ?: string | undefined }) =>
  jwt.typ !== undefined && OAUTH_JWT_TYPES.has(jwt.typ.toLowerCase());

const sameIssuer = (left: string, right: string) =>
  left.replace(/\/+$/u, "") === right.replace(/\/+$/u, "");

/** Clerk could not be asked, or did not answer as expected. */
export class ClerkLookupFailed extends Schema.TaggedError<ClerkLookupFailed>()(
  "ClerkLookupFailed",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "The identity provider could not be asked.";
  }
}

export interface TokenGateSettings {
  /** The `iss` every signed token must name: the Clerk instance's own address. */
  readonly issuer?: string;
  /**
   * The key ids Clerk signs with now. A token naming another key is refused without asking Clerk,
   * and the list is read again at most once per cooldown, so forged key ids cannot make the relay
   * fetch Clerk's keys for each request. A new key is accepted one cooldown after Clerk adds it.
   */
  readonly loadKeyIds?: Effect.Effect<ReadonlySet<string>, ClerkLookupFailed>;
  /** Accept OAuth tokens only from these OAuth applications. `inspect` verifies a token with Clerk. */
  readonly oauth?: {
    readonly clientIds: ReadonlySet<string>;
    readonly inspect: (
      token: string,
    ) => Effect.Effect<
      { readonly sub: string; readonly clientId: string | null },
      ClerkLookupFailed
    >;
  };
}

class TokenShapeRejected extends Schema.TaggedError<TokenShapeRejected>()(
  "TokenShapeRejected",
  {},
) {
  override get message(): string {
    return "The bearer token is not one this relay's identity provider issues.";
  }
}

/**
 * Refuses a bearer token that cannot be this Clerk instance's before Clerk is asked. The relay
 * tries a failed session token again as an OAuth token, and that check is a call to Clerk's API:
 * without this, any junk in the `Authorization` header costs one outbound request.
 */
export const layer = (settings: TokenGateSettings = {}) =>
  Layer.effect(
    IdentityProvider.IdentityProvider,
    Effect.gen(function* () {
      const inner = yield* IdentityProvider.IdentityProvider;
      const rejected = (operation: IdentityProvider.IdentityProviderError["operation"]) =>
        Effect.fail(
          new IdentityProvider.IdentityProviderError({
            operation,
            cause: new TokenShapeRejected(),
          }),
        );

      const refreshGate = yield* Semaphore.make(1);
      let keyIds: ReadonlySet<string> = new Set();
      let refreshedAt = Number.NEGATIVE_INFINITY;
      const isCurrentKey = Effect.fn("relay.node.token_shape.is_current_key")(function* (
        kid: string,
      ) {
        const { loadKeyIds } = settings;
        if (loadKeyIds === undefined || keyIds.has(kid)) return true;
        return yield* refreshGate.withPermits(1)(
          Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis;
            if (keyIds.has(kid) || now - refreshedAt < KEY_REFRESH_COOLDOWN_MS) {
              return keyIds.has(kid);
            }
            refreshedAt = now;
            // Clerk unreachable: the token is refused, and the list is read again after the cooldown.
            const loaded = yield* Effect.option(loadKeyIds);
            if (Option.isSome(loaded)) keyIds = loaded.value;
            return keyIds.has(kid);
          }),
        );
      });

      /** A signed token of this instance with a current key, or null. */
      const acceptedJwt = Effect.fn("relay.node.token_shape.accepted_jwt")(function* (
        token: string,
      ) {
        const jwt = readJwt(token);
        if (jwt === null) return null;
        if (settings.issuer !== undefined && !sameIssuer(jwt.iss ?? "", settings.issuer)) {
          return null;
        }
        return (yield* isCurrentKey(jwt.kid)) ? jwt : null;
      });

      return IdentityProvider.IdentityProvider.of({
        verifySessionToken: Effect.fn("relay.node.token_shape.verify_session_token")(
          function* (token) {
            if ((yield* acceptedJwt(token)) === null)
              return yield* rejected("verify_session_token");
            return yield* inner.verifySessionToken(token);
          },
        ),
        verifyOAuthToken: Effect.fn("relay.node.token_shape.verify_oauth_token")(function* (token) {
          if (!OPAQUE_OAUTH_TOKEN.test(token)) {
            const jwt = yield* acceptedJwt(token);
            if (jwt === null || !isOAuthJwt(jwt)) return yield* rejected("verify_oauth_token");
          }
          const { oauth } = settings;
          if (oauth === undefined) return yield* inner.verifyOAuthToken(token);
          const verified = yield* oauth.inspect(token).pipe(
            Effect.mapError(
              (cause) =>
                new IdentityProvider.IdentityProviderError({
                  operation: "verify_oauth_token",
                  cause,
                }),
            ),
          );
          if (verified.clientId === null || !oauth.clientIds.has(verified.clientId)) {
            return yield* rejected("verify_oauth_token");
          }
          return { sub: verified.sub };
        }),
        getUserEmails: inner.getUserEmails,
      });
    }),
  );
