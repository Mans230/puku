import { assert, it } from "@effect/vitest";
import type { SecretReference } from "@t3tools/contracts";
import type { BotConnectionCredentialWrite } from "@t3tools/tasks-contracts/v1";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";

import {
  SecretStorePersistError,
  SecretStoreReadError,
  SecretStoreRemoveError,
  ServerSecretStore,
} from "../../../../apps/server/src/auth/ServerSecretStore.ts";
import { SecretResolver as CoreSecretResolver } from "../../../secret-provider-core/src/server/SecretResolver.ts";
import {
  BotConnectionSecrets,
  BotConnectionSecretsError,
  BotSecretBackend,
  BotSecretBackendFromServerLive,
  botConnectionOAuthGrantKey,
  botConnectionSecretStoreKey,
  layer as BotConnectionSecretsLive,
  redactSecretValues,
  redactUnknownRecord,
  summarizeCredentialSlots,
  type BotConnectionSecretRecord,
  type BotConnectionSecretRecordInput,
  type StageBotConnectionCredentialsInput,
} from "./BotConnectionSecrets.ts";

const ISO_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const REDACTED = "[REDACTED]";

const expectedReference = (provider: string, reference: string): SecretReference =>
  ({ provider, reference }) as unknown as SecretReference;

const captureError = (run: () => unknown): BotConnectionSecretsError => {
  try {
    run();
  } catch (error) {
    assert.instanceOf(error, BotConnectionSecretsError);
    return error as BotConnectionSecretsError;
  }
  throw new Error("Expected BotConnectionSecretsError");
};

const expectFailure = <A, E>(result: Result.Result<A, E>): E => {
  if (Result.isFailure(result)) return result.failure;
  throw new Error("Expected the effect to fail");
};

const expectSecretsFailure = <A>(
  result: Result.Result<A, BotConnectionSecretsError>,
): BotConnectionSecretsError => {
  const error = expectFailure(result);
  assert.instanceOf(error, BotConnectionSecretsError);
  return error;
};

const withoutTimestamps = (records: ReadonlyArray<BotConnectionSecretRecord>) =>
  records.map(({ slot, revision, storeKey, sourceKind }) => ({
    slot,
    revision,
    storeKey,
    sourceKind,
  }));

const makeMemoryBackend = () => {
  const values = new Map<string, string>();
  const references = new Map<string, string | null>();
  const setCalls: Array<{ readonly key: string; readonly value: string }> = [];
  const getCalls: Array<string> = [];
  const removeCalls: Array<string> = [];
  const resolveReferenceCalls: Array<string> = [];
  const failingSetKeys = new Set<string>();
  const failingRemoveKeys = new Set<string>();
  const failingGetKeys = new Set<string>();

  const backend: BotSecretBackend["Service"] = {
    get: (key) =>
      Effect.gen(function* () {
        getCalls.push(key);
        if (failingGetKeys.has(key)) {
          return yield* new BotConnectionSecretsError({
            operation: "test-memory-backend-get",
            reason: "get-failed",
          });
        }
        return values.get(key) ?? null;
      }),
    set: (key, value) =>
      Effect.gen(function* () {
        setCalls.push({ key, value });
        if (failingSetKeys.has(key)) {
          return yield* new BotConnectionSecretsError({
            operation: "test-memory-backend-set",
            reason: "set-failed",
          });
        }
        values.set(key, value);
      }),
    remove: (key) =>
      Effect.gen(function* () {
        removeCalls.push(key);
        if (failingRemoveKeys.has(key)) {
          return yield* new BotConnectionSecretsError({
            operation: "test-memory-backend-remove",
            reason: "remove-failed",
          });
        }
        values.delete(key);
      }),
    resolveReference: (reference) =>
      Effect.sync(() => {
        resolveReferenceCalls.push(reference);
        return references.get(reference) ?? null;
      }),
  };

  return {
    layer: Layer.succeed(BotSecretBackend, backend),
    values,
    references,
    setCalls,
    getCalls,
    removeCalls,
    resolveReferenceCalls,
    failingSetKeys,
    failingRemoveKeys,
    failingGetKeys,
  };
};

const makeSecretsHarness = () => {
  const backend = makeMemoryBackend();
  const layer = BotConnectionSecretsLive.pipe(Layer.provide(backend.layer));
  return { backend, layer };
};

const makeServerLiveHarness = () => {
  const stored = new Map<string, Uint8Array>();
  const storeCalls: Array<string> = [];
  const readCalls: Array<ReadonlyArray<SecretReference>> = [];
  const providerValues = new Map<string, string | undefined>();
  const failures: {
    get?: SecretStoreReadError;
    set?: SecretStorePersistError;
    remove?: SecretStoreRemoveError;
  } = {};

  const store: ServerSecretStore["Service"] = {
    get: (name) =>
      Effect.gen(function* () {
        storeCalls.push(`get:${name}`);
        const failure = failures.get;
        if (failure !== undefined) return yield* failure;
        const value = stored.get(name);
        return value === undefined ? Option.none<Uint8Array>() : Option.some(value);
      }),
    set: (name, value) =>
      Effect.gen(function* () {
        storeCalls.push(`set:${name}`);
        const failure = failures.set;
        if (failure !== undefined) return yield* failure;
        stored.set(name, value);
      }),
    create: (name, value) =>
      Effect.gen(function* () {
        storeCalls.push(`create:${name}`);
        const failure = failures.set;
        if (failure !== undefined) return yield* failure;
        stored.set(name, value);
      }),
    getOrCreateRandom: (name, bytes) =>
      Effect.sync(() => {
        storeCalls.push(`getOrCreateRandom:${name}`);
        const existing = stored.get(name);
        if (existing !== undefined) return existing;
        const created = new Uint8Array(bytes);
        stored.set(name, created);
        return created;
      }),
    remove: (name) =>
      Effect.gen(function* () {
        storeCalls.push(`remove:${name}`);
        const failure = failures.remove;
        if (failure !== undefined) return yield* failure;
        stored.delete(name);
      }),
  };

  const resolver: CoreSecretResolver["Service"] = {
    read: (references) =>
      Effect.sync(() => {
        readCalls.push(references);
        return references.map((reference) =>
          providerValues.get(`${reference.provider}:${reference.reference}`),
        );
      }),
    invalidate: () => Effect.void,
    label: () => Effect.succeed("test-provider"),
  };

  const backendLayer = BotSecretBackendFromServerLive.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(ServerSecretStore, store),
        Layer.succeed(CoreSecretResolver, resolver),
      ),
    ),
  );

  return { stored, storeCalls, readCalls, providerValues, failures, store, resolver, backendLayer };
};

it("botConnectionSecretStoreKey builds connection, slot, and revision scoped keys", () => {
  assert.equal(
    botConnectionSecretStoreKey("conn_1", "slack.bot-token", 3),
    "bot-connection-conn_1-slack.bot-token-3",
  );
  assert.notEqual(
    botConnectionSecretStoreKey("conn_1", "botToken", 1),
    botConnectionSecretStoreKey("conn_2", "botToken", 1),
  );
  assert.notEqual(
    botConnectionSecretStoreKey("conn_1", "botToken", 1),
    botConnectionSecretStoreKey("conn_1", "signingSecret", 1),
  );
  assert.notEqual(
    botConnectionSecretStoreKey("conn_1", "botToken", 1),
    botConnectionSecretStoreKey("conn_1", "botToken", 2),
  );
  const longestConnectionId = "c".repeat(128);
  const longestSlot = "s".repeat(64);
  assert.equal(
    botConnectionSecretStoreKey(longestConnectionId, longestSlot, 99),
    `bot-connection-${longestConnectionId}-${longestSlot}-99`,
  );
});

it("botConnectionSecretStoreKey rejects traversal, separators, and invalid revisions", () => {
  const invalidConnectionIds = [
    "",
    ".",
    "..",
    "conn..1",
    "conn/1",
    "conn\\1",
    "conn 1",
    "conn\0 1",
    "c".repeat(129),
  ];
  for (const connectionId of invalidConnectionIds) {
    const error = captureError(() => botConnectionSecretStoreKey(connectionId, "slot", 1));
    assert.equal(error.operation, "botConnectionSecretStoreKey");
    assert.equal(error.reason, "invalid-connection-id");
  }
  const invalidSlots = ["", ".", "..", "slot..1", "slot/1", "slot\\1", "slot 1", "s".repeat(65)];
  for (const slot of invalidSlots) {
    const error = captureError(() => botConnectionSecretStoreKey("conn_1", slot, 1));
    assert.equal(error.operation, "botConnectionSecretStoreKey");
    assert.equal(error.reason, "invalid-slot");
  }
  const invalidRevisions = [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY];
  for (const revision of invalidRevisions) {
    const error = captureError(() => botConnectionSecretStoreKey("conn_1", "slot", revision));
    assert.equal(error.operation, "botConnectionSecretStoreKey");
    assert.equal(error.reason, "invalid-revision");
  }
  const stringRevisionError = captureError(() =>
    botConnectionSecretStoreKey("conn_1", "slot", "2" as unknown as number),
  );
  assert.equal(stringRevisionError.reason, "invalid-revision");
  assert.equal(
    stringRevisionError.message,
    "Bot connection secret operation botConnectionSecretStoreKey failed: invalid-revision.",
  );
});

it("botConnectionOAuthGrantKey isolates grants per agent for the same issuer and resource", () => {
  const shared = {
    connectionId: "slack-conn-1",
    issuer: "https://slack.com/oauth/v2/authorize",
    resource: "https://mcp.example.com/slack",
  };
  const botA = botConnectionOAuthGrantKey({ agentId: "bot-a", ...shared });
  const botB = botConnectionOAuthGrantKey({ agentId: "bot-b", ...shared });

  assert.notEqual(botA, botB);
  assert.equal(botA, botConnectionOAuthGrantKey({ agentId: "bot-a", ...shared }));
  assert.include(botA, "bot-a");
  assert.include(botA, "slack-conn-1");
  assert.notInclude(botA, shared.issuer);
  assert.notInclude(botA, shared.resource);
  assert.match(botA, /^bot-connection-oauth-bot-a-[0-9a-f]{8}-slack-conn-1-[0-9a-f]{64}$/);

  assert.notEqual(
    botA,
    botConnectionOAuthGrantKey({
      agentId: "bot-a",
      connectionId: shared.connectionId,
      issuer: "https://github.com/login/oauth/authorize",
      resource: shared.resource,
    }),
  );
  assert.notEqual(
    botA,
    botConnectionOAuthGrantKey({
      agentId: "bot-a",
      connectionId: shared.connectionId,
      issuer: shared.issuer,
      resource: "https://mcp.example.com/github",
    }),
  );
  assert.notEqual(
    botA,
    botConnectionOAuthGrantKey({
      agentId: "bot-a",
      connectionId: shared.connectionId,
      issuer: shared.issuer,
    }),
  );
  assert.notEqual(
    botA,
    botConnectionOAuthGrantKey({
      agentId: "bot-a",
      connectionId: "slack-conn-2",
      issuer: shared.issuer,
      resource: shared.resource,
    }),
  );
});

it("botConnectionOAuthGrantKey sanitizes agent IDs without enabling collisions or path escapes", () => {
  const agentIds = [
    "bot/with:slashes",
    "../evil",
    "spaces and 🎉",
    "a".repeat(300),
    "UPPER.lower_1",
  ];
  for (const agentId of agentIds) {
    const key = botConnectionOAuthGrantKey({
      agentId,
      connectionId: "conn-1",
      issuer: "https://issuer.example.com/authorize",
      resource: "https://resource.example.com/mcp",
    });
    assert.match(key, /^[A-Za-z0-9._-]+$/);
    assert.notInclude(key, "..");
    assert.notInclude(key, "\\");
    assert.notInclude(key, "\0");
    assert.isTrue(key.length <= 251);
  }

  const maxLengthKey = botConnectionOAuthGrantKey({
    agentId: "a".repeat(500),
    connectionId: "c".repeat(128),
    issuer: `https://issuer.example.com/${"i".repeat(2000)}`,
    resource: `https://resource.example.com/${"r".repeat(2000)}`,
  });
  assert.isTrue(maxLengthKey.length + ".bin".length <= 255);

  assert.notEqual(
    botConnectionOAuthGrantKey({
      agentId: "bot a",
      connectionId: "conn-1",
      issuer: "https://issuer.example.com",
    }),
    botConnectionOAuthGrantKey({
      agentId: "bot_a",
      connectionId: "conn-1",
      issuer: "https://issuer.example.com",
    }),
  );

  const invalidInputs: ReadonlyArray<{
    readonly input: Parameters<typeof botConnectionOAuthGrantKey>[0];
    readonly reason: string;
  }> = [
    {
      input: { agentId: "", connectionId: "conn-1", issuer: "https://issuer.example.com" },
      reason: "invalid-agent-id",
    },
    {
      input: { agentId: "   ", connectionId: "conn-1", issuer: "https://issuer.example.com" },
      reason: "invalid-agent-id",
    },
    {
      input: { agentId: "bot-a", connectionId: "bad/id", issuer: "https://issuer.example.com" },
      reason: "invalid-connection-id",
    },
    {
      input: { agentId: "bot-a", connectionId: "conn-1", issuer: "   " },
      reason: "invalid-issuer",
    },
    {
      input: {
        agentId: "bot-a",
        connectionId: "conn-1",
        issuer: "https://issuer.example.com",
        resource: 42 as unknown as string,
      },
      reason: "invalid-resource",
    },
  ];
  for (const { input, reason } of invalidInputs) {
    const error = captureError(() => botConnectionOAuthGrantKey(input));
    assert.equal(error.operation, "botConnectionOAuthGrantKey");
    assert.equal(error.reason, reason);
  }
});

it("redactSecretValues removes raw, URL-encoded, and base64 forms of a secret", () => {
  const secret = "p@ss/w0rd+token=abc";
  const encoded = encodeURIComponent(secret);
  const base64 = Buffer.from(secret, "utf8").toString("base64");
  const base64Unpadded = base64.replace(/=+$/u, "");
  const base64Url = Buffer.from(secret, "utf8").toString("base64url");
  const base64UrlUnpadded = base64Url.replace(/=+$/u, "");
  const text = [secret, encoded, base64, base64Unpadded, base64Url, base64UrlUnpadded].join(" | ");
  const expected = Array.from({ length: 6 }, () => REDACTED).join(" | ");

  assert.equal(redactSecretValues(text, secret), expected);
  assert.equal(
    redactSecretValues(`token=${secret} again ${secret}`, [secret]),
    "token=[REDACTED] again [REDACTED]",
  );
  assert.equal(redactSecretValues("x a+b*c? y", "a+b*c?"), "x [REDACTED] y");

  const unicode = "my secret ✓";
  assert.equal(
    redactSecretValues(`prefix ${secret} ${encodeURIComponent(unicode)} suffix`, [secret, unicode]),
    "prefix [REDACTED] [REDACTED] suffix",
  );

  assert.equal(redactSecretValues("abcdefgh", ["abcd", "abcdefgh"]), REDACTED);
  assert.equal(redactSecretValues("abcdefgh", ["abcdefgh", "abcd"]), REDACTED);
  assert.equal(redactSecretValues("x abcdefgh y", ["abcd", "abcdefgh"]), "x [REDACTED] y");

  assert.equal(redactSecretValues("abc ab a", ["abc", "ab"]), "abc ab a");
  assert.equal(redactSecretValues("YWJj", "abc"), "YWJj");
  assert.equal(redactSecretValues("", secret), "");
  assert.equal(redactSecretValues("visible", []), "visible");
});

it("redactUnknownRecord deep clones nested values and redacts secrets everywhere", () => {
  const secret = "super-secret-value-123";
  const encoded = encodeURIComponent(secret);
  const base64 = Buffer.from(secret, "utf8").toString("base64");
  const input = {
    note: `raw ${secret} encoded ${encoded} b64 ${base64}`,
    nested: {
      list: [`plain ${secret}`, { deep: `again ${secret}` }, 42, null, true],
      ok: "visible",
    },
  };

  const result = redactUnknownRecord(input, secret);
  assert.deepStrictEqual(result, {
    note: "raw [REDACTED] encoded [REDACTED] b64 [REDACTED]",
    nested: {
      list: ["plain [REDACTED]", { deep: "again [REDACTED]" }, 42, null, true],
      ok: "visible",
    },
  });
  assert.notStrictEqual(result, input);
  assert.equal(input.note, `raw ${secret} encoded ${encoded} b64 ${base64}`);
  assert.equal(input.nested.list[0], `plain ${secret}`);

  const cloned = result as typeof input;
  assert.notStrictEqual(cloned.nested, input.nested);
  assert.notStrictEqual(cloned.nested.list, input.nested.list);
  assert.notStrictEqual(cloned.nested.list[1], input.nested.list[1]);
  cloned.nested.list.push("extra");
  assert.equal(input.nested.list.length, 5);
  cloned.note = "changed";
  assert.equal(input.note, `raw ${secret} encoded ${encoded} b64 ${base64}`);

  assert.equal(redactUnknownRecord(`token ${secret}`, secret), "token [REDACTED]");
  assert.isNull(redactUnknownRecord(null, secret));
  assert.equal(redactUnknownRecord(7, secret), 7);
  assert.equal(redactUnknownRecord(true, secret), true);
});

it("redactUnknownRecord redacts values under sensitive keys", () => {
  const input = {
    authorization: "Bearer abc",
    Authorization: "Bearer def",
    "x-api-key": "key-value",
    "X-API-KEY": "key-value-2",
    apiKey: "ak",
    api_key: "ak2",
    botToken: "xoxb-123",
    BOT_TOKEN: "xoxb-456",
    cookie: "sid=abc",
    clientSecret: "cs",
    refresh_token: "rt",
    privateKey: "pem",
    password: "pw",
    nested: { accessToken: "tok", visible: "ok" },
    headers: [{ authorization: "Bearer z", accept: "application/json" }],
    secretHeaders: { foo: "bar" },
    tokenList: ["a", "b"],
    emptyToken: "",
    missingToken: null,
    maxTokens: 4096,
    cookieCount: 2,
    author: "Ada",
    keyword: "visible",
  };

  const result = redactUnknownRecord(input, []);
  assert.deepStrictEqual(result, {
    authorization: "[REDACTED]",
    Authorization: "[REDACTED]",
    "x-api-key": "[REDACTED]",
    "X-API-KEY": "[REDACTED]",
    apiKey: "[REDACTED]",
    api_key: "[REDACTED]",
    botToken: "[REDACTED]",
    BOT_TOKEN: "[REDACTED]",
    cookie: "[REDACTED]",
    clientSecret: "[REDACTED]",
    refresh_token: "[REDACTED]",
    privateKey: "[REDACTED]",
    password: "[REDACTED]",
    nested: { accessToken: "[REDACTED]", visible: "ok" },
    headers: [{ authorization: "[REDACTED]", accept: "application/json" }],
    secretHeaders: "[REDACTED]",
    tokenList: "[REDACTED]",
    emptyToken: "",
    missingToken: null,
    maxTokens: 4096,
    cookieCount: 2,
    author: "Ada",
    keyword: "visible",
  });
  assert.equal(input.botToken, "xoxb-123");
  assert.equal(input.authorization, "Bearer abc");
  assert.equal(input.nested.accessToken, "tok");
});

it("summarizeCredentialSlots reports the latest revision per slot without leaking secret material", () => {
  const records = [
    {
      slot: "botToken",
      revision: 1,
      storeKey: "bot-connection-c1-botToken-1",
      sourceKind: "stored",
      updatedAt: "2026-01-01T00:00:00.000Z",
      value: "LEAK_ONE",
      reference: "env:LEAK_REF",
    },
    {
      slot: "botToken",
      revision: 3,
      storeKey: "bot-connection-c1-botToken-3",
      sourceKind: "stored",
      updatedAt: "2026-01-03T00:00:00.000Z",
      value: "LEAK_TWO",
    },
    {
      slot: "signingSecret",
      revision: 2,
      store_key: "env:SIGNING_SECRET",
      source_kind: "reference",
      updated_at: "2026-01-02T00:00:00.000Z",
    },
    {
      slot: "oauthGrant",
      revision: 4,
      storeKey: "bot-connection-oauth-bot-a-1234-c1-5678",
      sourceKind: "oauth",
      updatedAt: null,
    },
  ] as const;

  const summary = summarizeCredentialSlots(
    [
      "botToken",
      { slot: "signingSecret" },
      "missing",
      "botToken",
      { slot: "signingSecret" },
      "oauthGrant",
    ],
    records,
  );

  assert.deepStrictEqual(summary, [
    {
      slot: "botToken",
      configured: true,
      source: "stored",
      updatedAt: "2026-01-03T00:00:00.000Z",
    },
    {
      slot: "signingSecret",
      configured: true,
      source: "reference",
      updatedAt: "2026-01-02T00:00:00.000Z",
    },
    { slot: "missing", configured: false, source: null, updatedAt: null },
    { slot: "oauthGrant", configured: true, source: "oauth", updatedAt: null },
  ]);

  for (const entry of summary) {
    assert.deepStrictEqual(Object.keys(entry), ["slot", "configured", "source", "updatedAt"]);
  }
  const serialized = JSON.stringify(summary);
  for (const leak of [
    "LEAK_ONE",
    "LEAK_TWO",
    "bot-connection-c1-botToken-3",
    "env:SIGNING_SECRET",
    "env:LEAK_REF",
    "bot-connection-oauth",
    "storeKey",
    "sourceKind",
  ]) {
    assert.notInclude(serialized, leak);
  }
});

it("summarizeCredentialSlots reads keyed and Map collections and rejects malformed records", () => {
  const keyed = summarizeCredentialSlots(["botToken", "absent"], {
    botToken: {
      storeKey: "k",
      sourceKind: "oauth",
      updatedAt: "2026-02-01T00:00:00.000Z",
    },
  });
  assert.deepStrictEqual(keyed, [
    {
      slot: "botToken",
      configured: true,
      source: "oauth",
      updatedAt: "2026-02-01T00:00:00.000Z",
    },
    { slot: "absent", configured: false, source: null, updatedAt: null },
  ]);

  const mapRecords = new Map<string, BotConnectionSecretRecordInput>([
    [
      "botToken",
      {
        revision: 2,
        storeKey: "k2",
        sourceKind: "stored",
      },
    ],
  ]);
  assert.deepStrictEqual(summarizeCredentialSlots(["botToken", "other"], mapRecords), [
    {
      slot: "botToken",
      configured: true,
      source: "stored",
      updatedAt: null,
    },
    { slot: "other", configured: false, source: null, updatedAt: null },
  ]);

  const missingKeyError = captureError(() =>
    summarizeCredentialSlots(["token"], [{ slot: "token", storeKey: "", sourceKind: "stored" }]),
  );
  assert.equal(missingKeyError.operation, "summarizeCredentialSlots");
  assert.equal(missingKeyError.reason, "invalid-record");

  const badSourceError = captureError(() =>
    summarizeCredentialSlots(
      ["token"],
      [
        {
          slot: "token",
          storeKey: "k",
          sourceKind: "unknown",
        } as unknown as BotConnectionSecretRecordInput,
      ],
    ),
  );
  assert.equal(badSourceError.operation, "summarizeCredentialSlots");
  assert.equal(badSourceError.reason, "invalid-record");

  const badRevisionError = captureError(() =>
    summarizeCredentialSlots(
      ["token"],
      [{ slot: "token", revision: 0, storeKey: "k", sourceKind: "stored" }],
    ),
  );
  assert.equal(badRevisionError.operation, "summarizeCredentialSlots");
  assert.equal(badRevisionError.reason, "invalid-record");
});

it.effect(
  "stageCredentials writes a replacement to the backend before returning and marks the old key obsolete",
  () => {
    const { backend, layer } = makeSecretsHarness();
    return Effect.gen(function* () {
      const secrets = yield* BotConnectionSecrets;
      const result = yield* secrets.stageCredentials({
        connectionId: "c1",
        nextRevision: 2,
        writes: [{ _tag: "replace", slot: "botToken", value: "xoxb-new-token" }],
        existing: [
          {
            slot: "botToken",
            revision: 1,
            storeKey: "bot-connection-c1-botToken-1",
            sourceKind: "stored",
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
        ],
      });

      assert.equal(backend.values.get("bot-connection-c1-botToken-2"), "xoxb-new-token");
      assert.deepStrictEqual(backend.setCalls, [
        { key: "bot-connection-c1-botToken-2", value: "xoxb-new-token" },
      ]);
      assert.deepStrictEqual(backend.removeCalls, []);
      assert.equal(result.staged.length, 1);
      const staged = result.staged[0]!;
      assert.equal(staged.slot, "botToken");
      assert.equal(staged.revision, 2);
      assert.equal(staged.storeKey, "bot-connection-c1-botToken-2");
      assert.equal(staged.sourceKind, "stored");
      assert.match(staged.updatedAt ?? "", ISO_TIMESTAMP_PATTERN);
      assert.deepStrictEqual(result.obsoleteStoreKeys, ["bot-connection-c1-botToken-1"]);
      assert.deepStrictEqual(result.stagedStoreKeys, ["bot-connection-c1-botToken-2"]);
    }).pipe(Effect.provide(layer));
  },
);

it.effect(
  "stageCredentials keep preserves store keys and timestamps without backend writes",
  () => {
    const { backend, layer } = makeSecretsHarness();
    return Effect.gen(function* () {
      const secrets = yield* BotConnectionSecrets;
      const result = yield* secrets.stageCredentials({
        connectionId: "c1",
        nextRevision: 3,
        writes: [
          { _tag: "keep", slot: "botToken" },
          { _tag: "keep", slot: "oauthGrant" },
          { _tag: "keep", slot: "missing" },
        ],
        existing: [
          {
            slot: "botToken",
            revision: 1,
            storeKey: "bot-connection-c1-botToken-1",
            sourceKind: "stored",
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
          {
            slot: "oauthGrant",
            revision: 1,
            storeKey: "bot-connection-oauth-bot-a-1234-c1-5678",
            sourceKind: "oauth",
            updatedAt: null,
          },
        ],
      });

      assert.deepStrictEqual(result.staged, [
        {
          slot: "botToken",
          revision: 3,
          storeKey: "bot-connection-c1-botToken-1",
          sourceKind: "stored",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
        {
          slot: "oauthGrant",
          revision: 3,
          storeKey: "bot-connection-oauth-bot-a-1234-c1-5678",
          sourceKind: "oauth",
          updatedAt: null,
        },
      ]);
      assert.deepStrictEqual(result.obsoleteStoreKeys, []);
      assert.deepStrictEqual(result.stagedStoreKeys, []);
      assert.deepStrictEqual(backend.setCalls, []);
    }).pipe(Effect.provide(layer));
  },
);

it.effect(
  "stageCredentials reference stores the reference URI without backend writes and skips reference rows for GC",
  () => {
    const { backend, layer } = makeSecretsHarness();
    return Effect.gen(function* () {
      const secrets = yield* BotConnectionSecrets;
      const result = yield* secrets.stageCredentials({
        connectionId: "c1",
        nextRevision: 2,
        writes: [
          { _tag: "reference", slot: "botToken", reference: "  env:SLACK_BOT_TOKEN  " },
          {
            _tag: "reference",
            slot: "signingSecret",
            reference: "onepassword:op://vault/item/field",
          },
          { _tag: "reference", slot: "freshRef", reference: "env:FRESH" },
        ],
        existing: [
          {
            slot: "botToken",
            revision: 1,
            storeKey: "bot-connection-c1-botToken-1",
            sourceKind: "stored",
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
          {
            slot: "signingSecret",
            revision: 1,
            storeKey: "env:OLD_SECRET",
            sourceKind: "reference",
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
        ],
      });

      assert.deepStrictEqual(withoutTimestamps(result.staged), [
        {
          slot: "botToken",
          revision: 2,
          storeKey: "env:SLACK_BOT_TOKEN",
          sourceKind: "reference",
        },
        {
          slot: "signingSecret",
          revision: 2,
          storeKey: "onepassword:op://vault/item/field",
          sourceKind: "reference",
        },
        {
          slot: "freshRef",
          revision: 2,
          storeKey: "env:FRESH",
          sourceKind: "reference",
        },
      ]);
      for (const staged of result.staged) {
        assert.match(staged.updatedAt ?? "", ISO_TIMESTAMP_PATTERN);
      }
      assert.deepStrictEqual(result.obsoleteStoreKeys, ["bot-connection-c1-botToken-1"]);
      assert.deepStrictEqual(result.stagedStoreKeys, []);
      assert.deepStrictEqual(backend.setCalls, []);
      assert.equal(backend.values.size, 0);
    }).pipe(Effect.provide(layer));
  },
);

it.effect(
  "stageCredentials clear drops metadata and marks only stored or oauth keys obsolete",
  () => {
    const { backend, layer } = makeSecretsHarness();
    return Effect.gen(function* () {
      const secrets = yield* BotConnectionSecrets;
      const result = yield* secrets.stageCredentials({
        connectionId: "c1",
        nextRevision: 2,
        writes: [
          { _tag: "clear", slot: "botToken" },
          { _tag: "clear", slot: "oauthGrant" },
          { _tag: "clear", slot: "signingSecret" },
          { _tag: "clear", slot: "neverConfigured" },
        ],
        existing: [
          {
            slot: "botToken",
            revision: 1,
            storeKey: "k-stored",
            sourceKind: "stored",
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
          {
            slot: "oauthGrant",
            revision: 1,
            storeKey: "k-oauth",
            sourceKind: "oauth",
            updatedAt: null,
          },
          {
            slot: "signingSecret",
            revision: 1,
            storeKey: "env:SIGNING",
            sourceKind: "reference",
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
        ],
      });

      assert.deepStrictEqual(result.staged, []);
      assert.deepStrictEqual(result.obsoleteStoreKeys, ["k-stored", "k-oauth"]);
      assert.deepStrictEqual(result.stagedStoreKeys, []);
      assert.deepStrictEqual(backend.setCalls, []);
    }).pipe(Effect.provide(layer));
  },
);

it.effect(
  "stageCredentials carries forward unmentioned slots after explicit writes and filters kept keys from obsolete",
  () => {
    const { backend, layer } = makeSecretsHarness();
    return Effect.gen(function* () {
      const secrets = yield* BotConnectionSecrets;
      const result = yield* secrets.stageCredentials({
        connectionId: "c1",
        nextRevision: 2,
        writes: [
          { _tag: "replace", slot: "apiKey", value: "new-api-key" },
          { _tag: "replace", slot: "keptStored", value: "replacement-secret" },
        ],
        existing: [
          {
            slot: "keptStored",
            revision: 1,
            storeKey: "shared-key",
            sourceKind: "stored",
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
          {
            slot: "alsoShared",
            revision: 1,
            storeKey: "shared-key",
            sourceKind: "stored",
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
          {
            slot: "signingSecret",
            revision: 1,
            storeKey: "env:SIGNING",
            sourceKind: "reference",
            updatedAt: "2026-01-02T00:00:00.000Z",
          },
          {
            slot: "apiKey",
            revision: 1,
            storeKey: "old-api-key",
            sourceKind: "stored",
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
        ],
      });

      assert.deepStrictEqual(withoutTimestamps(result.staged), [
        {
          slot: "apiKey",
          revision: 2,
          storeKey: "bot-connection-c1-apiKey-2",
          sourceKind: "stored",
        },
        {
          slot: "keptStored",
          revision: 2,
          storeKey: "bot-connection-c1-keptStored-2",
          sourceKind: "stored",
        },
        {
          slot: "alsoShared",
          revision: 2,
          storeKey: "shared-key",
          sourceKind: "stored",
        },
        {
          slot: "signingSecret",
          revision: 2,
          storeKey: "env:SIGNING",
          sourceKind: "reference",
        },
      ]);
      assert.match(result.staged[0]?.updatedAt ?? "", ISO_TIMESTAMP_PATTERN);
      assert.match(result.staged[1]?.updatedAt ?? "", ISO_TIMESTAMP_PATTERN);
      assert.equal(result.staged[2]?.updatedAt, "2026-01-01T00:00:00.000Z");
      assert.equal(result.staged[3]?.updatedAt, "2026-01-02T00:00:00.000Z");
      assert.deepStrictEqual(result.obsoleteStoreKeys, ["old-api-key"]);
      assert.deepStrictEqual(result.stagedStoreKeys, [
        "bot-connection-c1-apiKey-2",
        "bot-connection-c1-keptStored-2",
      ]);
      assert.equal(backend.values.get("bot-connection-c1-apiKey-2"), "new-api-key");
      assert.equal(backend.values.get("bot-connection-c1-keptStored-2"), "replacement-secret");
    }).pipe(Effect.provide(layer));
  },
);

it.effect("stageCredentials rejects invalid input before touching the backend", () => {
  const { backend, layer } = makeSecretsHarness();
  const validWrites: ReadonlyArray<BotConnectionCredentialWrite> = [
    { _tag: "clear", slot: "token" },
  ];
  const cases: ReadonlyArray<{
    readonly input: StageBotConnectionCredentialsInput;
    readonly reason: string;
  }> = [
    {
      input: { connectionId: "bad/id", nextRevision: 2, writes: validWrites },
      reason: "invalid-connection-id",
    },
    {
      input: { connectionId: "c1", nextRevision: 0, writes: validWrites },
      reason: "invalid-revision",
    },
    {
      input: {
        connectionId: "c1",
        nextRevision: 2,
        writes: [
          { _tag: "replace", slot: "token", value: "v" },
          { _tag: "clear", slot: "token" },
        ],
      },
      reason: "duplicate-slot",
    },
    {
      input: {
        connectionId: "c1",
        nextRevision: 2,
        writes: [{ _tag: "clear", slot: "bad slot" }],
      },
      reason: "invalid-slot",
    },
    {
      input: {
        connectionId: "c1",
        nextRevision: 2,
        writes: [{ _tag: "replace", slot: "token", value: "" }],
      },
      reason: "invalid-credential-value",
    },
    {
      input: {
        connectionId: "c1",
        nextRevision: 2,
        writes: [{ _tag: "reference", slot: "token", reference: "   " }],
      },
      reason: "invalid-reference",
    },
    {
      input: {
        connectionId: "c1",
        nextRevision: 2,
        writes: [{ _tag: "reference", slot: "token", reference: "env:A\nB" }],
      },
      reason: "invalid-reference",
    },
    {
      input: {
        connectionId: "c1",
        nextRevision: 2,
        writes: [
          { _tag: "rotate", slot: "token" },
        ] as unknown as ReadonlyArray<BotConnectionCredentialWrite>,
      },
      reason: "invalid-credential-write",
    },
    {
      input: {
        connectionId: "c1",
        nextRevision: 2,
        writes: "not-an-array" as unknown as ReadonlyArray<BotConnectionCredentialWrite>,
      },
      reason: "invalid-writes",
    },
    {
      input: {
        connectionId: "c1",
        nextRevision: 2,
        writes: validWrites,
        existing: [{ slot: "token", storeKey: "", sourceKind: "stored" }],
      },
      reason: "invalid-record",
    },
  ];

  return Effect.gen(function* () {
    const secrets = yield* BotConnectionSecrets;
    for (const item of cases) {
      const error = expectSecretsFailure(
        yield* Effect.result(secrets.stageCredentials(item.input)),
      );
      assert.equal(error.operation, "stageCredentials");
      assert.equal(error.reason, item.reason);
      assert.equal(
        error.message,
        `Bot connection secret operation stageCredentials failed: ${item.reason}.`,
      );
    }
    assert.deepStrictEqual(backend.setCalls, []);
    assert.deepStrictEqual(backend.removeCalls, []);
    assert.equal(backend.values.size, 0);
  }).pipe(Effect.provide(layer));
});

it.effect(
  "stageCredentials rolls back previously staged keys when a later backend write fails",
  () => {
    const { backend, layer } = makeSecretsHarness();
    const firstKey = "bot-connection-c1-first-2";
    const secondKey = "bot-connection-c1-second-2";
    backend.failingSetKeys.add(secondKey);
    backend.values.set("old-key", "old-secret");

    return Effect.gen(function* () {
      const secrets = yield* BotConnectionSecrets;
      const error = expectSecretsFailure(
        yield* Effect.result(
          secrets.stageCredentials({
            connectionId: "c1",
            nextRevision: 2,
            writes: [
              { _tag: "replace", slot: "first", value: "first-secret" },
              { _tag: "replace", slot: "second", value: "second-secret" },
            ],
            existing: [
              {
                slot: "old",
                revision: 1,
                storeKey: "old-key",
                sourceKind: "stored",
                updatedAt: "2026-01-01T00:00:00.000Z",
              },
            ],
          }),
        ),
      );

      assert.equal(error.operation, "test-memory-backend-set");
      assert.equal(error.reason, "set-failed");
      assert.equal(backend.values.get("old-key"), "old-secret");
      assert.isFalse(backend.values.has(firstKey));
      assert.isFalse(backend.values.has(secondKey));
      assert.deepStrictEqual(backend.setCalls, [
        { key: firstKey, value: "first-secret" },
        { key: secondKey, value: "second-secret" },
      ]);
      assert.deepStrictEqual(backend.removeCalls, [firstKey]);
    }).pipe(Effect.provide(layer));
  },
);

it.effect("stageCredentials reports the write failure even when rollback cleanup fails", () => {
  const { backend, layer } = makeSecretsHarness();
  const firstKey = "bot-connection-c1-first-2";
  const secondKey = "bot-connection-c1-second-2";
  backend.failingSetKeys.add(secondKey);
  backend.failingRemoveKeys.add(firstKey);

  return Effect.gen(function* () {
    const secrets = yield* BotConnectionSecrets;
    const error = expectSecretsFailure(
      yield* Effect.result(
        secrets.stageCredentials({
          connectionId: "c1",
          nextRevision: 2,
          writes: [
            { _tag: "replace", slot: "first", value: "first-secret" },
            { _tag: "replace", slot: "second", value: "second-secret" },
          ],
        }),
      ),
    );

    assert.equal(error.operation, "test-memory-backend-set");
    assert.equal(error.reason, "set-failed");
    assert.deepStrictEqual(backend.removeCalls, [firstKey]);
    assert.equal(backend.values.get(firstKey), "first-secret");
  }).pipe(Effect.provide(layer));
});

it.effect("rollbackStaged deletes each staged key and ignores remove failures", () => {
  const { backend, layer } = makeSecretsHarness();
  backend.values.set("staged-1", "one");
  backend.values.set("staged-2", "two");
  backend.values.set("staged-3", "three");
  backend.failingRemoveKeys.add("staged-2");

  return Effect.gen(function* () {
    const secrets = yield* BotConnectionSecrets;
    yield* secrets.rollbackStaged(["staged-1", "staged-2", "staged-3"]);

    assert.isFalse(backend.values.has("staged-1"));
    assert.equal(backend.values.get("staged-2"), "two");
    assert.isFalse(backend.values.has("staged-3"));
    assert.deepStrictEqual(backend.removeCalls, ["staged-1", "staged-2", "staged-3"]);
  }).pipe(Effect.provide(layer));
});

it.effect("resolveSlot resolves stored, oauth, and reference records and validates records", () => {
  const { backend, layer } = makeSecretsHarness();
  backend.values.set("k-stored", "stored-secret");
  backend.values.set("k-oauth", "oauth-secret");
  backend.references.set("env:SIGNING", "ref-secret");
  backend.failingGetKeys.add("k-fail");

  return Effect.gen(function* () {
    const secrets = yield* BotConnectionSecrets;

    assert.equal(
      yield* secrets.resolveSlot({
        slot: "botToken",
        revision: 1,
        storeKey: "k-stored",
        sourceKind: "stored",
        updatedAt: null,
      }),
      "stored-secret",
    );
    assert.equal(
      yield* secrets.resolveSlot({
        slot: "oauthGrant",
        store_key: "k-oauth",
        source_kind: "oauth",
      }),
      "oauth-secret",
    );
    assert.equal(
      yield* secrets.resolveSlot({
        slot: "signingSecret",
        storeKey: "env:SIGNING",
        sourceKind: "reference",
      }),
      "ref-secret",
    );
    assert.isNull(
      yield* secrets.resolveSlot({
        slot: "missing",
        storeKey: "k-missing",
        sourceKind: "stored",
      }),
    );
    assert.isNull(
      yield* secrets.resolveSlot({
        slot: "missingRef",
        storeKey: "env:MISSING",
        sourceKind: "reference",
      }),
    );
    assert.deepStrictEqual(backend.getCalls, ["k-stored", "k-oauth", "k-missing"]);
    assert.deepStrictEqual(backend.resolveReferenceCalls, ["env:SIGNING", "env:MISSING"]);

    const invalidKey = expectSecretsFailure(
      yield* Effect.result(
        secrets.resolveSlot({
          slot: "broken",
          storeKey: "bad/key",
          sourceKind: "stored",
        }),
      ),
    );
    assert.equal(invalidKey.operation, "resolveSlot");
    assert.equal(invalidKey.reason, "invalid-store-key");

    const emptyKey = expectSecretsFailure(
      yield* Effect.result(
        secrets.resolveSlot({ slot: "broken", storeKey: "", sourceKind: "stored" }),
      ),
    );
    assert.equal(emptyKey.operation, "resolveSlot");
    assert.equal(emptyKey.reason, "invalid-record");

    const badSource = expectSecretsFailure(
      yield* Effect.result(
        secrets.resolveSlot({
          slot: "broken",
          storeKey: "k",
          sourceKind: "unknown",
        } as unknown as BotConnectionSecretRecordInput),
      ),
    );
    assert.equal(badSource.operation, "resolveSlot");
    assert.equal(badSource.reason, "invalid-record");

    const missingSlot = expectSecretsFailure(
      yield* Effect.result(
        secrets.resolveSlot({
          storeKey: "k",
          sourceKind: "stored",
        }),
      ),
    );
    assert.equal(missingSlot.operation, "resolveSlot");
    assert.equal(missingSlot.reason, "invalid-record");

    const backendError = expectSecretsFailure(
      yield* Effect.result(
        secrets.resolveSlot({ slot: "fail", storeKey: "k-fail", sourceKind: "stored" }),
      ),
    );
    assert.equal(backendError.operation, "test-memory-backend-get");
    assert.equal(backendError.reason, "get-failed");
    assert.deepStrictEqual(backend.getCalls, ["k-stored", "k-oauth", "k-missing", "k-fail"]);
  }).pipe(Effect.provide(layer));
});

it.effect("resolveAll returns the latest revision per slot and omits missing values", () => {
  const { backend, layer } = makeSecretsHarness();
  backend.values.set("k-old", "old-value");
  backend.values.set("k-new", "new-value");
  backend.references.set("env:SIGNING", "signing-secret");

  return Effect.gen(function* () {
    const secrets = yield* BotConnectionSecrets;

    const resolved = yield* secrets.resolveAll([
      { slot: "botToken", revision: 1, storeKey: "k-old", sourceKind: "stored" },
      { slot: "botToken", revision: 2, storeKey: "k-new", sourceKind: "stored" },
      {
        slot: "signingSecret",
        revision: 1,
        storeKey: "env:SIGNING",
        sourceKind: "reference",
      },
      { slot: "missing", revision: 1, storeKey: "k-missing", sourceKind: "stored" },
    ]);
    assert.deepStrictEqual(resolved, {
      botToken: "new-value",
      signingSecret: "signing-secret",
    });
    assert.deepStrictEqual(Object.keys(resolved), ["botToken", "signingSecret"]);
    assert.deepStrictEqual(backend.getCalls, ["k-new", "k-missing"]);
    assert.deepStrictEqual(backend.resolveReferenceCalls, ["env:SIGNING"]);

    const keyed = yield* secrets.resolveAll({
      botToken: { storeKey: "k-new", sourceKind: "stored" },
      signingSecret: { storeKey: "env:SIGNING", sourceKind: "reference" },
      absent: { storeKey: "k-absent", sourceKind: "stored" },
    });
    assert.deepStrictEqual(keyed, {
      botToken: "new-value",
      signingSecret: "signing-secret",
    });

    const mapped = yield* secrets.resolveAll(
      new Map<string, BotConnectionSecretRecordInput>([
        ["botToken", { revision: 3, storeKey: "k-new", sourceKind: "stored" }],
        ["signingSecret", { revision: 3, storeKey: "env:SIGNING", sourceKind: "reference" }],
      ]),
    );
    assert.deepStrictEqual(mapped, {
      botToken: "new-value",
      signingSecret: "signing-secret",
    });

    const malformed = expectSecretsFailure(
      yield* Effect.result(
        secrets.resolveAll([
          {
            slot: "broken",
            storeKey: "k",
            sourceKind: "nope",
          } as unknown as BotConnectionSecretRecordInput,
        ]),
      ),
    );
    assert.equal(malformed.operation, "resolveAll");
    assert.equal(malformed.reason, "invalid-record");
  }).pipe(Effect.provide(layer));
});

it.effect("deleteStoreKey removes a stored key and rejects invalid keys", () => {
  const { backend, layer } = makeSecretsHarness();
  backend.values.set("stale-key", "stale-secret");
  backend.failingRemoveKeys.add("stuck-key");

  return Effect.gen(function* () {
    const secrets = yield* BotConnectionSecrets;

    yield* secrets.deleteStoreKey("stale-key");
    assert.isFalse(backend.values.has("stale-key"));
    assert.deepStrictEqual(backend.removeCalls, ["stale-key"]);

    for (const storeKey of ["", "a/b", "a\\b", "a\0b"]) {
      const error = expectSecretsFailure(yield* Effect.result(secrets.deleteStoreKey(storeKey)));
      assert.equal(error.operation, "deleteStoreKey");
      assert.equal(error.reason, "invalid-store-key");
    }
    assert.deepStrictEqual(backend.removeCalls, ["stale-key"]);

    const backendError = expectSecretsFailure(
      yield* Effect.result(secrets.deleteStoreKey("stuck-key")),
    );
    assert.equal(backendError.operation, "test-memory-backend-remove");
    assert.equal(backendError.reason, "remove-failed");
    assert.deepStrictEqual(backend.removeCalls, ["stale-key", "stuck-key"]);
  }).pipe(Effect.provide(layer));
});

it.effect("BotSecretBackendFromServerLive round-trips values through ServerSecretStore", () => {
  const harness = makeServerLiveHarness();
  return Effect.gen(function* () {
    const backend = yield* BotSecretBackend;
    const secretKey = "bot-connection-conn-1-botToken-1";

    yield* backend.set(secretKey, "xoxb-round-trip");
    assert.equal(new TextDecoder().decode(harness.stored.get(secretKey)), "xoxb-round-trip");
    assert.equal(yield* backend.get(secretKey), "xoxb-round-trip");
    assert.isNull(yield* backend.get("missing-key"));

    yield* backend.remove(secretKey);
    assert.isFalse(harness.stored.has(secretKey));
    assert.isNull(yield* backend.get(secretKey));
    assert.deepStrictEqual(harness.storeCalls, [
      `set:${secretKey}`,
      `get:${secretKey}`,
      "get:missing-key",
      `remove:${secretKey}`,
      `get:${secretKey}`,
    ]);
  }).pipe(Effect.provide(harness.backendLayer));
});

it.effect("BotSecretBackendFromServerLive rejects invalid keys and maps store errors", () => {
  const harness = makeServerLiveHarness();
  return Effect.gen(function* () {
    const backend = yield* BotSecretBackend;

    const invalidSet = expectSecretsFailure(yield* Effect.result(backend.set("bad/key", "value")));
    assert.equal(invalidSet.operation, "BotSecretBackend.set");
    assert.equal(invalidSet.reason, "invalid-store-key");

    const invalidGet = expectSecretsFailure(yield* Effect.result(backend.get("bad/key")));
    assert.equal(invalidGet.operation, "BotSecretBackend.get");
    assert.equal(invalidGet.reason, "invalid-store-key");

    const invalidRemove = expectSecretsFailure(yield* Effect.result(backend.remove("bad\\key")));
    assert.equal(invalidRemove.operation, "BotSecretBackend.remove");
    assert.equal(invalidRemove.reason, "invalid-store-key");
    assert.deepStrictEqual(harness.storeCalls, []);

    const readCause = new Error("read boom");
    const readError = new SecretStoreReadError({ resource: "k", cause: readCause });
    harness.failures.get = readError;
    const readFailure = expectSecretsFailure(yield* Effect.result(backend.get("k")));
    assert.equal(readFailure.operation, "BotSecretBackend.get");
    assert.equal(readFailure.reason, "secret-store-read-failed");
    assert.strictEqual(readFailure.cause, readError);

    const writeCause = new Error("write boom");
    const writeError = new SecretStorePersistError({ resource: "k", cause: writeCause });
    harness.failures.set = writeError;
    const writeFailure = expectSecretsFailure(yield* Effect.result(backend.set("k", "value")));
    assert.equal(writeFailure.operation, "BotSecretBackend.set");
    assert.equal(writeFailure.reason, "secret-store-write-failed");
    assert.strictEqual(writeFailure.cause, writeError);

    const removeCause = new Error("remove boom");
    const removeError = new SecretStoreRemoveError({ resource: "k", cause: removeCause });
    harness.failures.remove = removeError;
    const removeFailure = expectSecretsFailure(yield* Effect.result(backend.remove("k")));
    assert.equal(removeFailure.operation, "BotSecretBackend.remove");
    assert.equal(removeFailure.reason, "secret-store-remove-failed");
    assert.strictEqual(removeFailure.cause, removeError);
  }).pipe(Effect.provide(harness.backendLayer));
});

it.effect(
  "BotSecretBackendFromServerLive resolves provider references and rejects malformed references",
  () => {
    const harness = makeServerLiveHarness();
    harness.providerValues.set("env:SLACK_BOT_TOKEN", "xoxb-ref-secret");
    harness.providerValues.set("onepassword:op://vault/item/field", "op-secret");
    harness.providerValues.set("env:EMPTY", "   ");
    harness.providerValues.set("env:UNDEFINED", undefined);

    return Effect.gen(function* () {
      const backend = yield* BotSecretBackend;

      assert.equal(yield* backend.resolveReference("env:SLACK_BOT_TOKEN"), "xoxb-ref-secret");
      assert.deepStrictEqual(harness.readCalls[0], [expectedReference("env", "SLACK_BOT_TOKEN")]);

      assert.equal(
        yield* backend.resolveReference("onepassword:op://vault/item/field"),
        "op-secret",
      );
      assert.deepStrictEqual(harness.readCalls[1], [
        expectedReference("onepassword", "op://vault/item/field"),
      ]);

      assert.equal(yield* backend.resolveReference("env:  SLACK_BOT_TOKEN  "), "xoxb-ref-secret");
      assert.deepStrictEqual(harness.readCalls[2], [expectedReference("env", "SLACK_BOT_TOKEN")]);

      assert.isNull(yield* backend.resolveReference("env:EMPTY"));
      assert.isNull(yield* backend.resolveReference("env:UNDEFINED"));

      const readCountBeforeMalformed = harness.readCalls.length;
      const malformed = [
        "",
        "missing-colon",
        ":missing-provider",
        "bad provider:value",
        "env:",
        "env:   ",
        "env:line1\nline2",
        `${"p".repeat(65)}:value`,
        `env:${"x".repeat(1025)}`,
        "a/b:value",
        "env:line1\rline2",
      ];
      for (const reference of malformed) {
        const error = expectSecretsFailure(
          yield* Effect.result(backend.resolveReference(reference)),
        );
        assert.equal(error.operation, "BotSecretBackend.resolveReference");
        assert.equal(error.reason, "invalid-reference");
      }
      assert.equal(harness.readCalls.length, readCountBeforeMalformed);
    }).pipe(Effect.provide(harness.backendLayer));
  },
);

it.effect("the default backend wires into BotConnectionSecrets for staging and resolution", () => {
  const harness = makeServerLiveHarness();
  harness.providerValues.set("env:SIGNING_SECRET", "from-provider");
  const secretsLayer = BotConnectionSecretsLive.pipe(
    Layer.provide(BotSecretBackendFromServerLive),
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(ServerSecretStore, harness.store),
        Layer.succeed(CoreSecretResolver, harness.resolver),
      ),
    ),
  );

  return Effect.gen(function* () {
    const secrets = yield* BotConnectionSecrets;
    const staged = yield* secrets.stageCredentials({
      connectionId: "conn-1",
      nextRevision: 1,
      writes: [
        { _tag: "replace", slot: "botToken", value: "xoxb-live-secret" },
        { _tag: "reference", slot: "signingSecret", reference: "env:SIGNING_SECRET" },
      ],
    });

    assert.deepStrictEqual(withoutTimestamps(staged.staged), [
      {
        slot: "botToken",
        revision: 1,
        storeKey: "bot-connection-conn-1-botToken-1",
        sourceKind: "stored",
      },
      {
        slot: "signingSecret",
        revision: 1,
        storeKey: "env:SIGNING_SECRET",
        sourceKind: "reference",
      },
    ]);
    assert.equal(
      new TextDecoder().decode(harness.stored.get("bot-connection-conn-1-botToken-1")),
      "xoxb-live-secret",
    );
    assert.isFalse(harness.stored.has("env:SIGNING_SECRET"));
    assert.notInclude(JSON.stringify(harness.storeCalls), "env:SIGNING_SECRET");

    const resolved = yield* secrets.resolveAll(staged.staged);
    assert.deepStrictEqual(resolved, {
      botToken: "xoxb-live-secret",
      signingSecret: "from-provider",
    });

    yield* secrets.rollbackStaged(staged.stagedStoreKeys);
    assert.isFalse(harness.stored.has("bot-connection-conn-1-botToken-1"));
  }).pipe(Effect.provide(secretsLayer));
});
