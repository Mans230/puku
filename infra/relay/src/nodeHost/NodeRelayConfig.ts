import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";

import * as RelayConfiguration from "../Config.ts";
import { type AllowedUsersSettings, normalizeEmail } from "./AllowedUsers.ts";
import { issuerFromPublishableKey } from "./ClerkInstance.ts";
import type { CloudflareApiSettings } from "./CloudflareClients.ts";

const invalid = (name: string, expected: string) =>
  new Config.ConfigError(
    new ConfigProvider.SourceError({ message: `${name} must be ${expected}.` }),
  );

const optionalString = (name: string) =>
  Config.option(Config.String(name)).pipe(
    Config.map(
      Option.flatMap((value) => (value.trim() ? Option.some(value.trim()) : Option.none())),
    ),
    Config.map(Option.getOrUndefined),
  );

const optionalRedacted = (name: string) =>
  Config.option(Config.Redacted(name)).pipe(
    Config.map(
      Option.flatMap((value) =>
        Redacted.value(value).trim()
          ? Option.some(Redacted.make(Redacted.value(value).trim()))
          : Option.none(),
      ),
    ),
    Config.map(Option.getOrUndefined),
  );

const list = (name: string) =>
  optionalString(name).pipe(
    Config.map((value) =>
      (value ?? "")
        .split(/[\s,;]+/u)
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0),
    ),
  );

const integer = (name: string, fallback: number, minimum: number) =>
  optionalString(name).pipe(
    Config.mapEffect((value) => {
      if (value === undefined) return Effect.succeed(fallback);
      const parsed = Number(value);
      return Number.isInteger(parsed) && parsed >= minimum
        ? Effect.succeed(parsed)
        : Effect.fail(invalid(name, `a whole number of at least ${minimum}`));
    }),
  );

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);

/** The origin every client and environment uses. DPoP proofs and relay tokens are bound to it. */
const publicOriginConfig = Config.String("RELAY_PUBLIC_ORIGIN").pipe(
  Config.mapEffect((value) => {
    try {
      const url = new URL(value.trim());
      if (
        url.protocol !== "https:" ||
        url.pathname !== "/" ||
        url.search !== "" ||
        url.hash !== "" ||
        url.username !== "" ||
        url.password !== ""
      ) {
        throw new Error("not a bare HTTPS origin");
      }
      return Effect.succeed(url.origin);
    } catch {
      return Effect.fail(
        invalid("RELAY_PUBLIC_ORIGIN", "an HTTPS origin such as https://relay.example.com"),
      );
    }
  }),
);

// The listener speaks plain HTTP and trusts its peer to be the reverse proxy, so it must never
// be reachable from another machine.
const listenHostConfig = optionalString("RELAY_LISTEN_HOST").pipe(
  Config.mapEffect((value) => {
    const host = value ?? "127.0.0.1";
    return LOOPBACK_HOSTS.has(host)
      ? Effect.succeed(host)
      : Effect.fail(
          invalid("RELAY_LISTEN_HOST", "a loopback address (127.0.0.1, ::1 or localhost)"),
        );
  }),
);

const cloudflareConfig = Config.all({
  apiToken: optionalRedacted("CLOUDFLARE_API_TOKEN"),
  accountId: optionalString("CLOUDFLARE_ACCOUNT_ID"),
  zoneId: optionalString("RELAY_TUNNEL_ZONE_ID"),
  zoneName: optionalString("RELAY_TUNNEL_ZONE_NAME"),
  apiBaseUrl: optionalString("CLOUDFLARE_API_BASE_URL"),
}).pipe(
  Config.mapEffect(({ apiToken, accountId, zoneId, zoneName, apiBaseUrl }) => {
    const given = [apiToken, accountId, zoneId, zoneName].filter((value) => value !== undefined);
    if (given.length === 0) return Effect.succeed(null);
    if (!apiToken || !accountId || !zoneId || !zoneName) {
      return Effect.fail(
        invalid(
          "Cloudflare tunnel configuration",
          "complete: CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, RELAY_TUNNEL_ZONE_ID and RELAY_TUNNEL_ZONE_NAME together",
        ),
      );
    }
    if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/u.test(zoneName)) {
      return Effect.fail(invalid("RELAY_TUNNEL_ZONE_NAME", "a domain name such as example.com"));
    }
    return Effect.succeed({
      api: {
        apiToken,
        accountId,
        zoneId,
        ...(apiBaseUrl === undefined ? {} : { apiBaseUrl }),
      } satisfies CloudflareApiSettings,
      zoneName,
    });
  }),
);

const allowedUsersConfig = Config.all({
  allowAll: Config.Boolean("RELAY_ALLOW_ALL_USERS").pipe(Config.withDefault(false)),
  userIds: list("RELAY_ALLOWED_USER_IDS"),
  emails: list("RELAY_ALLOWED_EMAILS"),
}).pipe(
  Config.map(({ allowAll, userIds, emails }): AllowedUsersSettings => ({
    allowAll,
    userIds: new Set(userIds),
    emails: new Set(emails.map(normalizeEmail)),
  })),
);

const apnsConfig = Effect.gen(function* () {
  if (!(yield* RelayConfiguration.apnsEnabledConfig)) return null;
  return {
    environment: yield* Config.schema(RelayConfiguration.ApnsEnvironment, "APNS_ENVIRONMENT"),
    teamId: yield* Config.String("APNS_TEAM_ID"),
    keyId: yield* Config.String("APNS_KEY_ID"),
    bundleId: yield* Config.String("APNS_BUNDLE_ID"),
    privateKey: yield* Config.Redacted("APNS_PRIVATE_KEY"),
  };
});

/**
 * Everything the Node host reads from its environment. Names the Worker deploy already uses keep
 * their meaning; `RELAY_*` names that only exist here describe the host itself.
 */
export const load = Effect.gen(function* () {
  const publicOrigin = yield* publicOriginConfig;
  const dataDir = yield* Config.NonEmptyString("RELAY_DATA_DIR");
  const cloudflare = yield* cloudflareConfig;
  const webPush = (yield* RelayConfiguration.webPushEnabledConfig)
    ? yield* RelayConfiguration.webPushCredentialsConfig
    : null;
  const fcmServiceAccount = yield* optionalRedacted("FCM_SERVICE_ACCOUNT");
  const clerkWebhookSigningSecret = yield* optionalRedacted("CLERK_WEBHOOK_SIGNING_SECRET");
  // Off unless both are set: this host has no default chat service address.
  const t3ChatLinkSecret = yield* optionalRedacted("T3CHAT_LINK_SECRET");
  const t3ChatBaseUrl = yield* optionalString("T3CHAT_URL");
  const clerkPublishableKey = yield* Config.NonEmptyString("CLERK_PUBLISHABLE_KEY");
  const clerkIssuer = issuerFromPublishableKey(clerkPublishableKey);
  if (clerkIssuer === null) {
    return yield* Effect.fail(
      invalid(
        "CLERK_PUBLISHABLE_KEY",
        "the publishable key of the Clerk instance (pk_live_... or pk_test_...)",
      ),
    );
  }
  const oauthClientIds = yield* list("RELAY_OAUTH_CLIENT_IDS");
  return {
    publicOrigin,
    dataDir,
    listenHost: yield* listenHostConfig,
    listenPort: yield* integer("RELAY_LISTEN_PORT", 8787, 1),
    trustedProxyHops: yield* integer("RELAY_TRUSTED_PROXY_HOPS", 1, 0),
    // Requests with rejected credentials one address may send per minute. 0 turns the limit off.
    authFailuresPerMinute: yield* integer("RELAY_AUTH_FAILURES_PER_MINUTE", 20, 0),
    // The API description pages are for the public deploy; a private relay answers 404 for them.
    publicDocs: yield* Config.Boolean("RELAY_PUBLIC_DOCS").pipe(Config.withDefault(false)),
    access: { windowsAccount: (yield* optionalString("RELAY_WINDOWS_ACCOUNT")) ?? null },
    // Signed tokens must name this address as their issuer. It comes from the publishable key.
    clerkIssuer,
    // The OAuth applications whose tokens are accepted. Null accepts any of the Clerk instance.
    oauthClientIds: oauthClientIds.length === 0 ? null : new Set(oauthClientIds),
    // A machine asking an account to link it, by email address, without signing in. Off: anyone
    // who knows an address could fill that account's pending requests.
    hostRequests: yield* Config.Boolean("RELAY_HOST_REQUESTS").pipe(Config.withDefault(false)),
    allowedUsers: yield* allowedUsersConfig,
    cloudflare: cloudflare?.api ?? null,
    log: {
      maxFileBytes: (yield* integer("RELAY_LOG_MAX_FILE_MB", 10, 1)) * 1_048_576,
      keepFiles: yield* integer("RELAY_LOG_KEEP_FILES", 5, 0),
    },
    backup: {
      intervalHours: yield* integer("RELAY_BACKUP_INTERVAL_HOURS", 24, 0),
      keep: yield* integer("RELAY_BACKUP_KEEP", 14, 1),
    },
    relay: {
      relayIssuer: publicOrigin,
      apns: yield* apnsConfig,
      ...(fcmServiceAccount ? { fcmServiceAccount } : {}),
      webPush,
      clerkSecretKey: yield* Config.Redacted("CLERK_SECRET_KEY"),
      clerkPublishableKey,
      clerkJwtAudience: (yield* optionalString("CLERK_JWT_AUDIENCE")) ?? "t3-code-relay",
      ...(clerkWebhookSigningSecret ? { clerkWebhookSigningSecret } : {}),
      managedEndpointBaseDomain: cloudflare?.zoneName,
      managedEndpointNamespace: (yield* optionalString("RELAY_TUNNEL_NAMESPACE")) ?? "prod",
      managedEndpointCleanupMode: yield* RelayConfiguration.managedEndpointCleanupModeConfig,
      legacyManagedEndpointCleanupMode:
        yield* RelayConfiguration.legacyManagedEndpointCleanupModeConfig,
      ...(t3ChatLinkSecret && t3ChatBaseUrl
        ? { t3Chat: { baseUrl: t3ChatBaseUrl, linkSecret: t3ChatLinkSecret } }
        : {}),
    } satisfies Omit<
      RelayConfiguration.RelayConfiguration["Service"],
      "cloudMintPrivateKey" | "cloudMintPublicKey" | "apnsDeliveryJobSigningSecret"
    >,
  };
});

export type RelayNodeSettings = Effect.Success<typeof load>;
