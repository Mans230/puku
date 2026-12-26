import { createClerkClient } from "@clerk/backend";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";

import type * as RelayConfiguration from "../Config.ts";
import { ClerkLookupFailed } from "./TokenShape.ts";

/**
 * The address a Clerk instance signs its tokens as, which its publishable key carries:
 * `pk_live_` followed by the base64 of the instance's host and a `$`.
 */
export const issuerFromPublishableKey = (publishableKey: string): string | null => {
  const encoded = /^pk_(?:live|test)_([A-Za-z0-9+/=_-]+)$/u.exec(publishableKey.trim())?.[1];
  if (encoded === undefined) return null;
  const decoded = Buffer.from(encoded, "base64").toString("utf8");
  const host = decoded.endsWith("$") ? decoded.slice(0, -1) : "";
  return /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/u.test(host) ? `https://${host}` : null;
};

/** What the token gate reads from Clerk itself, beside the relay's own identity provider. */
export const make = (
  config: Pick<
    RelayConfiguration.RelayConfiguration["Service"],
    "clerkSecretKey" | "clerkPublishableKey" | "relayIssuer"
  >,
) => {
  const makeClient = () =>
    createClerkClient({
      secretKey: Redacted.value(config.clerkSecretKey),
      publishableKey: config.clerkPublishableKey,
    });
  return {
    loadKeyIds: Effect.tryPromise({
      try: async () => {
        const jwks = await makeClient().jwks.getJwks();
        return new Set((jwks.keys ?? []).map((key) => key.kid));
      },
      catch: (cause) => new ClerkLookupFailed({ cause }),
    }),
    /** As the relay verifies an OAuth token, keeping the OAuth application it was issued to. */
    inspectOAuthToken: (token: string) =>
      Effect.tryPromise({
        try: async () => {
          const state = await makeClient().authenticateRequest(
            new Request(config.relayIssuer, { headers: { authorization: `Bearer ${token}` } }),
            { acceptsToken: "oauth_token" },
          );
          const auth = state.toAuth();
          if (!state.isAuthenticated || !auth.userId) {
            throw new Error("OAuth token is not authenticated.");
          }
          return { sub: auth.userId, clientId: auth.clientId };
        },
        catch: (cause) => new ClerkLookupFailed({ cause }),
      }),
  };
};
