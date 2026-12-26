// oxlint-disable effecttsgo/node-builtin-import -- The log test reads the file the relay wrote.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as IdentityProvider from "../auth/IdentityProvider.ts";
import * as AllowedUsers from "./AllowedUsers.ts";
import * as Logging from "./Logging.ts";
import * as NodeRelayConfig from "./NodeRelayConfig.ts";
import * as TokenShape from "./TokenShape.ts";

const USERS: Record<string, ReadonlyArray<string>> = {
  user_listed: [],
  user_verified: ["Owner@Example.Test"],
  user_other: ["someone@example.test"],
};

const fakeIdentity = Layer.succeed(
  IdentityProvider.IdentityProvider,
  IdentityProvider.IdentityProvider.of({
    verifySessionToken: (token) =>
      Effect.succeed(token === "no-subject" ? {} : { sub: token, aud: "t3-code-relay" }),
    verifyOAuthToken: (token) => Effect.succeed({ sub: token }),
    // Unverified addresses never reach this list: the identity provider only returns verified ones.
    getUserEmails: (userId) =>
      Effect.succeed({ primaryEmail: null, verifiedEmails: USERS[userId] ?? [] }),
  }),
);

const verify = (settings: Partial<AllowedUsers.AllowedUsersSettings>, token: string) =>
  Effect.gen(function* () {
    const identity = yield* IdentityProvider.IdentityProvider;
    const session = yield* Effect.exit(identity.verifySessionToken(token));
    const oauth = yield* Effect.exit(identity.verifyOAuthToken(token));
    return [session._tag, oauth._tag];
  }).pipe(
    Effect.provide(
      AllowedUsers.layer({
        allowAll: false,
        userIds: new Set(),
        emails: new Set(),
        ...settings,
      }).pipe(Layer.provide(fakeIdentity)),
    ),
  );

describe("Node relay allowed users", () => {
  it.effect("refuses everyone until a list is configured", () =>
    Effect.gen(function* () {
      expect(yield* verify({}, "user_listed")).toEqual(["Failure", "Failure"]);
      expect(yield* verify({}, "user_verified")).toEqual(["Failure", "Failure"]);
    }),
  );

  it.effect("admits listed user IDs and verified addresses only", () =>
    Effect.gen(function* () {
      const settings = {
        userIds: new Set(["user_listed"]),
        emails: new Set(["owner@example.test"]),
      };
      expect(yield* verify(settings, "user_listed")).toEqual(["Success", "Success"]);
      expect(yield* verify(settings, "user_verified")).toEqual(["Success", "Success"]);
      expect(yield* verify(settings, "user_other")).toEqual(["Failure", "Failure"]);
      expect(yield* verify(settings, "user_unknown")).toEqual(["Failure", "Failure"]);
    }),
  );

  it.effect("a session token without a subject is refused even when open to all", () =>
    Effect.gen(function* () {
      const [session] = yield* verify({ allowAll: true }, "no-subject");
      expect(session).toBe("Failure");
      expect(yield* verify({ allowAll: true }, "user_other")).toEqual(["Success", "Success"]);
    }),
  );
});

const baseEnv = {
  RELAY_PUBLIC_ORIGIN: "https://relay.example.test",
  RELAY_DATA_DIR: "C:/relay-data",
  CLERK_SECRET_KEY: "sk_test_notreal",
  CLERK_PUBLISHABLE_KEY: "pk_test_notreal",
};

const load = (env: Record<string, string>) =>
  NodeRelayConfig.load.pipe(
    Effect.provideService(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromEnv({ env: { ...baseEnv, ...env } }),
    ),
    Effect.exit,
  );

describe("Node relay configuration", () => {
  it.effect("defaults are closed: loopback, nobody allowed, no tunnels, push off", () =>
    Effect.gen(function* () {
      const settings = yield* Effect.flatten(load({}));
      expect(settings.listenHost).toBe("127.0.0.1");
      expect(AllowedUsers.isOpenToNobody(settings.allowedUsers)).toBe(true);
      expect(settings.cloudflare).toBeNull();
      expect(settings.relay.apns).toBeNull();
      expect(settings.relay.fcmServiceAccount).toBeUndefined();
      expect(settings.relay.clerkJwtAudience).toBe("t3-code-relay");
      expect(settings.relay.relayIssuer).toBe("https://relay.example.test");
    }),
  );

  it.effect.each([
    { name: "a listener off loopback", env: { RELAY_LISTEN_HOST: "0.0.0.0" } },
    { name: "a plain HTTP origin", env: { RELAY_PUBLIC_ORIGIN: "http://relay.example.test" } },
    { name: "an origin with a path", env: { RELAY_PUBLIC_ORIGIN: "https://example.test/relay" } },
    { name: "a token without its zone", env: { CLOUDFLARE_API_TOKEN: "cf-token-value" } },
    {
      name: "a tunnel zone that is not a domain",
      env: {
        CLOUDFLARE_API_TOKEN: "cf-token-value",
        CLOUDFLARE_ACCOUNT_ID: "acct",
        RELAY_TUNNEL_ZONE_ID: "zone",
        RELAY_TUNNEL_ZONE_NAME: "https://example.test/",
      },
    },
  ])("refuses $name", ({ env }) =>
    Effect.gen(function* () {
      const exit = yield* load(env);
      expect(exit._tag).toBe("Failure");
      expect(JSON.stringify(exit)).not.toContain("cf-token-value");
    }),
  );
});

describe("Node relay log scrubbing", () => {
  it("removes tokens, keys and addresses from a log line", () => {
    const jwt = "eyJhbGciOiJFZERTQSJ9.eyJzdWIiOiJ1c2VyXzEyMyJ9.c2lnbmF0dXJlLXZhbHVl";
    const line = JSON.stringify({
      message: `refused Authorization: Bearer ${jwt} for owner@example.test`,
      dpop: `DPoP ${jwt}`,
      connectorToken: "tunnel-connector-token-value",
      clerk: "sk_test_abcdefghijklmnop",
      url: "/v1/hooks/endpointkey1/hook-1/super-secret-token?x=1",
      pem: "-----BEGIN PRIVATE KEY-----\nMC4CAQAwBQYDK2VwBCIEIA\n-----END PRIVATE KEY-----",
    });
    const scrubbed = Logging.scrubLogLine(line);
    for (const secret of [
      jwt,
      "owner@example.test",
      "tunnel-connector-token-value",
      "sk_test_abcdefghijklmnop",
      "super-secret-token",
      "MC4CAQAwBQYDK2VwBCIEIA",
    ]) {
      expect(scrubbed).not.toContain(secret);
    }
    expect(scrubbed).toContain("/v1/hooks/endpointkey1/");
  });
});

const jwtWith = (header: Record<string, string>) =>
  `${Buffer.from(JSON.stringify(header)).toString("base64url")}.eyJzdWIiOiJ1c2VyXzEifQ.c2lnbmF0dXJl`;

describe("Node relay bearer token shape", () => {
  it.effect("asks the identity provider only about tokens it could have issued", () =>
    Effect.gen(function* () {
      const asked: Array<string> = [];
      const counting = Layer.succeed(
        IdentityProvider.IdentityProvider,
        IdentityProvider.IdentityProvider.of({
          verifySessionToken: (token) =>
            Effect.sync(() => void asked.push(`session ${token}`)).pipe(
              Effect.as({ sub: "user_1", aud: "t3-code-relay" }),
            ),
          verifyOAuthToken: (token) =>
            Effect.sync(() => void asked.push(`oauth ${token}`)).pipe(Effect.as({ sub: "user_1" })),
          getUserEmails: () => Effect.succeed({ primaryEmail: null, verifiedEmails: [] }),
        }),
      );
      const identity = yield* IdentityProvider.IdentityProvider.pipe(
        Effect.provide(TokenShape.layer.pipe(Layer.provide(counting))),
      );
      const session = jwtWith({ alg: "RS256", kid: "ins_1", typ: "JWT" });
      const oauthJwt = jwtWith({ alg: "RS256", kid: "ins_1", typ: "at+jwt" });
      const opaque = "oat_0123456789ABCDEFGHJKMNPQRS";

      for (const junk of [
        "",
        "junk",
        "a.b.c",
        "Bearer oat_0123456789ABCDEFGHJKMNPQRS",
        "oat_",
        "oat_short",
        `oat_${"x".repeat(2_000)}`,
        "sk_test_0123456789abcdef",
        jwtWith({ alg: "RS256" }),
        `${session}.extra`,
        `${"a".repeat(9_000)}.b.c`,
      ]) {
        expect((yield* Effect.exit(identity.verifySessionToken(junk)))._tag).toBe("Failure");
        expect((yield* Effect.exit(identity.verifyOAuthToken(junk)))._tag).toBe("Failure");
      }
      expect(asked).toEqual([]);

      // The relay tries every bearer token both ways: each form reaches only its own check.
      for (const token of [session, oauthJwt, opaque]) {
        yield* Effect.exit(identity.verifySessionToken(token));
        yield* Effect.exit(identity.verifyOAuthToken(token));
      }
      expect(asked).toEqual([
        `session ${session}`,
        `session ${oauthJwt}`,
        `oauth ${oauthJwt}`,
        `oauth ${opaque}`,
      ]);
    }),
  );
});

describe("Node relay log file", () => {
  it.effect("one writer takes the relay's log lines and drops secrets in query strings", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped();
      const write = Logging.makeLogFile({ directory, maxFileBytes: 1_048_576, keepFiles: 1 });
      const lines: Array<string> = [];
      const record = (line: string) => {
        lines.push(line);
        write(line);
      };
      // The line the relay writes when a webhook request runs past its deadline.
      yield* Effect.logError("relay request exceeded deadline", {
        "http.method": "POST",
        "http.url": "/v1/hooks/endpoint1/hook-1/path-token-value?token=query-token-value&x=1",
      }).pipe(Effect.provide(Logging.layer(record)));
      record('{"message":"request","path":"https://relay.example.test/v1/x?code=sign-in-code"}');

      const file = NodeFS.readFileSync(NodePath.join(directory, "relay.log"), "utf8");
      // Everything the logger wrote went through the one writer it was given.
      expect(lines).toHaveLength(2);
      expect(file.trim().split("\n")).toHaveLength(2);
      for (const secret of ["path-token-value", "query-token-value", "sign-in-code"]) {
        expect(file).not.toContain(secret);
      }
      expect(file).toContain("/v1/hooks/endpoint1/[redacted]?[redacted]");
      expect(file).toContain("https://relay.example.test/v1/x?[redacted]");
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
