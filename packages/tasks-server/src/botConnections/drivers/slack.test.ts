// oxlint-disable-next-line effecttsgo/node-builtin-import -- The tests sign Slack requests with HMAC-SHA256 the same way Slack does.
import * as NodeCrypto from "node:crypto";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import { slackDriver } from "./slack.ts";
import {
  BotDriverError,
  type DriverCredentialHandle,
  type DriverHttpClient,
  type DriverHttpRequest,
  type DriverHttpResponse,
} from "./types.ts";

const NOW_MS = 1_800_000_000_000;
const NOW_SECONDS = NOW_MS / 1000;
const SIGNING_SECRET = "slack-signing-secret";

const slackConfig = (
  overrides: Readonly<Record<string, unknown>> = {},
): Readonly<Record<string, unknown>> => ({
  workspaceId: "T123",
  ...overrides,
});

const fakeCredentials = (values: Readonly<Record<string, string>>): DriverCredentialHandle => ({
  get: (slot) => Effect.succeed(values[slot] ?? null),
  require: (slot) => {
    const value = values[slot];
    return value === undefined
      ? Effect.fail(
          new BotDriverError({
            code: "TEST_CREDENTIAL_MISSING",
            message: slot,
            retryable: false,
          }),
        )
      : Effect.succeed(value);
  },
  listConfiguredSlots: () => Object.keys(values),
  secretValues: () => Effect.succeed(Object.values(values)),
});

interface FakeHttp {
  readonly client: DriverHttpClient;
  readonly requests: Array<DriverHttpRequest>;
}

const fakeHttp = (respond: (request: DriverHttpRequest) => DriverHttpResponse): FakeHttp => {
  const requests: Array<DriverHttpRequest> = [];
  return {
    requests,
    client: {
      request: (request) => {
        requests.push(request);
        return Effect.succeed(respond(request));
      },
    },
  };
};

const jsonResponse = (status: number, value: unknown): DriverHttpResponse => ({
  status,
  headers: { "content-type": "application/json" },
  bodyText: JSON.stringify(value),
});

const emptyResponse = (status: number): DriverHttpResponse => ({
  status,
  headers: {},
  bodyText: "",
});

const expectDriverError = <A>(
  effect: Effect.Effect<A, BotDriverError>,
  code: string,
): Effect.Effect<BotDriverError> =>
  Effect.map(
    Effect.match(effect, {
      onFailure: (error) => error,
      onSuccess: () => {
        assert.fail(`Expected error ${code}, but the effect succeeded.`);
      },
    }),
    (error) => {
      assert.equal(error.code, code);
      return error;
    },
  );

const expectTestFailure = <A>(
  effect: Effect.Effect<A, BotDriverError>,
  code: string,
): Effect.Effect<A> =>
  Effect.map(
    Effect.match(effect, {
      onFailure: (error) => {
        assert.fail(`Expected structured failure ${code}, but got error ${error.code}.`);
      },
      onSuccess: (value) => value,
    }),
    (value) => {
      assert.isFalse((value as { readonly ok: boolean }).ok);
      assert.equal((value as { readonly errorCode?: string }).errorCode, code);
      return value;
    },
  );

const signSlack = (secret: string, timestamp: string, body: string): string =>
  `v0=${NodeCrypto.createHmac("sha256", secret).update(`v0:${timestamp}:${body}`).digest("hex")}`;

const inboundRequest = (
  headers: Readonly<Record<string, string>>,
  rawBodyText: string,
): {
  readonly headers: Readonly<Record<string, string>>;
  readonly rawBody: Uint8Array;
  readonly rawBodyText: string;
  readonly query: Readonly<Record<string, string>>;
} => ({
  headers,
  rawBody: new TextEncoder().encode(rawBodyText),
  rawBodyText,
  query: {},
});

const signedRequest = (rawBodyText: string, timestamp = String(NOW_SECONDS)) => {
  const signature = signSlack(SIGNING_SECRET, timestamp, rawBodyText);
  return inboundRequest(
    {
      "x-slack-request-timestamp": timestamp,
      "x-slack-signature": signature,
    },
    rawBodyText,
  );
};

interface InvokeOptions {
  readonly config?: Readonly<Record<string, unknown>>;
  readonly credentials?: Readonly<Record<string, string>>;
  readonly http?: FakeHttp;
  readonly operation: string;
  readonly arguments?: Readonly<Record<string, unknown>>;
  readonly allowedDestinations?: ReadonlyArray<string>;
}

const invokeSlack = (options: InvokeOptions) => {
  const http = options.http ?? fakeHttp(() => jsonResponse(200, { ok: true }));
  return {
    http,
    effect: slackDriver.invoke({
      connectionId: "conn-1",
      agentId: "agent-1",
      config: options.config ?? slackConfig(),
      credentials: fakeCredentials(options.credentials ?? { "bot-token": "xoxb-test" }),
      http: http.client,
      operation: options.operation,
      arguments: options.arguments ?? {},
      allowedDestinations: options.allowedDestinations ?? [],
    }),
  };
};

describe("slackDriver config and discovery", () => {
  it.effect("validateConfig applies defaults and rejects invalid configs", () =>
    Effect.gen(function* () {
      const validated = yield* slackDriver.validateConfig(slackConfig());
      assert.deepStrictEqual(validated, {
        workspaceId: "T123",
        allowedChannelIds: [],
        allowDirectMessages: false,
      });
      const withChannels = yield* slackDriver.validateConfig(
        slackConfig({
          workspaceName: "Acme",
          allowedChannelIds: ["C1"],
          allowDirectMessages: true,
          botUserId: "U_BOT",
        }),
      );
      assert.deepStrictEqual(withChannels["allowedChannelIds"], ["C1"]);
      assert.strictEqual(withChannels["allowDirectMessages"], true);
      assert.strictEqual(withChannels["botUserId"], "U_BOT");
      yield* expectDriverError(slackDriver.validateConfig({}), "INVALID_CONFIG");
      yield* expectDriverError(
        slackDriver.validateConfig({ workspaceId: "   " }),
        "INVALID_CONFIG",
      );
    }),
  );

  it.effect("listOperations exposes the seven Slack operations", () =>
    Effect.gen(function* () {
      const http = fakeHttp(() => jsonResponse(200, { ok: true }));
      const operations = yield* slackDriver.listOperations({
        connectionId: "conn-1",
        config: slackConfig(),
        credentials: fakeCredentials({}),
        http: http.client,
      });
      assert.deepStrictEqual(
        operations.map((operation) => [operation.name, operation.readOnly, operation.destructive]),
        [
          ["slack.list_channels", true, false],
          ["slack.read_messages", true, false],
          ["slack.read_thread", true, false],
          ["slack.search_messages", true, false],
          ["slack.send_message", false, false],
          ["slack.reply_thread", false, false],
          ["slack.add_reaction", false, false],
        ],
      );
      for (const operation of operations) {
        assert.isString(operation.title);
        assert.isString(operation.description);
        assert.strictEqual(operation.inputSchema["type"], "object");
      }
    }),
  );
});

describe("slackDriver.test", () => {
  it.effect("calls auth.test with the bot token and reports the workspace", () =>
    Effect.gen(function* () {
      const http = fakeHttp(() =>
        jsonResponse(200, {
          ok: true,
          team: "Acme Corp",
          team_id: "T123",
          user: "puku-bot",
        }),
      );
      const result = yield* slackDriver.test({
        connectionId: "conn-1",
        config: slackConfig(),
        credentials: fakeCredentials({ "bot-token": "xoxb-test" }),
        http: http.client,
      });
      assert.deepStrictEqual(result, {
        ok: true,
        accountLabel: "Acme Corp",
        externalAccountId: "T123",
      });
      assert.strictEqual(http.requests.length, 1);
      const request = http.requests[0]!;
      assert.strictEqual(request.method, "GET");
      assert.strictEqual(request.url, "https://slack.com/api/auth.test");
      assert.deepStrictEqual(request.headers, { Authorization: "Bearer xoxb-test" });
    }),
  );

  it.effect("falls back to OAuth token slots", () =>
    Effect.gen(function* () {
      const http = fakeHttp(() => jsonResponse(200, { ok: true, team_id: "T9" }));
      const result = yield* slackDriver.test({
        connectionId: "conn-1",
        config: slackConfig(),
        credentials: fakeCredentials({ "oauth-access-token": "xoxp-oauth" }),
        http: http.client,
      });
      assert.deepStrictEqual(result, { ok: true, externalAccountId: "T9" });
      assert.deepStrictEqual(http.requests[0]!.headers, { Authorization: "Bearer xoxp-oauth" });
    }),
  );

  it.effect("reports missing tokens and rejected tokens as structured failures", () =>
    Effect.gen(function* () {
      const http = fakeHttp(() => jsonResponse(200, { ok: false, error: "invalid_auth" }));
      const missing = yield* slackDriver.test({
        connectionId: "conn-1",
        config: slackConfig(),
        credentials: fakeCredentials({}),
        http: http.client,
      });
      assert.deepStrictEqual(missing, {
        ok: false,
        errorCode: "SLK_AUTH_MISSING",
        message: "Slack bot token is not configured.",
      });
      assert.strictEqual(http.requests.length, 0);

      const rejected = yield* slackDriver.test({
        connectionId: "conn-1",
        config: slackConfig(),
        credentials: fakeCredentials({ "bot-token": "bad" }),
        http: http.client,
      });
      assert.deepStrictEqual(rejected, {
        ok: false,
        errorCode: "SLK_AUTH_FAILED",
        message: "Slack rejected the bot token (invalid_auth).",
      });
    }),
  );

  it.effect("maps rate limits and HTTP errors from auth.test", () =>
    Effect.gen(function* () {
      const limitedHttp = fakeHttp(() => jsonResponse(200, { ok: false, error: "ratelimited" }));
      const limited = yield* expectTestFailure(
        slackDriver.test({
          connectionId: "conn-1",
          config: slackConfig(),
          credentials: fakeCredentials({ "bot-token": "xoxb-test" }),
          http: limitedHttp.client,
        }),
        "SLK_RATELIMITED",
      );
      assert.isFalse(limited.ok);

      const httpError = fakeHttp(() => emptyResponse(503));
      const failed = yield* expectTestFailure(
        slackDriver.test({
          connectionId: "conn-1",
          config: slackConfig(),
          credentials: fakeCredentials({ "bot-token": "xoxb-test" }),
          http: httpError.client,
        }),
        "SLK_API_ERROR",
      );
      assert.isFalse(failed.ok);
    }),
  );
});

describe("slackDriver.invoke", () => {
  it.effect("dispatches all seven operations to the Slack Web API", () =>
    Effect.gen(function* () {
      const http = fakeHttp((request) => {
        if (request.method === "POST") {
          return jsonResponse(200, { ok: true, ts: "1700000000.000200", channel: "C1" });
        }
        return jsonResponse(200, { ok: true, channels: [], messages: [] });
      });

      const list = yield* invokeSlack({
        http,
        operation: "slack.list_channels",
        arguments: { limit: 25, cursor: "abc" },
      }).effect;
      assert.deepStrictEqual(list, {
        ok: true,
        data: { ok: true, channels: [], messages: [] },
      });
      assert.strictEqual(
        http.requests[0]!.url,
        "https://slack.com/api/conversations.list?limit=25&cursor=abc",
      );
      assert.strictEqual(http.requests[0]!.method, "GET");

      yield* invokeSlack({
        http,
        operation: "slack.read_messages",
        arguments: {
          channel: "C1",
          limit: 10,
          cursor: "next",
          oldest: "100",
          latest: "200",
          inclusive: true,
        },
      }).effect;
      assert.strictEqual(
        http.requests[1]!.url,
        "https://slack.com/api/conversations.history?channel=C1&limit=10&cursor=next&oldest=100&latest=200&inclusive=true",
      );
      assert.strictEqual(http.requests[1]!.method, "GET");

      yield* invokeSlack({
        http,
        operation: "slack.read_thread",
        arguments: { channel: "C1", ts: "1700000000.000100", limit: 5, cursor: "c" },
      }).effect;
      assert.strictEqual(
        http.requests[2]!.url,
        "https://slack.com/api/conversations.replies?channel=C1&ts=1700000000.000100&limit=5&cursor=c",
      );
      assert.strictEqual(http.requests[2]!.method, "GET");

      yield* invokeSlack({
        http,
        operation: "slack.search_messages",
        arguments: {
          query: "hello world",
          sort: "timestamp",
          sort_dir: "desc",
          count: 20,
          page: 2,
        },
      }).effect;
      assert.strictEqual(
        http.requests[3]!.url,
        "https://slack.com/api/search.messages?query=hello%20world&sort=timestamp&sort_dir=desc&count=20&page=2",
      );
      assert.strictEqual(http.requests[3]!.method, "GET");

      const sent = yield* invokeSlack({
        http,
        operation: "slack.send_message",
        arguments: { channel: "C1", text: "Hello there" },
      }).effect;
      assert.deepStrictEqual(sent, {
        ok: true,
        data: { ok: true, ts: "1700000000.000200", channel: "C1" },
        externalResultId: "1700000000.000200",
      });
      assert.strictEqual(http.requests[4]!.url, "https://slack.com/api/chat.postMessage");
      assert.strictEqual(http.requests[4]!.method, "POST");
      assert.strictEqual(http.requests[4]!.body, '{"channel":"C1","text":"Hello there"}');
      assert.strictEqual(http.requests[4]!.headers?.["Authorization"], "Bearer xoxb-test");
      assert.include(http.requests[4]!.headers?.["Content-Type"] ?? "", "application/json");

      yield* invokeSlack({
        http,
        operation: "slack.reply_thread",
        arguments: { channel: "C1", thread_ts: "1700000000.000100", text: "Reply" },
      }).effect;
      assert.strictEqual(http.requests[5]!.url, "https://slack.com/api/chat.postMessage");
      assert.strictEqual(
        http.requests[5]!.body,
        '{"channel":"C1","text":"Reply","thread_ts":"1700000000.000100"}',
      );

      yield* invokeSlack({
        http,
        operation: "slack.add_reaction",
        arguments: { channel: "C1", timestamp: "1700000000.000100", name: "thumbsup" },
      }).effect;
      assert.strictEqual(http.requests[6]!.url, "https://slack.com/api/reactions.add");
      assert.strictEqual(http.requests[6]!.method, "POST");
      assert.strictEqual(
        http.requests[6]!.body,
        '{"channel":"C1","timestamp":"1700000000.000100","name":"thumbsup"}',
      );
    }),
  );

  it.effect("enforces channel allowlists and direct-message policy on writes", () =>
    Effect.gen(function* () {
      const http = fakeHttp(() => jsonResponse(200, { ok: true, ts: "1.2" }));

      yield* expectDriverError(
        invokeSlack({
          http,
          config: slackConfig({ allowedChannelIds: ["C_ALLOWED"] }),
          operation: "slack.send_message",
          arguments: { channel: "C_OTHER", text: "nope" },
        }).effect,
        "SLK_DESTINATION_NOT_ALLOWED",
      );
      yield* expectDriverError(
        invokeSlack({
          http,
          config: slackConfig({ allowedChannelIds: ["C_ALLOWED"] }),
          operation: "slack.reply_thread",
          arguments: { channel: "C_OTHER", thread_ts: "1.2", text: "nope" },
        }).effect,
        "SLK_DESTINATION_NOT_ALLOWED",
      );
      yield* expectDriverError(
        invokeSlack({
          http,
          config: slackConfig({ allowedChannelIds: ["C_ALLOWED"] }),
          operation: "slack.add_reaction",
          arguments: { channel: "C_OTHER", timestamp: "1.2", name: "thumbsup" },
        }).effect,
        "SLK_DESTINATION_NOT_ALLOWED",
      );
      yield* expectDriverError(
        invokeSlack({
          http,
          operation: "slack.send_message",
          arguments: { channel: "C2", text: "nope" },
          allowedDestinations: ["channel:C_ALLOWED", "slack:C_THIRD"],
        }).effect,
        "SLK_DESTINATION_NOT_ALLOWED",
      );
      yield* expectDriverError(
        invokeSlack({
          http,
          operation: "slack.send_message",
          arguments: { channel: "D_DIRECT", text: "nope" },
        }).effect,
        "SLK_DM_NOT_ALLOWED",
      );
      assert.strictEqual(http.requests.length, 0);

      yield* invokeSlack({
        http,
        config: slackConfig({ allowedChannelIds: ["C_ALLOWED"] }),
        operation: "slack.send_message",
        arguments: { channel: "C_ALLOWED", text: "allowed" },
        allowedDestinations: ["slack:C_ALLOWED"],
      }).effect;
      assert.strictEqual(http.requests.length, 1);
      assert.strictEqual(http.requests[0]!.body, '{"channel":"C_ALLOWED","text":"allowed"}');

      yield* invokeSlack({
        http,
        config: slackConfig({ allowDirectMessages: true }),
        operation: "slack.send_message",
        arguments: { channel: "D_DIRECT", text: "dm" },
      }).effect;
      assert.strictEqual(http.requests.length, 2);
    }),
  );

  it.effect("maps Slack API errors and validates operations and arguments", () =>
    Effect.gen(function* () {
      const limitedHttp = fakeHttp(() => jsonResponse(200, { ok: false, error: "ratelimited" }));
      const limited = yield* expectDriverError(
        invokeSlack({ http: limitedHttp, operation: "slack.list_channels" }).effect,
        "SLK_RATELIMITED",
      );
      assert.isTrue(limited.retryable);

      const revokedHttp = fakeHttp(() => jsonResponse(200, { ok: false, error: "token_revoked" }));
      const revoked = yield* expectDriverError(
        invokeSlack({ http: revokedHttp, operation: "slack.list_channels" }).effect,
        "SLK_AUTH_FAILED",
      );
      assert.isFalse(revoked.retryable);

      const invalidAuthHttp = fakeHttp(() =>
        jsonResponse(200, { ok: false, error: "invalid_auth" }),
      );
      const invalidAuth = yield* expectDriverError(
        invokeSlack({ http: invalidAuthHttp, operation: "slack.list_channels" }).effect,
        "SLK_AUTH_FAILED",
      );
      assert.isFalse(invalidAuth.retryable);

      const http429 = fakeHttp(() => emptyResponse(429));
      const rateLimitedByStatus = yield* expectDriverError(
        invokeSlack({ http: http429, operation: "slack.list_channels" }).effect,
        "SLK_RATELIMITED",
      );
      assert.isTrue(rateLimitedByStatus.retryable);

      const apiErrorHttp = fakeHttp(() =>
        jsonResponse(200, { ok: false, error: "channel_not_found" }),
      );
      const apiError = yield* expectDriverError(
        invokeSlack({
          http: apiErrorHttp,
          operation: "slack.read_messages",
          arguments: { channel: "C_MISSING" },
        }).effect,
        "SLK_API_ERROR",
      );
      assert.isFalse(apiError.retryable);

      yield* expectDriverError(
        invokeSlack({ http: limitedHttp, operation: "slack.delete_everything" }).effect,
        "SLK_UNKNOWN_OPERATION",
      );
      yield* expectDriverError(
        invokeSlack({
          http: limitedHttp,
          operation: "slack.send_message",
          arguments: { channel: "C1", text: "hi", extra: true },
        }).effect,
        "SLK_INVALID_ARGUMENTS",
      );
      yield* expectDriverError(
        invokeSlack({
          http: limitedHttp,
          operation: "slack.send_message",
          arguments: { channel: "C1" },
        }).effect,
        "SLK_INVALID_ARGUMENTS",
      );
      yield* expectDriverError(
        invokeSlack({
          http: limitedHttp,
          operation: "slack.list_channels",
          arguments: { limit: 0 },
        }).effect,
        "SLK_INVALID_ARGUMENTS",
      );
      yield* expectDriverError(
        invokeSlack({
          http: limitedHttp,
          operation: "slack.list_channels",
          credentials: {},
        }).effect,
        "SLK_AUTH_MISSING",
      );
    }),
  );
});

describe("slackDriver.verifyInbound", () => {
  it.effect("accepts a valid HMAC-SHA256 signature and rejects tampered or stale requests", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const credentials = fakeCredentials({ "signing-secret": SIGNING_SECRET });
      const events = '{"type":"event_callback","event_id":"Ev1"}';

      const verified = yield* slackDriver.verifyInbound!({
        config: slackConfig(),
        credentials,
        request: signedRequest(events),
      });
      assert.deepStrictEqual(verified, { verified: true });

      const tampered = yield* slackDriver.verifyInbound!({
        config: slackConfig(),
        credentials,
        request: inboundRequest(
          {
            "x-slack-request-timestamp": String(NOW_SECONDS),
            "x-slack-signature": signSlack(SIGNING_SECRET, String(NOW_SECONDS), events),
          },
          `${events} `,
        ),
      });
      assert.deepStrictEqual(tampered, { verified: false, errorCode: "SLK_SIGNATURE_INVALID" });

      const wrongSecret = yield* slackDriver.verifyInbound!({
        config: slackConfig(),
        credentials: fakeCredentials({ signingSecret: "other-secret" }),
        request: signedRequest(events),
      });
      assert.deepStrictEqual(wrongSecret, {
        verified: false,
        errorCode: "SLK_SIGNATURE_INVALID",
      });

      const stale = yield* slackDriver.verifyInbound!({
        config: slackConfig(),
        credentials,
        request: signedRequest(events, String(NOW_SECONDS - 301)),
      });
      assert.deepStrictEqual(stale, { verified: false, errorCode: "SLK_TIMESTAMP_EXPIRED" });

      const boundary = yield* slackDriver.verifyInbound!({
        config: slackConfig(),
        credentials,
        request: signedRequest(events, String(NOW_SECONDS - 300)),
      });
      assert.deepStrictEqual(boundary, { verified: true });

      const badTimestamp = yield* slackDriver.verifyInbound!({
        config: slackConfig(),
        credentials,
        request: inboundRequest(
          {
            "x-slack-request-timestamp": "not-a-number",
            "x-slack-signature": `v0=${"0".repeat(64)}`,
          },
          events,
        ),
      });
      assert.deepStrictEqual(badTimestamp, { verified: false, errorCode: "SLK_TIMESTAMP_INVALID" });

      const missingTimestamp = yield* slackDriver.verifyInbound!({
        config: slackConfig(),
        credentials,
        request: inboundRequest({ "x-slack-signature": `v0=${"0".repeat(64)}` }, events),
      });
      assert.deepStrictEqual(missingTimestamp, {
        verified: false,
        errorCode: "SLK_TIMESTAMP_INVALID",
      });

      const missingSignature = yield* slackDriver.verifyInbound!({
        config: slackConfig(),
        credentials,
        request: inboundRequest({ "x-slack-request-timestamp": String(NOW_SECONDS) }, events),
      });
      assert.deepStrictEqual(missingSignature, {
        verified: false,
        errorCode: "SLK_SIGNATURE_INVALID",
      });

      const missingSecret = yield* slackDriver.verifyInbound!({
        config: slackConfig(),
        credentials: fakeCredentials({}),
        request: signedRequest(events),
      });
      assert.deepStrictEqual(missingSecret, {
        verified: false,
        errorCode: "SLK_SIGNING_SECRET_MISSING",
      });
    }),
  );

  it.effect("answers a signed url_verification challenge", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const credentials = fakeCredentials({ "signing-secret": SIGNING_SECRET });
      const challengeBody = '{"type":"url_verification","challenge":"challenge-value"}';
      const result = yield* slackDriver.verifyInbound!({
        config: slackConfig(),
        credentials,
        request: signedRequest(challengeBody),
      });
      assert.deepStrictEqual(result, {
        verified: true,
        challengeResponse: {
          status: 200,
          contentType: "application/json",
          body: '{"challenge":"challenge-value"}',
        },
      });

      const unsigned = yield* slackDriver.verifyInbound!({
        config: slackConfig(),
        credentials,
        request: inboundRequest(
          {
            "x-slack-request-timestamp": String(NOW_SECONDS),
            "x-slack-signature": "v0=deadbeef",
          },
          challengeBody,
        ),
      });
      assert.deepStrictEqual(unsigned, { verified: false, errorCode: "SLK_SIGNATURE_INVALID" });
    }),
  );
});

describe("slackDriver.normalizeInbound", () => {
  it.effect("normalizes app_mention and message events", () =>
    Effect.gen(function* () {
      const mentionBody = JSON.stringify({
        type: "event_callback",
        team_id: "T123",
        event_id: "Ev123",
        event_time: 1_700_000_000,
        event: {
          type: "app_mention",
          user: "U_HUMAN",
          channel: "C1",
          ts: "1700000000.000100",
          event_ts: "1700000000.000100",
          text: "<@U_BOT> hello",
        },
      });
      const mention = yield* slackDriver.normalizeInbound!({
        config: slackConfig({ botUserId: "U_BOT" }),
        request: inboundRequest({}, mentionBody),
      });
      assert.deepStrictEqual(mention, {
        externalEventId: "Ev123",
        externalAccountId: "T123",
        externalChannelId: "C1",
        externalThreadId: "1700000000.000100",
        senderId: "U_HUMAN",
        senderName: null,
        isSelfEvent: false,
        eventType: "app_mention",
        text: "<@U_BOT> hello",
        timestamp: "1700000000.000100",
        metadata: {
          eventTs: "1700000000.000100",
          eventTime: 1_700_000_000,
        },
      });

      const replyBody = JSON.stringify({
        type: "event_callback",
        team_id: "T123",
        event_id: "Ev124",
        event: {
          type: "message",
          subtype: "thread_broadcast",
          channel: "C1",
          channel_type: "channel",
          user: "U_HUMAN",
          ts: "1700000002.000200",
          thread_ts: "1700000000.000100",
          text: "thread reply",
        },
      });
      const reply = yield* slackDriver.normalizeInbound!({
        config: slackConfig({ botUserId: "U_BOT" }),
        request: inboundRequest({}, replyBody),
      });
      assert.strictEqual(reply?.externalThreadId, "1700000000.000100");
      assert.strictEqual(reply?.timestamp, "1700000002.000200");
      assert.strictEqual(reply?.externalChannelId, "C1");
      assert.strictEqual(reply?.isSelfEvent, false);
    }),
  );

  it.effect("detects bot and self-authored events to prevent reply loops", () =>
    Effect.gen(function* () {
      const botEventBody = JSON.stringify({
        type: "event_callback",
        team_id: "T123",
        event_id: "EvBot",
        event: {
          type: "message",
          bot_id: "B123",
          channel: "C1",
          ts: "1700000000.000100",
          text: "from a bot",
        },
      });
      const botEvent = yield* slackDriver.normalizeInbound!({
        config: slackConfig(),
        request: inboundRequest({}, botEventBody),
      });
      assert.strictEqual(botEvent?.isSelfEvent, true);

      const botMessageBody = JSON.stringify({
        type: "event_callback",
        team_id: "T123",
        event_id: "EvSubtype",
        event: {
          type: "message",
          subtype: "bot_message",
          channel: "C1",
          ts: "1700000000.000200",
          text: "from a webhook",
        },
      });
      const botMessage = yield* slackDriver.normalizeInbound!({
        config: slackConfig(),
        request: inboundRequest({}, botMessageBody),
      });
      assert.strictEqual(botMessage?.isSelfEvent, true);

      const ownUserBody = JSON.stringify({
        type: "event_callback",
        team_id: "T123",
        event_id: "EvSelf",
        event: {
          type: "message",
          user: "U_BOT",
          channel: "D1",
          channel_type: "im",
          ts: "1700000000.000300",
          text: "my own message",
        },
      });
      const ownUser = yield* slackDriver.normalizeInbound!({
        config: slackConfig({ botUserId: "U_BOT" }),
        request: inboundRequest({}, ownUserBody),
      });
      assert.strictEqual(ownUser?.isSelfEvent, true);
      assert.strictEqual(ownUser?.senderId, "U_BOT");
      assert.strictEqual(ownUser?.metadata["channelType"], "im");

      const dmBody = JSON.stringify({
        type: "event_callback",
        team_id: "T123",
        event_id: "EvDm",
        event: {
          type: "message.im",
          user: "U_HUMAN",
          channel: "D1",
          ts: "1700000000.000400",
          text: "dm from human",
        },
      });
      const dm = yield* slackDriver.normalizeInbound!({
        config: slackConfig({ botUserId: "U_BOT" }),
        request: inboundRequest({}, dmBody),
      });
      assert.strictEqual(dm?.eventType, "message.im");
      assert.strictEqual(dm?.isSelfEvent, false);
    }),
  );

  it.effect("ignores non-event payloads and unsupported event types", () =>
    Effect.gen(function* () {
      const challenge = '{"type":"url_verification","challenge":"abc"}';
      const challengeResult = yield* slackDriver.normalizeInbound!({
        config: slackConfig(),
        request: inboundRequest({}, challenge),
      });
      assert.isNull(challengeResult);

      const malformed = yield* slackDriver.normalizeInbound!({
        config: slackConfig(),
        request: inboundRequest({}, "not json"),
      });
      assert.isNull(malformed);

      const unsupported = JSON.stringify({
        type: "event_callback",
        team_id: "T123",
        event_id: "EvUnsupported",
        event: { type: "reaction_added", user: "U_HUMAN", channel: "C1" },
      });
      const unsupportedResult = yield* slackDriver.normalizeInbound!({
        config: slackConfig(),
        request: inboundRequest({}, unsupported),
      });
      assert.isNull(unsupportedResult);

      const missingEventId = JSON.stringify({
        type: "event_callback",
        team_id: "T123",
        event: { type: "message", user: "U_HUMAN", channel: "C1", text: "hi" },
      });
      const missingEventIdResult = yield* slackDriver.normalizeInbound!({
        config: slackConfig(),
        request: inboundRequest({}, missingEventId),
      });
      assert.isNull(missingEventIdResult);
    }),
  );
});
