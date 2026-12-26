import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as IdentityProvider from "../auth/IdentityProvider.ts";

export interface AllowedUsersSettings {
  /** Explicit switch for a relay open to every account of the Clerk instance. */
  readonly allowAll: boolean;
  readonly userIds: ReadonlySet<string>;
  /** Addresses as `normalizeEmail` returns them; a user passes with any verified address in this set. */
  readonly emails: ReadonlySet<string>;
}

const ALLOWED_TTL_MS = 10 * 60_000;
const REFUSED_TTL_MS = 60_000;
const MAX_CACHED_USERS = 10_000;

class UserNotAllowed extends Schema.TaggedError<UserNotAllowed>()("UserNotAllowed", {}) {
  override get message(): string {
    return "This account is not on the relay's allowed users list.";
  }
}

/**
 * Folds A to Z only. Unicode lower-casing maps other letters onto ASCII ones (the Kelvin sign
 * becomes `k`), which would let a different address match a listed one.
 */
export const normalizeEmail = (email: string): string =>
  email.trim().replaceAll(/[A-Z]/gu, (letter) => letter.toLowerCase());

export const isOpenToNobody = (settings: AllowedUsersSettings) =>
  !settings.allowAll && settings.userIds.size === 0 && settings.emails.size === 0;

/**
 * Refuses accounts that are not on this relay's own list; with no list and no `allowAll`,
 * nobody passes. `identityProvider` covers every route that verifies a Clerk token, and
 * `isAllowed` lets the host apply the same list to relay tokens it issued earlier.
 */
export const make = Effect.fn("relay.node.allowed_users.make")(function* (
  settings: AllowedUsersSettings,
) {
  const inner = yield* IdentityProvider.IdentityProvider;
  const decisions = new Map<string, { readonly allowed: boolean; readonly until: number }>();

  const decide = Effect.fn("relay.node.allowed_users.decide")(function* (userId: string) {
    if (settings.allowAll || settings.userIds.has(userId)) return true;
    if (settings.emails.size === 0) return false;
    const now = yield* Clock.currentTimeMillis;
    const cached = decisions.get(userId);
    if (cached !== undefined && cached.until > now) return cached.allowed;
    // An unreachable identity provider refuses the request and is asked again next time.
    const emails = yield* inner.getUserEmails(userId);
    const allowed = emails.verifiedEmails.some((email) =>
      settings.emails.has(normalizeEmail(email)),
    );
    if (decisions.size >= MAX_CACHED_USERS) decisions.clear();
    decisions.set(userId, {
      allowed,
      until: now + (allowed ? ALLOWED_TTL_MS : REFUSED_TTL_MS),
    });
    return allowed;
  });

  const requireAllowed = <A extends { readonly sub?: string }>(
    operation: IdentityProvider.IdentityProviderError["operation"],
    verified: A,
  ) =>
    // A token without a subject names nobody, so it cannot be on the list.
    (verified.sub ? decide(verified.sub) : Effect.succeed(false)).pipe(
      Effect.flatMap((allowed) =>
        allowed
          ? Effect.succeed(verified)
          : Effect.fail(
              new IdentityProvider.IdentityProviderError({
                operation,
                cause: new UserNotAllowed(),
              }),
            ),
      ),
    );

  return {
    isAllowed: (userId: string) => decide(userId).pipe(Effect.orElseSucceed(() => false)),
    identityProvider: IdentityProvider.IdentityProvider.of({
      verifySessionToken: Effect.fn("relay.node.allowed_users.verify_session_token")(
        function* (token) {
          const verified = yield* inner.verifySessionToken(token);
          return yield* requireAllowed("verify_session_token", verified);
        },
      ),
      verifyOAuthToken: Effect.fn("relay.node.allowed_users.verify_oauth_token")(function* (token) {
        const verified = yield* inner.verifyOAuthToken(token);
        return yield* requireAllowed("verify_oauth_token", verified);
      }),
      getUserEmails: inner.getUserEmails,
    }),
  };
});

export const layer = (settings: AllowedUsersSettings) =>
  Layer.effect(
    IdentityProvider.IdentityProvider,
    Effect.map(make(settings), (allowed) => allowed.identityProvider),
  );
