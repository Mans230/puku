import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import * as IdentityProvider from "../auth/IdentityProvider.ts";

// Clerk's own limits are far below these; they only bound what is decoded here.
const MAX_TOKEN_LENGTH = 8_192;
const JWT = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u;
const OPAQUE_OAUTH_TOKEN = /^oat_[A-Za-z0-9._~+/=-]{8,1024}$/u;
const OAUTH_JWT_TYPES = new Set(["at+jwt", "application/at+jwt"]);

const JwtHeader = Schema.fromJsonString(
  Schema.Struct({
    alg: Schema.String,
    kid: Schema.String,
    typ: Schema.optional(Schema.String),
  }),
);
const decodeJwtHeader = Schema.decodeUnknownOption(JwtHeader);

const jwtHeader = (token: string) => {
  if (token.length > MAX_TOKEN_LENGTH || !JWT.test(token)) return null;
  const header = Base64Url.decodeString(token.slice(0, token.indexOf(".")));
  if (Result.isFailure(header)) return null;
  return Option.getOrNull(decodeJwtHeader(header.success));
};

/** A signed token with a key id: the only form a Clerk session token takes. */
const looksLikeSessionToken = (token: string): boolean => jwtHeader(token) !== null;

/** Clerk's two OAuth access token forms: `oat_` followed by an opaque value, or a signed `at+jwt`. */
const looksLikeOAuthToken = (token: string): boolean => {
  if (OPAQUE_OAUTH_TOKEN.test(token)) return true;
  const typ = jwtHeader(token)?.typ;
  return typ !== undefined && OAUTH_JWT_TYPES.has(typ.toLowerCase());
};

class TokenShapeRejected extends Schema.TaggedError<TokenShapeRejected>()(
  "TokenShapeRejected",
  {},
) {
  override get message(): string {
    return "The bearer token is not in a form the identity provider issues.";
  }
}

/**
 * Refuses a bearer token that cannot be Clerk's before Clerk is asked. The relay tries a failed
 * session token again as an OAuth token, and that check is a call to Clerk's API: without this,
 * any junk in the `Authorization` header costs one outbound request.
 */
export const layer = Layer.effect(
  IdentityProvider.IdentityProvider,
  Effect.gen(function* () {
    const inner = yield* IdentityProvider.IdentityProvider;
    const rejected = (operation: IdentityProvider.IdentityProviderError["operation"]) =>
      Effect.fail(
        new IdentityProvider.IdentityProviderError({ operation, cause: new TokenShapeRejected() }),
      );
    return IdentityProvider.IdentityProvider.of({
      verifySessionToken: Effect.fn("relay.node.token_shape.verify_session_token")(
        function* (token) {
          if (!looksLikeSessionToken(token)) return yield* rejected("verify_session_token");
          return yield* inner.verifySessionToken(token);
        },
      ),
      verifyOAuthToken: Effect.fn("relay.node.token_shape.verify_oauth_token")(function* (token) {
        if (!looksLikeOAuthToken(token)) return yield* rejected("verify_oauth_token");
        return yield* inner.verifyOAuthToken(token);
      }),
      getUserEmails: inner.getUserEmails,
    });
  }),
);
