// oxlint-disable-next-line effecttsgo/node-builtin-import -- The tests sign Discord, GitHub, Jira and Linear webhooks the same way the vendors do.
import * as NodeCrypto from "node:crypto";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { BOT_CONNECTOR_CATALOG } from "./catalog.ts";
import { discordDriver } from "./discord.ts";
import { githubDriver } from "./github.ts";
import { googleDriver } from "./google.ts";
import { jiraDriver } from "./jira.ts";
import { linearDriver } from "./linear.ts";
import { notionDriver } from "./notion.ts";
import { telegramDriver } from "./telegram.ts";
import {
  BotDriverError,
  type BotConnectorDriver,
  type DriverCredentialHandle,
  type DriverHttpClient,
  type DriverHttpRequest,
  type DriverHttpResponse,
  type DriverInvokeContext,
  type DriverInboundRequest,
} from "./types.ts";

const makeCredentials = (slots: Readonly<Record<string, string>>): DriverCredentialHandle => ({
  get: (slot) => Effect.succeed(slots[slot] ?? null),
  require: (slot) => {
    const value = slots[slot];
    return value === undefined || value.length === 0
      ? Effect.fail(
          new BotDriverError({
            code: "missing_credential",
            message: `Missing credential slot ${slot}.`,
            retryable: false,
          }),
        )
      : Effect.succeed(value);
  },
  listConfiguredSlots: () => Object.keys(slots),
  secretValues: () => Effect.succeed(Object.values(slots)),
});

const jsonResponse = (
  status: number,
  body: unknown,
  headers: Readonly<Record<string, string>> = {},
): DriverHttpResponse => ({
  status,
  headers,
  bodyText: typeof body === "string" ? body : JSON.stringify(body),
});

type Responder = (request: DriverHttpRequest) => DriverHttpResponse;

const makeHttp = (responder: Responder) => {
  const requests: Array<DriverHttpRequest> = [];
  const http: DriverHttpClient = {
    request: (request) =>
      Effect.sync(() => {
        requests.push(request);
        return responder(request);
      }),
  };
  return { http, requests };
};

const sequence = (...responses: ReadonlyArray<DriverHttpResponse>): Responder => {
  let index = 0;
  return () => responses[Math.min(index++, responses.length - 1)]!;
};

const failingHttp = (error: BotDriverError): DriverHttpClient => ({
  request: () => Effect.fail(error),
});

const expectFailure = <A, E>(effect: Effect.Effect<A, E>): Effect.Effect<BotDriverError> =>
  Effect.map(
    Effect.match(effect, {
      onFailure: (error) => error as BotDriverError,
      onSuccess: () => {
        assert.fail("Expected the effect to fail.");
      },
    }),
    (error) => {
      assert.instanceOf(error, BotDriverError);
      return error;
    },
  );

const invokeContext = (
  driver: BotConnectorDriver,
  options: {
    readonly http: DriverHttpClient;
    readonly operation: string;
    readonly config?: Readonly<Record<string, unknown>>;
    readonly slots?: Readonly<Record<string, string>>;
    readonly args?: Readonly<Record<string, unknown>>;
    readonly allowedDestinations?: ReadonlyArray<string>;
  },
): DriverInvokeContext => ({
  connectionId: "conn-1",
  agentId: "agent-1",
  config: options.config ?? {},
  credentials: makeCredentials(options.slots ?? {}),
  http: options.http,
  operation: options.operation,
  arguments: options.args ?? {},
  allowedDestinations: options.allowedDestinations ?? [],
});

const inboundRequest = (
  body: unknown,
  headers: Readonly<Record<string, string>> = {},
  query: Readonly<Record<string, string>> = {},
): DriverInboundRequest => {
  const rawBodyText = typeof body === "string" ? body : JSON.stringify(body);
  return {
    headers,
    rawBody: Buffer.from(rawBodyText, "utf8"),
    rawBodyText,
    query,
  };
};

const headerLookup = (
  headers: Readonly<Record<string, string>> | undefined,
  name: string,
): string | undefined => {
  if (headers === undefined) return undefined;
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) return value;
  }
  return undefined;
};

it.effect("the seven app drivers match the catalog credential slots and default operations", () =>
  Effect.gen(function* () {
    const drivers: ReadonlyArray<BotConnectorDriver> = [
      discordDriver,
      telegramDriver,
      githubDriver,
      linearDriver,
      jiraDriver,
      notionDriver,
      googleDriver,
    ];
    assert.equal(drivers.length, 7);
    assert.equal(new Set(drivers.map((driver) => driver.id)).size, 7);

    for (const driver of drivers) {
      const entry = BOT_CONNECTOR_CATALOG.find((candidate) => candidate.id === driver.id);
      assert.isDefined(entry, driver.id);
      assert.equal(driver.kind, "app");
      assert.equal(driver.capabilities.supportsOutbound, true);

      const operations = yield* driver.listOperations({
        connectionId: "conn-1",
        config: {},
        credentials: makeCredentials({}),
        http: makeHttp(() => jsonResponse(200, {})).http,
      });
      const names = operations.map((operation) => operation.name);
      assert.equal(new Set(names).size, names.length, `${driver.id} has duplicate operation names`);
      for (const defaultOperation of entry!.defaultOperations) {
        assert.include(names, defaultOperation, `${driver.id} is missing ${defaultOperation}`);
      }
    }
  }),
);

const discordKeys = NodeCrypto.generateKeyPairSync("ed25519");
const discordPublicKeyDer = discordKeys.publicKey.export({ format: "der", type: "spki" });
const discordPublicKeyHex = Buffer.from(discordPublicKeyDer).subarray(-32).toString("hex");

const signDiscord = (timestamp: string, body: string): string =>
  NodeCrypto.sign(
    null,
    Buffer.from(`${timestamp}${body}`, "utf8"),
    discordKeys.privateKey,
  ).toString("hex");

it.effect("discord test() authenticates with the bot token and reports the bot account", () =>
  Effect.gen(function* () {
    const { http, requests } = makeHttp(() =>
      jsonResponse(200, { id: "999", username: "puku", global_name: "Puku Bot" }),
    );
    const result = yield* discordDriver.test({
      connectionId: "conn-1",
      config: {},
      credentials: makeCredentials({ "bot-token": "discord-token" }),
      http,
    });
    assert.equal(result.ok, true);
    assert.equal(result.accountLabel, "Puku Bot");
    assert.equal(result.externalAccountId, "999");
    assert.equal(requests[0]!.url, "https://discord.com/api/v10/users/@me");
    assert.equal(headerLookup(requests[0]!.headers, "authorization"), "Bot discord-token");
  }),
);

it.effect("discord test() reports authentication and HTTP failures as results", () =>
  Effect.gen(function* () {
    const unauthorized = yield* discordDriver.test({
      connectionId: "conn-1",
      config: {},
      credentials: makeCredentials({ "bot-token": "discord-token" }),
      http: makeHttp(() => jsonResponse(401, { message: "401: Unauthorized" })).http,
    });
    assert.deepEqual(unauthorized, {
      ok: false,
      errorCode: "unauthorized",
      message: "Discord rejected the bot token.",
    });

    const rateLimited = yield* discordDriver.test({
      connectionId: "conn-1",
      config: {},
      credentials: makeCredentials({ "bot-token": "discord-token" }),
      http: makeHttp(() => jsonResponse(429, { message: "rate limited" })).http,
    });
    assert.equal(rateLimited.ok, false);
    assert.equal(rateLimited.errorCode, "rate_limited");
  }),
);

it.effect("discord validateConfig applies defaults and rejects malformed config", () =>
  Effect.gen(function* () {
    const normalized = yield* discordDriver.validateConfig({ guildId: " g1 " });
    assert.deepEqual(normalized, {
      guildId: "g1",
      allowedChannelIds: [],
      allowDirectMessages: false,
    });

    const invalid = yield* expectFailure(
      discordDriver.validateConfig({ allowedChannelIds: ["ok", ""] }),
    );
    assert.equal(invalid.code, "invalid_config");

    const invalidDm = yield* expectFailure(
      discordDriver.validateConfig({ allowDirectMessages: "yes" }),
    );
    assert.equal(invalidDm.code, "invalid_config");
  }),
);

it.effect("discord read and write operations enforce allowed channels and destinations", () =>
  Effect.gen(function* () {
    const list = makeHttp(() => jsonResponse(200, [{ id: "c1", name: "general" }]));
    const channelsResult = yield* discordDriver.invoke(
      invokeContext(discordDriver, {
        http: list.http,
        operation: "channels.list",
        config: { guildId: "g1" },
        slots: { "bot-token": "discord-token" },
      }),
    );
    assert.equal(channelsResult.ok, true);
    assert.equal(list.requests[0]!.method, "GET");
    assert.equal(list.requests[0]!.url, "https://discord.com/api/v10/guilds/g1/channels");

    const messages = makeHttp(() => jsonResponse(200, [{ id: "m1", content: "hello" }]));
    const readResult = yield* discordDriver.invoke(
      invokeContext(discordDriver, {
        http: messages.http,
        operation: "messages.read",
        config: { defaultChannelId: "c1" },
        slots: { "bot-token": "discord-token" },
        args: { limit: 5 },
        allowedDestinations: ["c1"],
      }),
    );
    assert.equal(readResult.ok, true);
    assert.equal(
      messages.requests[0]!.url,
      "https://discord.com/api/v10/channels/c1/messages?limit=5",
    );

    const deniedRead = yield* expectFailure(
      discordDriver.invoke(
        invokeContext(discordDriver, {
          http: makeHttp(() => jsonResponse(200, [])).http,
          operation: "discord.read_messages",
          config: { defaultChannelId: "c2" },
          slots: { "bot-token": "discord-token" },
          allowedDestinations: ["c1"],
        }),
      ),
    );
    assert.equal(deniedRead.code, "destination_not_allowed");

    const send = makeHttp(() => jsonResponse(200, { id: "m2" }));
    const sendResult = yield* discordDriver.invoke(
      invokeContext(discordDriver, {
        http: send.http,
        operation: "messages.send",
        config: { defaultChannelId: "c1" },
        slots: { "bot-token": "discord-token" },
        args: { content: "hi there", messageId: "m1" },
        allowedDestinations: ["c1"],
      }),
    );
    assert.equal(sendResult.ok, true);
    assert.equal(sendResult.externalResultId, "m2");
    assert.equal(send.requests[0]!.method, "POST");
    assert.deepEqual(JSON.parse(send.requests[0]!.body ?? "{}"), {
      content: "hi there",
      message_reference: { message_id: "m1" },
    });

    const reply = makeHttp(() => jsonResponse(200, { id: "m3" }));
    const replyResult = yield* discordDriver.invoke(
      invokeContext(discordDriver, {
        http: reply.http,
        operation: "discord.reply_message",
        config: { allowedChannelIds: ["c1"] },
        slots: { "bot-token": "discord-token" },
        args: { channelId: "c1", messageId: "m1", content: "reply" },
      }),
    );
    assert.equal(replyResult.ok, true);
    assert.deepEqual(JSON.parse(reply.requests[0]!.body ?? "{}"), {
      content: "reply",
      message_reference: { message_id: "m1" },
    });

    const deniedSend = yield* expectFailure(
      discordDriver.invoke(
        invokeContext(discordDriver, {
          http: makeHttp(() => jsonResponse(200, { id: "m4" })).http,
          operation: "discord.send_message",
          config: { defaultChannelId: "c9" },
          slots: { "bot-token": "discord-token" },
          args: { content: "nope" },
          allowedDestinations: ["c1"],
        }),
      ),
    );
    assert.equal(deniedSend.code, "destination_not_allowed");
  }),
);

it.effect("discord verifyInbound validates Ed25519 signatures and answers PING challenges", () =>
  Effect.gen(function* () {
    const timestamp = "1700000000";
    const pingBody = JSON.stringify({ id: "1", type: 1, token: "tok" });
    const signature = signDiscord(timestamp, pingBody);
    const pingRequest = inboundRequest(pingBody, {
      "x-signature-ed25519": signature,
      "x-signature-timestamp": timestamp,
    });

    const pingResult = yield* discordDriver.verifyInbound!({
      config: {},
      credentials: makeCredentials({ "public-key": discordPublicKeyHex }),
      request: pingRequest,
    });
    assert.equal(pingResult.verified, true);
    assert.deepEqual(JSON.parse(pingResult.challengeResponse!.body), { type: 1 });
    assert.equal(pingResult.challengeResponse!.contentType, "application/json");

    const invalidSignature = signDiscord(timestamp, `${pingBody} `);
    const invalidResult = yield* discordDriver.verifyInbound!({
      config: {},
      credentials: makeCredentials({ "public-key": discordPublicKeyHex }),
      request: inboundRequest(pingBody, {
        "x-signature-ed25519": invalidSignature,
        "x-signature-timestamp": timestamp,
      }),
    });
    assert.equal(invalidResult.verified, false);
    assert.equal(invalidResult.errorCode, "invalid_signature");

    const tamperedBody = JSON.stringify({ id: "1", type: 1, token: "tampered" });
    const tamperedResult = yield* discordDriver.verifyInbound!({
      config: {},
      credentials: makeCredentials({ "public-key": discordPublicKeyHex }),
      request: inboundRequest(tamperedBody, {
        "x-signature-ed25519": signature,
        "x-signature-timestamp": timestamp,
      }),
    });
    assert.equal(tamperedResult.verified, false);
    assert.equal(tamperedResult.errorCode, "invalid_signature");

    const missingKey = yield* discordDriver.verifyInbound!({
      config: {},
      credentials: makeCredentials({}),
      request: pingRequest,
    });
    assert.equal(missingKey.verified, false);
    assert.equal(missingKey.errorCode, "missing_public_key");

    const missingSignature = yield* discordDriver.verifyInbound!({
      config: {},
      credentials: makeCredentials({ "public-key": discordPublicKeyHex }),
      request: inboundRequest(pingBody, { "x-signature-timestamp": timestamp }),
    });
    assert.equal(missingSignature.verified, false);
    assert.equal(missingSignature.errorCode, "missing_signature");

    const noChallenge = JSON.stringify({
      id: "123",
      type: 2,
      guild_id: "g1",
      channel_id: "c1",
      token: "tok",
      data: { name: "status", options: [{ name: "verbose", value: true }] },
      member: { nick: "Alice", user: { id: "u1", username: "alice" } },
    });
    const commandResult = yield* discordDriver.verifyInbound!({
      config: {},
      credentials: makeCredentials({ "public-key": discordPublicKeyHex }),
      request: inboundRequest(noChallenge, {
        "x-signature-ed25519": signDiscord(timestamp, noChallenge),
        "x-signature-timestamp": timestamp,
      }),
    });
    assert.equal(commandResult.verified, true);
    assert.isUndefined(commandResult.challengeResponse);
  }),
);

it.effect("discord normalizeInbound extracts interaction context and self events", () =>
  Effect.gen(function* () {
    const payload = {
      id: "123456789012345678",
      type: 2,
      guild_id: "g1",
      channel_id: "c1",
      token: "interaction-token",
      data: {
        name: "deploy",
        options: [{ name: "env", value: "prod" }],
      },
      member: { nick: "Alice", user: { id: "u1", username: "alice" } },
    };
    const normalized = yield* discordDriver.normalizeInbound!({
      config: { botUserId: "u1" },
      request: inboundRequest(payload),
    });
    assert.isNotNull(normalized);
    assert.equal(normalized!.externalEventId, "123456789012345678");
    assert.equal(normalized!.externalAccountId, "g1");
    assert.equal(normalized!.externalChannelId, "c1");
    assert.equal(normalized!.externalThreadId, "c1");
    assert.equal(normalized!.senderId, "u1");
    assert.equal(normalized!.senderName, "Alice");
    assert.equal(normalized!.isSelfEvent, true);
    assert.equal(normalized!.eventType, "command");
    assert.equal(normalized!.text, "prod");
    assert.match(normalized!.timestamp, /^\d{4}-\d{2}-\d{2}T/);
    assert.equal(normalized!.metadata.commandName, "deploy");

    const other = yield* discordDriver.normalizeInbound!({
      config: { botUserId: "bot-1" },
      request: inboundRequest(payload),
    });
    assert.equal(other!.isSelfEvent, false);

    const invalid = yield* discordDriver.normalizeInbound!({
      config: {},
      request: inboundRequest("not json"),
    });
    assert.isNull(invalid);
  }),
);

const TELEGRAM_TOKEN = "123456789:AAFakeSecretTokenValue";

it.effect("telegram test() calls getMe and reports the bot username", () =>
  Effect.gen(function* () {
    const { http, requests } = makeHttp(() =>
      jsonResponse(200, {
        ok: true,
        result: { id: 42, is_bot: true, first_name: "Puku", username: "puku_bot" },
      }),
    );
    const result = yield* telegramDriver.test({
      connectionId: "conn-1",
      config: {},
      credentials: makeCredentials({ "bot-token": TELEGRAM_TOKEN }),
      http,
    });
    assert.equal(result.ok, true);
    assert.equal(result.accountLabel, "@puku_bot");
    assert.equal(result.externalAccountId, "42");
    assert.equal(requests[0]!.url, `https://api.telegram.org/bot${TELEGRAM_TOKEN}/getMe`);
  }),
);

it.effect(
  "telegram test() maps Telegram error payloads and HTTP failures without exposing the token",
  () =>
    Effect.gen(function* () {
      const unauthorized = yield* telegramDriver.test({
        connectionId: "conn-1",
        config: {},
        credentials: makeCredentials({ "bot-token": TELEGRAM_TOKEN }),
        http: makeHttp(() =>
          jsonResponse(200, {
            ok: false,
            error_code: 401,
            description: `Unauthorized token ${TELEGRAM_TOKEN}`,
          }),
        ).http,
      });
      assert.equal(unauthorized.ok, false);
      assert.equal(unauthorized.errorCode, "unauthorized");
      assert.notInclude(unauthorized.message ?? "", TELEGRAM_TOKEN);

      const httpFailure = yield* telegramDriver.test({
        connectionId: "conn-1",
        config: {},
        credentials: makeCredentials({ "bot-token": TELEGRAM_TOKEN }),
        http: makeHttp(() => jsonResponse(502, "bad gateway")).http,
      });
      assert.equal(httpFailure.ok, false);
      assert.equal(httpFailure.errorCode, "http_error");
      assert.notInclude(httpFailure.message ?? "", TELEGRAM_TOKEN);
    }),
);

it.effect("telegram errors from invoke and transport never contain the raw bot token", () =>
  Effect.gen(function* () {
    const invokeFailure = yield* expectFailure(
      telegramDriver.invoke(
        invokeContext(telegramDriver, {
          http: makeHttp(() =>
            jsonResponse(400, {
              ok: false,
              error_code: 400,
              description: `Bad Request: token ${TELEGRAM_TOKEN} is invalid`,
            }),
          ).http,
          operation: "telegram.send_message",
          config: { defaultChatId: "111" },
          slots: { "bot-token": TELEGRAM_TOKEN },
          args: { text: "hello" },
        }),
      ),
    );
    assert.equal(invokeFailure.code, "bad_request");
    assert.notInclude(invokeFailure.message, TELEGRAM_TOKEN);
    assert.include(invokeFailure.message, "[REDACTED]");

    const transportFailure = yield* expectFailure(
      telegramDriver.invoke(
        invokeContext(telegramDriver, {
          http: failingHttp(
            new BotDriverError({
              code: "transport_error",
              message: `connect failed for https://api.telegram.org/bot${TELEGRAM_TOKEN}/sendMessage`,
              retryable: true,
            }),
          ),
          operation: "telegram.get_me",
          slots: { "bot-token": TELEGRAM_TOKEN },
        }),
      ),
    );
    assert.equal(transportFailure.code, "transport_error");
    assert.notInclude(transportFailure.message, TELEGRAM_TOKEN);
    assert.include(transportFailure.message, "[REDACTED]");
  }),
);

it.effect("telegram read and write operations enforce allowed chats and group policy", () =>
  Effect.gen(function* () {
    const updates = makeHttp(() => jsonResponse(200, { ok: true, result: [{ update_id: 1 }] }));
    const updatesResult = yield* telegramDriver.invoke(
      invokeContext(telegramDriver, {
        http: updates.http,
        operation: "messages.read",
        slots: { "bot-token": TELEGRAM_TOKEN },
        args: { limit: 10, offset: 2, timeout: 0 },
        allowedDestinations: ["111"],
      }),
    );
    assert.equal(updatesResult.ok, true);
    assert.include(updates.requests[0]!.url, `/bot${TELEGRAM_TOKEN}/getUpdates`);
    assert.include(updates.requests[0]!.url, "limit=10");
    assert.include(updates.requests[0]!.url, "offset=2");

    const send = makeHttp(() =>
      jsonResponse(200, { ok: true, result: { message_id: 77, chat: { id: 111 } } }),
    );
    const sendResult = yield* telegramDriver.invoke(
      invokeContext(telegramDriver, {
        http: send.http,
        operation: "messages.send",
        config: { defaultChatId: "111" },
        slots: { "bot-token": TELEGRAM_TOKEN },
        args: { text: "hello", parseMode: "HTML" },
        allowedDestinations: ["111"],
      }),
    );
    assert.equal(sendResult.ok, true);
    assert.equal(sendResult.externalResultId, "77");
    assert.equal(send.requests[0]!.method, "POST");
    assert.deepEqual(JSON.parse(send.requests[0]!.body ?? "{}"), {
      chat_id: "111",
      text: "hello",
      parse_mode: "HTML",
    });

    const reply = makeHttp(() => jsonResponse(200, { ok: true, result: { message_id: 78 } }));
    const replyResult = yield* telegramDriver.invoke(
      invokeContext(telegramDriver, {
        http: reply.http,
        operation: "telegram.reply_message",
        config: { allowedChatIds: ["111"] },
        slots: { "bot-token": TELEGRAM_TOKEN },
        args: { chatId: "111", messageId: 77, text: "reply" },
      }),
    );
    assert.equal(replyResult.ok, true);
    assert.deepEqual(JSON.parse(reply.requests[0]!.body ?? "{}"), {
      chat_id: "111",
      text: "reply",
      reply_to_message_id: 77,
    });

    const deniedChat = yield* expectFailure(
      telegramDriver.invoke(
        invokeContext(telegramDriver, {
          http: makeHttp(() => jsonResponse(200, { ok: true, result: {} })).http,
          operation: "telegram.send_message",
          config: { defaultChatId: "222" },
          slots: { "bot-token": TELEGRAM_TOKEN },
          args: { text: "nope" },
          allowedDestinations: ["111"],
        }),
      ),
    );
    assert.equal(deniedChat.code, "destination_not_allowed");

    const groupDenied = yield* expectFailure(
      telegramDriver.invoke(
        invokeContext(telegramDriver, {
          http: makeHttp(() => jsonResponse(200, { ok: true, result: {} })).http,
          operation: "telegram.send_message",
          config: {},
          slots: { "bot-token": TELEGRAM_TOKEN },
          args: { chatId: "-100123", text: "nope" },
        }),
      ),
    );
    assert.equal(groupDenied.code, "destination_not_allowed");

    const groupAllowed = makeHttp(() => jsonResponse(200, { ok: true, result: { message_id: 1 } }));
    const groupResult = yield* telegramDriver.invoke(
      invokeContext(telegramDriver, {
        http: groupAllowed.http,
        operation: "telegram.send_message",
        config: { allowGroups: true },
        slots: { "bot-token": TELEGRAM_TOKEN },
        args: { chatId: "-100123", text: "group hello" },
      }),
    );
    assert.equal(groupResult.ok, true);
  }),
);

it.effect("telegram verifyInbound checks the secret header in constant time", () =>
  Effect.gen(function* () {
    const secret = "tg-secret-value";
    const body = { update_id: 1, message: { message_id: 2, chat: { id: 111 }, text: "hi" } };

    const verified = yield* telegramDriver.verifyInbound!({
      config: {},
      credentials: makeCredentials({ "webhook-secret": secret }),
      request: inboundRequest(body, { "X-Telegram-Bot-Api-Secret-Token": secret }),
    });
    assert.equal(verified.verified, true);

    const invalid = yield* telegramDriver.verifyInbound!({
      config: {},
      credentials: makeCredentials({ "webhook-secret": secret }),
      request: inboundRequest(body, { "X-Telegram-Bot-Api-Secret-Token": `${secret}-wrong` }),
    });
    assert.equal(invalid.verified, false);
    assert.equal(invalid.errorCode, "invalid_signature");

    const missing = yield* telegramDriver.verifyInbound!({
      config: {},
      credentials: makeCredentials({ "webhook-secret": secret }),
      request: inboundRequest(body, {}),
    });
    assert.equal(missing.verified, false);
    assert.equal(missing.errorCode, "missing_signature");

    const unconfigured = yield* telegramDriver.verifyInbound!({
      config: {},
      credentials: makeCredentials({}),
      request: inboundRequest(body, { "X-Telegram-Bot-Api-Secret-Token": secret }),
    });
    assert.equal(unconfigured.verified, false);
    assert.equal(unconfigured.errorCode, "webhook_secret_not_configured");
  }),
);

it.effect("telegram normalizeInbound marks bot senders as self events", () =>
  Effect.gen(function* () {
    const userUpdate = {
      update_id: 501,
      message: {
        message_id: 9,
        date: 1700000000,
        chat: { id: 111, type: "private" },
        from: {
          id: 111,
          is_bot: false,
          first_name: "Alice",
          last_name: "Smith",
          username: "alice",
        },
        text: "hello bot",
      },
    };
    const normalized = yield* telegramDriver.normalizeInbound!({
      config: { botUsername: "@puku_bot" },
      request: inboundRequest(userUpdate),
    });
    assert.isNotNull(normalized);
    assert.equal(normalized!.externalEventId, "501");
    assert.equal(normalized!.externalAccountId, "111");
    assert.equal(normalized!.externalChannelId, "111");
    assert.equal(normalized!.senderId, "111");
    assert.equal(normalized!.senderName, "Alice Smith");
    assert.equal(normalized!.isSelfEvent, false);
    assert.equal(normalized!.eventType, "message");
    assert.equal(normalized!.text, "hello bot");
    assert.equal(normalized!.timestamp, "2023-11-14T22:13:20.000Z");
    assert.equal(normalized!.metadata.chatType, "private");

    const botUpdate = {
      update_id: 502,
      message: {
        message_id: 10,
        date: 1700000001,
        chat: { id: -100999, type: "supergroup", title: "Ops" },
        from: { id: 42, is_bot: true, first_name: "Puku", username: "puku_bot" },
        text: "deploy finished",
      },
    };
    const botNormalized = yield* telegramDriver.normalizeInbound!({
      config: {},
      request: inboundRequest(botUpdate),
    });
    assert.equal(botNormalized!.isSelfEvent, true);
    assert.equal(botNormalized!.externalChannelId, "-100999");
    assert.equal(botNormalized!.metadata.chatTitle, "Ops");

    const usernameMatch = yield* telegramDriver.normalizeInbound!({
      config: { botUsername: "puku_bot" },
      request: inboundRequest({
        update_id: 503,
        message: {
          message_id: 11,
          date: 1700000002,
          chat: { id: 111, type: "private" },
          from: { id: 7, is_bot: false, username: "puku_bot" },
          text: "echo",
        },
      }),
    });
    assert.equal(usernameMatch!.isSelfEvent, true);

    assert.isNull(
      yield* telegramDriver.normalizeInbound!({
        config: {},
        request: inboundRequest({ nope: true }),
      }),
    );
  }),
);

it.effect("github test() authenticates with the access token and reports the account", () =>
  Effect.gen(function* () {
    const { http, requests } = makeHttp(() =>
      jsonResponse(200, { id: 7, login: "puku-bot", name: "Puku Bot" }),
    );
    const result = yield* githubDriver.test({
      connectionId: "conn-1",
      config: {},
      credentials: makeCredentials({ token: "ghp_token" }),
      http,
    });
    assert.equal(result.ok, true);
    assert.equal(result.accountLabel, "Puku Bot");
    assert.equal(result.externalAccountId, "7");
    assert.equal(requests[0]!.url, "https://api.github.com/user");
    assert.equal(headerLookup(requests[0]!.headers, "authorization"), "Bearer ghp_token");
    assert.equal(headerLookup(requests[0]!.headers, "x-github-api-version"), "2022-11-28");
    assert.equal(headerLookup(requests[0]!.headers, "user-agent"), "puku-bot-connector");
  }),
);

it.effect("github test() reports authentication failures", () =>
  Effect.gen(function* () {
    const unauthorized = yield* githubDriver.test({
      connectionId: "conn-1",
      config: {},
      credentials: makeCredentials({ token: "bad" }),
      http: makeHttp(() => jsonResponse(401, { message: "Bad credentials" })).http,
    });
    assert.equal(unauthorized.ok, false);
    assert.equal(unauthorized.errorCode, "unauthorized");

    const forbidden = yield* githubDriver.test({
      connectionId: "conn-1",
      config: {},
      credentials: makeCredentials({ token: "bad" }),
      http: makeHttp(() => jsonResponse(403, { message: "Forbidden" })).http,
    });
    assert.equal(forbidden.ok, false);
    assert.equal(forbidden.errorCode, "unauthorized");
  }),
);

it.effect("github operations enforce repository destinations and support catalog aliases", () =>
  Effect.gen(function* () {
    const list = makeHttp(() => jsonResponse(200, [{ number: 1, title: "Bug" }]));
    const listResult = yield* githubDriver.invoke(
      invokeContext(githubDriver, {
        http: list.http,
        operation: "issues.read",
        config: { defaultRepository: "acme/app" },
        slots: { token: "ghp_token" },
        args: { state: "open" },
        allowedDestinations: ["acme/*"],
      }),
    );
    assert.equal(listResult.ok, true);
    assert.equal(
      list.requests[0]!.url,
      "https://api.github.com/repos/acme/app/issues?state=open&per_page=30&page=1",
    );

    const get = makeHttp(() => jsonResponse(200, { number: 5, title: "Bug" }));
    const getResult = yield* githubDriver.invoke(
      invokeContext(githubDriver, {
        http: get.http,
        operation: "issues.read",
        config: { defaultRepository: "acme/app" },
        slots: { token: "ghp_token" },
        args: { issueNumber: 5 },
        allowedDestinations: ["acme/app"],
      }),
    );
    assert.equal(getResult.ok, true);
    assert.equal(get.requests[0]!.url, "https://api.github.com/repos/acme/app/issues/5");

    const create = makeHttp(() => jsonResponse(201, { number: 12, title: "New" }));
    const createResult = yield* githubDriver.invoke(
      invokeContext(githubDriver, {
        http: create.http,
        operation: "issues.write",
        config: { defaultRepository: "acme/app" },
        slots: { token: "ghp_token" },
        args: { title: "New", body: "Details", labels: ["bug"] },
        allowedDestinations: ["acme/app"],
      }),
    );
    assert.equal(createResult.ok, true);
    assert.equal(createResult.externalResultId, "12");
    assert.equal(create.requests[0]!.method, "POST");
    assert.equal(create.requests[0]!.url, "https://api.github.com/repos/acme/app/issues");
    assert.deepEqual(JSON.parse(create.requests[0]!.body ?? "{}"), {
      title: "New",
      body: "Details",
      labels: ["bug"],
    });

    const comment = makeHttp(() => jsonResponse(201, { id: 99 }));
    const commentResult = yield* githubDriver.invoke(
      invokeContext(githubDriver, {
        http: comment.http,
        operation: "issues.write",
        config: { defaultRepository: "acme/app" },
        slots: { token: "ghp_token" },
        args: { issueNumber: 12, body: "Looks good" },
        allowedDestinations: ["acme/app"],
      }),
    );
    assert.equal(commentResult.ok, true);
    assert.equal(commentResult.externalResultId, "99");
    assert.equal(
      comment.requests[0]!.url,
      "https://api.github.com/repos/acme/app/issues/12/comments",
    );

    const repos = makeHttp(() => jsonResponse(200, []));
    yield* githubDriver.invoke(
      invokeContext(githubDriver, {
        http: repos.http,
        operation: "repositories.read",
        slots: { token: "ghp_token" },
        args: { perPage: 5 },
      }),
    );
    assert.equal(
      repos.requests[0]!.url,
      "https://api.github.com/user/repos?sort=updated&per_page=5&page=1",
    );

    const search = makeHttp(() => jsonResponse(200, { items: [] }));
    yield* githubDriver.invoke(
      invokeContext(githubDriver, {
        http: search.http,
        operation: "search",
        slots: { token: "ghp_token" },
        args: { query: "is:open bug" },
        allowedDestinations: ["acme/app"],
      }),
    );
    assert.include(search.requests[0]!.url, "/search/issues?q=");
    assert.include(decodeURIComponent(search.requests[0]!.url), "repo:acme/app");

    const pull = makeHttp(() => jsonResponse(201, { number: 8 }));
    const pullResult = yield* githubDriver.invoke(
      invokeContext(githubDriver, {
        http: pull.http,
        operation: "pull-requests.write",
        config: { defaultRepository: "acme/app" },
        slots: { token: "ghp_token" },
        args: { title: "PR", head: "feature", base: "main" },
        allowedDestinations: ["acme/app"],
      }),
    );
    assert.equal(pullResult.ok, true);
    assert.equal(pullResult.externalResultId, "8");
    assert.equal(pull.requests[0]!.url, "https://api.github.com/repos/acme/app/pulls");

    const denied = yield* expectFailure(
      githubDriver.invoke(
        invokeContext(githubDriver, {
          http: makeHttp(() => jsonResponse(200, [])).http,
          operation: "github.list_issues",
          config: { defaultRepository: "evil/repo" },
          slots: { token: "ghp_token" },
          allowedDestinations: ["acme/*"],
        }),
      ),
    );
    assert.equal(denied.code, "destination_not_allowed");

    const deniedOwner = yield* expectFailure(
      githubDriver.invoke(
        invokeContext(githubDriver, {
          http: makeHttp(() => jsonResponse(200, [])).http,
          operation: "github.list_issues",
          config: { owner: "acme", defaultRepository: "other/repo" },
          slots: { token: "ghp_token" },
        }),
      ),
    );
    assert.equal(deniedOwner.code, "destination_not_allowed");
  }),
);

it.effect("github verifyInbound checks the HMAC-SHA256 signature", () =>
  Effect.gen(function* () {
    const secret = "gh-webhook-secret";
    const body = JSON.stringify({ action: "opened", issue: { number: 3, title: "Bug" } });
    const signature = `sha256=${NodeCrypto.createHmac("sha256", secret).update(body).digest("hex")}`;

    const verified = yield* githubDriver.verifyInbound!({
      config: {},
      credentials: makeCredentials({ "webhook-secret": secret }),
      request: inboundRequest(body, { "X-Hub-Signature-256": signature }),
    });
    assert.equal(verified.verified, true);

    const invalid = yield* githubDriver.verifyInbound!({
      config: {},
      credentials: makeCredentials({ "webhook-secret": secret }),
      request: inboundRequest(`${body} `, { "X-Hub-Signature-256": signature }),
    });
    assert.equal(invalid.verified, false);
    assert.equal(invalid.errorCode, "invalid_signature");

    const malformed = yield* githubDriver.verifyInbound!({
      config: {},
      credentials: makeCredentials({ "webhook-secret": secret }),
      request: inboundRequest(body, { "X-Hub-Signature-256": "md5=abc" }),
    });
    assert.equal(malformed.verified, false);
    assert.equal(malformed.errorCode, "invalid_signature");

    const missingHeader = yield* githubDriver.verifyInbound!({
      config: {},
      credentials: makeCredentials({ "webhook-secret": secret }),
      request: inboundRequest(body, {}),
    });
    assert.equal(missingHeader.verified, false);
    assert.equal(missingHeader.errorCode, "missing_signature");

    const unconfigured = yield* githubDriver.verifyInbound!({
      config: {},
      credentials: makeCredentials({}),
      request: inboundRequest(body, { "X-Hub-Signature-256": signature }),
    });
    assert.equal(unconfigured.verified, false);
    assert.equal(unconfigured.errorCode, "webhook_secret_not_configured");
  }),
);

it.effect("github normalizeInbound extracts issue events and bot self-events", () =>
  Effect.gen(function* () {
    const payload = {
      action: "opened",
      issue: {
        number: 14,
        title: "Broken build",
        body: "Steps to reproduce",
        updated_at: "2024-01-02T03:04:05Z",
      },
      repository: { full_name: "acme/app" },
      sender: { id: 55, login: "puku-bot", type: "Bot" },
    };
    const normalized = yield* githubDriver.normalizeInbound!({
      config: {},
      request: inboundRequest(payload, {
        "X-GitHub-Event": "issues",
        "X-GitHub-Delivery": "delivery-1",
      }),
    });
    assert.isNotNull(normalized);
    assert.equal(normalized!.externalEventId, "delivery-1");
    assert.equal(normalized!.externalAccountId, "acme/app");
    assert.equal(normalized!.externalChannelId, "acme/app");
    assert.equal(normalized!.externalThreadId, "14");
    assert.equal(normalized!.senderId, "55");
    assert.equal(normalized!.senderName, "puku-bot");
    assert.equal(normalized!.isSelfEvent, true);
    assert.equal(normalized!.eventType, "issues");
    assert.equal(normalized!.text, "Broken build\n\nSteps to reproduce");
    assert.equal(normalized!.timestamp, "2024-01-02T03:04:05.000Z");
    assert.equal(normalized!.metadata.action, "opened");
    assert.equal(normalized!.metadata.issueNumber, 14);

    const human = yield* githubDriver.normalizeInbound!({
      config: { botLogin: "puku-bot" },
      request: inboundRequest(
        {
          action: "created",
          comment: { id: 90, body: "Thanks", created_at: "2024-02-01T00:00:00Z" },
          issue: { number: 14 },
          repository: { full_name: "acme/app" },
          sender: { id: 12, login: "Alice", type: "User" },
        },
        { "X-GitHub-Event": "issue_comment", "X-GitHub-Delivery": "delivery-2" },
      ),
    });
    assert.equal(human!.isSelfEvent, false);
    assert.equal(human!.text, "Thanks");
    assert.equal(human!.eventType, "issue_comment");

    const ownLogin = yield* githubDriver.normalizeInbound!({
      config: { botLogin: "puku-bot" },
      request: inboundRequest(
        {
          action: "created",
          comment: { id: 91, body: "Done" },
          issue: { number: 14 },
          repository: { full_name: "acme/app" },
          sender: { id: 12, login: "puku-bot", type: "User" },
        },
        { "X-GitHub-Event": "issue_comment", "X-GitHub-Delivery": "delivery-3" },
      ),
    });
    assert.equal(ownLogin!.isSelfEvent, true);
  }),
);

const linearIssue = {
  id: "issue-1",
  identifier: "ENG-1",
  title: "Fix login",
  description: "Details",
  url: "https://linear.app/acme/issue/ENG-1",
  state: { id: "state-1", name: "Todo" },
  team: { id: "team-1", key: "ENG", name: "Engineering" },
};

it.effect("linear test() queries the viewer with the API key", () =>
  Effect.gen(function* () {
    const { http, requests } = makeHttp(() =>
      jsonResponse(200, {
        data: { viewer: { id: "user-1", name: "Puku", email: "bot@acme.com" } },
      }),
    );
    const result = yield* linearDriver.test({
      connectionId: "conn-1",
      config: {},
      credentials: makeCredentials({ "api-key": "lin_api_key" }),
      http,
    });
    assert.equal(result.ok, true);
    assert.equal(result.accountLabel, "Puku");
    assert.equal(result.externalAccountId, "user-1");
    assert.equal(requests[0]!.url, "https://api.linear.app/graphql");
    assert.equal(headerLookup(requests[0]!.headers, "authorization"), "lin_api_key");
    assert.include(JSON.parse(requests[0]!.body ?? "{}").query, "viewer");
  }),
);

it.effect("linear test() uses Bearer for OAuth tokens and maps auth and GraphQL errors", () =>
  Effect.gen(function* () {
    const oauthHttp = makeHttp(() =>
      jsonResponse(200, { data: { viewer: { id: "user-2", name: "OAuth Bot" } } }),
    );
    const oauthResult = yield* linearDriver.test({
      connectionId: "conn-1",
      config: {},
      credentials: makeCredentials({ "api-key": "lin_oauth_abc" }),
      http: oauthHttp.http,
    });
    assert.equal(oauthResult.ok, true);
    assert.equal(
      headerLookup(oauthHttp.requests[0]!.headers, "authorization"),
      "Bearer lin_oauth_abc",
    );

    const unauthorized = yield* linearDriver.test({
      connectionId: "conn-1",
      config: {},
      credentials: makeCredentials({ "api-key": "bad" }),
      http: makeHttp(() => jsonResponse(401, { errors: [{ message: "Authentication required" }] }))
        .http,
    });
    assert.equal(unauthorized.ok, false);
    assert.equal(unauthorized.errorCode, "unauthorized");

    const graphqlError = yield* linearDriver.test({
      connectionId: "conn-1",
      config: {},
      credentials: makeCredentials({ "api-key": "lin_api_key" }),
      http: makeHttp(() => jsonResponse(200, { errors: [{ message: "Something broke" }] })).http,
    });
    assert.equal(graphqlError.ok, false);
    assert.equal(graphqlError.errorCode, "linear_graphql_error");
    assert.equal(graphqlError.message, "Something broke");
  }),
);

it.effect("linear operations enforce team destinations and resolve aliases", () =>
  Effect.gen(function* () {
    const create = makeHttp(() =>
      jsonResponse(200, {
        data: { issueCreate: { success: true, issue: linearIssue } },
      }),
    );
    const createResult = yield* linearDriver.invoke(
      invokeContext(linearDriver, {
        http: create.http,
        operation: "issues.create",
        config: { defaultTeamId: "team-1" },
        slots: { "api-key": "lin_api_key" },
        args: { title: "Fix login", description: "Details", priority: 2 },
        allowedDestinations: ["team-1"],
      }),
    );
    assert.equal(createResult.ok, true);
    assert.equal(createResult.externalResultId, "issue-1");
    assert.include(createResult.summary ?? "", "ENG-1");
    const createBody = JSON.parse(create.requests[0]!.body ?? "{}");
    assert.include(createBody.query, "issueCreate");
    assert.deepEqual(createBody.variables.input, {
      teamId: "team-1",
      title: "Fix login",
      description: "Details",
      priority: 2,
    });

    const denied = yield* expectFailure(
      linearDriver.invoke(
        invokeContext(linearDriver, {
          http: makeHttp(() => jsonResponse(200, {})).http,
          operation: "linear.create_issue",
          config: { defaultTeamId: "team-2" },
          slots: { "api-key": "lin_api_key" },
          args: { title: "Nope" },
          allowedDestinations: ["team-1"],
        }),
      ),
    );
    assert.equal(denied.code, "destination_not_allowed");

    const search = makeHttp(() =>
      jsonResponse(200, {
        data: {
          issues: {
            nodes: [
              linearIssue,
              {
                ...linearIssue,
                id: "issue-2",
                identifier: "OPS-2",
                team: { id: "team-2", key: "OPS", name: "Ops" },
              },
            ],
          },
        },
      }),
    );
    const searchResult = yield* linearDriver.invoke(
      invokeContext(linearDriver, {
        http: search.http,
        operation: "issues.read",
        slots: { "api-key": "lin_api_key" },
        args: { query: "login" },
        allowedDestinations: ["team-1"],
      }),
    );
    assert.equal(searchResult.ok, true);
    const searchData = searchResult.data as { issues: { nodes: ReadonlyArray<{ id: string }> } };
    assert.deepEqual(
      searchData.issues.nodes.map((node) => node.id),
      ["issue-1"],
    );

    const get = makeHttp(() => jsonResponse(200, { data: { issue: linearIssue } }));
    const getResult = yield* linearDriver.invoke(
      invokeContext(linearDriver, {
        http: get.http,
        operation: "issues.read",
        slots: { "api-key": "lin_api_key" },
        args: { issueId: "ENG-1" },
        allowedDestinations: ["team-1"],
      }),
    );
    assert.equal(getResult.ok, true);
    assert.include(JSON.parse(get.requests[0]!.body ?? "{}").query, "issue(id: $id)");

    const update = makeHttp((request) => {
      const query = String(JSON.parse(request.body ?? "{}").query ?? "");
      return query.includes("issueUpdate")
        ? jsonResponse(200, { data: { issueUpdate: { success: true, issue: linearIssue } } })
        : jsonResponse(200, { data: { issue: linearIssue } });
    });
    const updateResult = yield* linearDriver.invoke(
      invokeContext(linearDriver, {
        http: update.http,
        operation: "issues.update",
        config: { teamIds: ["team-1"] },
        slots: { "api-key": "lin_api_key" },
        args: { issueId: "issue-1", title: "Updated" },
      }),
    );
    assert.equal(updateResult.ok, true);
    assert.equal(update.requests.length, 2);
    assert.include(JSON.parse(update.requests[0]!.body ?? "{}").query, "issue(id: $id)");
    assert.include(JSON.parse(update.requests[1]!.body ?? "{}").query, "issueUpdate");
    assert.deepEqual(JSON.parse(update.requests[1]!.body ?? "{}").variables, {
      id: "issue-1",
      input: { title: "Updated" },
    });

    const deniedUpdate = yield* expectFailure(
      linearDriver.invoke(
        invokeContext(linearDriver, {
          http: makeHttp(() =>
            jsonResponse(200, {
              data: { issue: { ...linearIssue, team: { id: "team-2", key: "OPS", name: "Ops" } } },
            }),
          ).http,
          operation: "linear.update_issue",
          config: { teamIds: ["team-1"] },
          slots: { "api-key": "lin_api_key" },
          args: { issueId: "issue-1", title: "Updated" },
        }),
      ),
    );
    assert.equal(deniedUpdate.code, "destination_not_allowed");

    const comment = makeHttp(() =>
      jsonResponse(200, {
        data: { commentCreate: { success: true, comment: { id: "comment-1", body: "Done" } } },
      }),
    );
    const commentResult = yield* linearDriver.invoke(
      invokeContext(linearDriver, {
        http: comment.http,
        operation: "comments.create",
        slots: { "api-key": "lin_api_key" },
        args: { issueId: "issue-1", body: "Done" },
      }),
    );
    assert.equal(commentResult.ok, true);
    assert.equal(commentResult.externalResultId, "comment-1");
    assert.include(JSON.parse(comment.requests[0]!.body ?? "{}").query, "commentCreate");

    const projects = makeHttp(() =>
      jsonResponse(200, { data: { projects: { nodes: [{ id: "p1", name: "Roadmap" }] } } }),
    );
    const projectsResult = yield* linearDriver.invoke(
      invokeContext(linearDriver, {
        http: projects.http,
        operation: "projects.read",
        slots: { "api-key": "lin_api_key" },
      }),
    );
    assert.equal(projectsResult.ok, true);
    assert.include(JSON.parse(projects.requests[0]!.body ?? "{}").query, "projects");
  }),
);

it.effect("linear verifyInbound validates the linear-signature HMAC", () =>
  Effect.gen(function* () {
    const secret = "linear-webhook-secret";
    const body = JSON.stringify({ action: "create", type: "Issue", data: { id: "issue-1" } });
    const signature = NodeCrypto.createHmac("sha256", secret).update(body).digest("hex");

    const verified = yield* linearDriver.verifyInbound!({
      config: {},
      credentials: makeCredentials({ "webhook-secret": secret }),
      request: inboundRequest(body, { "Linear-Signature": signature }),
    });
    assert.equal(verified.verified, true);

    const invalid = yield* linearDriver.verifyInbound!({
      config: {},
      credentials: makeCredentials({ "webhook-secret": secret }),
      request: inboundRequest(body, { "Linear-Signature": "0".repeat(64) }),
    });
    assert.equal(invalid.verified, false);
    assert.equal(invalid.errorCode, "invalid_signature");

    const missing = yield* linearDriver.verifyInbound!({
      config: {},
      credentials: makeCredentials({ "webhook-secret": secret }),
      request: inboundRequest(body, {}),
    });
    assert.equal(missing.verified, false);
    assert.equal(missing.errorCode, "missing_signature");

    const unconfigured = yield* linearDriver.verifyInbound!({
      config: {},
      credentials: makeCredentials({}),
      request: inboundRequest(body, { "Linear-Signature": signature }),
    });
    assert.equal(unconfigured.verified, false);
    assert.equal(unconfigured.errorCode, "webhook_secret_not_configured");
  }),
);

it.effect("linear normalizeInbound normalizes issue and comment payloads", () =>
  Effect.gen(function* () {
    const normalized = yield* linearDriver.normalizeInbound!({
      config: {},
      request: inboundRequest({
        action: "create",
        type: "Issue",
        organizationId: "org-1",
        webhookTimestamp: 1700000000000,
        actor: { id: "user-1", name: "Alice", type: "user" },
        data: {
          id: "issue-1",
          identifier: "ENG-1",
          title: "Fix login",
          description: "Details",
          team: { id: "team-1", key: "ENG" },
          updatedAt: "2024-01-01T00:00:00Z",
        },
      }),
    });
    assert.isNotNull(normalized);
    assert.equal(normalized!.externalEventId, "Issue:create:issue-1:2024-01-01T00:00:00Z");
    assert.equal(normalized!.externalAccountId, "org-1");
    assert.equal(normalized!.externalChannelId, "team-1");
    assert.equal(normalized!.externalThreadId, "ENG-1");
    assert.equal(normalized!.senderId, "user-1");
    assert.equal(normalized!.senderName, "Alice");
    assert.equal(normalized!.isSelfEvent, false);
    assert.equal(normalized!.eventType, "Issue.create");
    assert.equal(normalized!.text, "Fix login\n\nDetails");
    assert.equal(normalized!.timestamp, "2023-11-14T22:13:20.000Z");

    const comment = yield* linearDriver.normalizeInbound!({
      config: {},
      request: inboundRequest({
        action: "create",
        type: "Comment",
        actor: { id: "app-1", type: "application" },
        data: {
          id: "comment-1",
          body: "Done",
          issue: { id: "issue-1", identifier: "ENG-1" },
          issueId: "issue-1",
          teamId: "team-1",
        },
      }),
    });
    assert.equal(comment!.isSelfEvent, true);
    assert.equal(comment!.externalThreadId, "ENG-1");
    assert.equal(comment!.text, "Done");
    assert.equal(comment!.externalChannelId, "team-1");
  }),
);

const JIRA_SITE = "https://acme.atlassian.net";

it.effect("jira validateConfig validates the site URL and applies defaults", () =>
  Effect.gen(function* () {
    const normalized = yield* jiraDriver.validateConfig({
      siteUrl: `${JIRA_SITE}/`,
      email: " bot@acme.com ",
    });
    assert.deepEqual(normalized, {
      siteUrl: JIRA_SITE,
      email: "bot@acme.com",
      projectKeys: [],
      apiVersion: "3",
    });

    for (const badUrl of [
      "http://acme.atlassian.net",
      "https://acme.atlassian.net/path",
      "https://user:pass@acme.atlassian.net",
      "https://evil.example.com",
      "not a url",
    ]) {
      const error = yield* expectFailure(jiraDriver.validateConfig({ siteUrl: badUrl }));
      assert.equal(error.code, "invalid_config", badUrl);
    }

    const badVersion = yield* expectFailure(
      jiraDriver.validateConfig({ siteUrl: JIRA_SITE, apiVersion: "4" }),
    );
    assert.equal(badVersion.code, "invalid_config");
  }),
);

it.effect(
  "jira test() authenticates with basic email/token credentials and reports the account",
  () =>
    Effect.gen(function* () {
      const { http, requests } = makeHttp(() =>
        jsonResponse(200, {
          accountId: "acc-1",
          displayName: "Puku Bot",
          emailAddress: "bot@acme.com",
        }),
      );
      const result = yield* jiraDriver.test({
        connectionId: "conn-1",
        config: { siteUrl: JIRA_SITE },
        credentials: makeCredentials({ email: "bot@acme.com", "api-token": "jira-token" }),
        http,
      });
      assert.equal(result.ok, true);
      assert.equal(result.accountLabel, "Puku Bot");
      assert.equal(result.externalAccountId, "acc-1");
      assert.equal(requests[0]!.url, `${JIRA_SITE}/rest/api/3/myself`);
      const expected = `Basic ${Buffer.from("bot@acme.com:jira-token", "utf8").toString("base64")}`;
      assert.equal(headerLookup(requests[0]!.headers, "authorization"), expected);

      const unauthorized = yield* jiraDriver.test({
        connectionId: "conn-1",
        config: { siteUrl: JIRA_SITE },
        credentials: makeCredentials({ email: "bot@acme.com", "api-token": "bad" }),
        http: makeHttp(() => jsonResponse(401, { message: "Unauthorized" })).http,
      });
      assert.equal(unauthorized.ok, false);
      assert.equal(unauthorized.errorCode, "unauthorized");
    }),
);

it.effect("jira operations scope JQL to allowed projects and enforce destinations", () =>
  Effect.gen(function* () {
    const search = makeHttp(() => jsonResponse(200, { issues: [] }));
    const searchResult = yield* jiraDriver.invoke(
      invokeContext(jiraDriver, {
        http: search.http,
        operation: "issues.read",
        config: { siteUrl: JIRA_SITE, projectKeys: ["ENG", "OPS"] },
        slots: { email: "bot@acme.com", "api-token": "jira-token" },
        args: { jql: "status = 'Open' ORDER BY created DESC", maxResults: 10 },
        allowedDestinations: ["ENG"],
      }),
    );
    assert.equal(searchResult.ok, true);
    const url = new URL(search.requests[0]!.url);
    assert.equal(url.pathname, "/rest/api/3/search");
    assert.equal(
      url.searchParams.get("jql"),
      "(status = 'Open') AND project = \"ENG\" ORDER BY created DESC",
    );
    assert.equal(url.searchParams.get("maxResults"), "10");

    const deniedSearch = yield* expectFailure(
      jiraDriver.invoke(
        invokeContext(jiraDriver, {
          http: makeHttp(() => jsonResponse(200, { issues: [] })).http,
          operation: "jira.search_issues",
          config: { siteUrl: JIRA_SITE, projectKeys: ["ENG"] },
          slots: { email: "bot@acme.com", "api-token": "jira-token" },
          args: { projectKey: "OPS" },
        }),
      ),
    );
    assert.equal(deniedSearch.code, "destination_not_allowed");

    const get = makeHttp(() => jsonResponse(200, { key: "ENG-1", fields: { summary: "Bug" } }));
    const getResult = yield* jiraDriver.invoke(
      invokeContext(jiraDriver, {
        http: get.http,
        operation: "issues.read",
        config: { siteUrl: JIRA_SITE, projectKeys: ["ENG"] },
        slots: { email: "bot@acme.com", "api-token": "jira-token" },
        args: { issueKey: "ENG-1" },
      }),
    );
    assert.equal(getResult.ok, true);
    assert.equal(get.requests[0]!.url, `${JIRA_SITE}/rest/api/3/issue/ENG-1`);

    const deniedGet = yield* expectFailure(
      jiraDriver.invoke(
        invokeContext(jiraDriver, {
          http: makeHttp(() => jsonResponse(200, {})).http,
          operation: "jira.get_issue",
          config: { siteUrl: JIRA_SITE, projectKeys: ["ENG"] },
          slots: { email: "bot@acme.com", "api-token": "jira-token" },
          args: { issueKey: "OPS-9" },
        }),
      ),
    );
    assert.equal(deniedGet.code, "destination_not_allowed");

    const create = makeHttp(() => jsonResponse(201, { id: "10001", key: "ENG-42" }));
    const createResult = yield* jiraDriver.invoke(
      invokeContext(jiraDriver, {
        http: create.http,
        operation: "issues.create",
        config: { siteUrl: JIRA_SITE, defaultProjectKey: "ENG", apiVersion: "3" },
        slots: { email: "bot@acme.com", "api-token": "jira-token" },
        args: { summary: "New issue", description: "Body text", labels: ["bug"] },
        allowedDestinations: ["ENG"],
      }),
    );
    assert.equal(createResult.ok, true);
    assert.equal(createResult.externalResultId, "ENG-42");
    assert.equal(create.requests[0]!.method, "POST");
    const createBody = JSON.parse(create.requests[0]!.body ?? "{}");
    assert.equal(createBody.fields.project.key, "ENG");
    assert.equal(createBody.fields.summary, "New issue");
    assert.equal(createBody.fields.issuetype.name, "Task");
    assert.equal(createBody.fields.description.type, "doc");
    assert.equal(createBody.fields.description.content[0].content[0].text, "Body text");
    assert.deepEqual(createBody.fields.labels, ["bug"]);

    const createV2 = makeHttp(() => jsonResponse(201, { id: "10002", key: "ENG-43" }));
    yield* jiraDriver.invoke(
      invokeContext(jiraDriver, {
        http: createV2.http,
        operation: "jira.create_issue",
        config: { siteUrl: JIRA_SITE, defaultProjectKey: "ENG", apiVersion: "2" },
        slots: { email: "bot@acme.com", "api-token": "jira-token" },
        args: { summary: "V2 issue", description: "Plain text" },
      }),
    );
    const v2Body = JSON.parse(createV2.requests[0]!.body ?? "{}");
    assert.equal(v2Body.fields.description, "Plain text");
    assert.equal(createV2.requests[0]!.url, `${JIRA_SITE}/rest/api/2/issue`);

    const comment = makeHttp(() => jsonResponse(201, { id: "20001" }));
    const commentResult = yield* jiraDriver.invoke(
      invokeContext(jiraDriver, {
        http: comment.http,
        operation: "comments.create",
        config: { siteUrl: JIRA_SITE, projectKeys: ["ENG"] },
        slots: { email: "bot@acme.com", "api-token": "jira-token" },
        args: { issueKey: "ENG-1", body: "Looks good" },
      }),
    );
    assert.equal(commentResult.ok, true);
    assert.equal(commentResult.externalResultId, "20001");
    assert.equal(comment.requests[0]!.url, `${JIRA_SITE}/rest/api/3/issue/ENG-1/comment`);

    const update = makeHttp(() => jsonResponse(204, ""));
    const updateResult = yield* jiraDriver.invoke(
      invokeContext(jiraDriver, {
        http: update.http,
        operation: "issues.update",
        config: { siteUrl: JIRA_SITE, projectKeys: ["ENG"] },
        slots: { email: "bot@acme.com", "api-token": "jira-token" },
        args: { issueKey: "ENG-1", summary: "Renamed" },
      }),
    );
    assert.equal(updateResult.ok, true);
    assert.equal(update.requests[0]!.method, "PUT");
    assert.equal(update.requests[0]!.url, `${JIRA_SITE}/rest/api/3/issue/ENG-1`);
    assert.deepEqual(JSON.parse(update.requests[0]!.body ?? "{}"), {
      fields: { summary: "Renamed" },
    });

    const deniedCreate = yield* expectFailure(
      jiraDriver.invoke(
        invokeContext(jiraDriver, {
          http: makeHttp(() => jsonResponse(201, {})).http,
          operation: "jira.create_issue",
          config: { siteUrl: JIRA_SITE, defaultProjectKey: "OPS" },
          slots: { email: "bot@acme.com", "api-token": "jira-token" },
          args: { summary: "Nope" },
          allowedDestinations: ["ENG"],
        }),
      ),
    );
    assert.equal(deniedCreate.code, "destination_not_allowed");
  }),
);

it.effect("jira verifyInbound accepts the Jira secret header or a hub HMAC signature", () =>
  Effect.gen(function* () {
    const secret = "jira-webhook-secret";
    const body = JSON.stringify({ webhookEvent: "jira:issue_created" });

    const secretHeader = yield* jiraDriver.verifyInbound!({
      config: {},
      credentials: makeCredentials({ "webhook-secret": secret }),
      request: inboundRequest(body, { "X-Jira-Webhook-Secret": secret }),
    });
    assert.equal(secretHeader.verified, true);

    const wrongSecret = yield* jiraDriver.verifyInbound!({
      config: {},
      credentials: makeCredentials({ "webhook-secret": secret }),
      request: inboundRequest(body, { "X-Jira-Webhook-Secret": "nope" }),
    });
    assert.equal(wrongSecret.verified, false);
    assert.equal(wrongSecret.errorCode, "invalid_signature");

    const hmac = NodeCrypto.createHmac("sha256", secret).update(body).digest("hex");
    const hmacResult = yield* jiraDriver.verifyInbound!({
      config: {},
      credentials: makeCredentials({ "webhook-secret": secret }),
      request: inboundRequest(body, { "X-Hub-Signature": `sha256=${hmac}` }),
    });
    assert.equal(hmacResult.verified, true);

    const badHmac = yield* jiraDriver.verifyInbound!({
      config: {},
      credentials: makeCredentials({ "webhook-secret": secret }),
      request: inboundRequest(body, { "X-Hub-Signature": `sha256=${"0".repeat(64)}` }),
    });
    assert.equal(badHmac.verified, false);
    assert.equal(badHmac.errorCode, "invalid_signature");

    const missing = yield* jiraDriver.verifyInbound!({
      config: {},
      credentials: makeCredentials({ "webhook-secret": secret }),
      request: inboundRequest(body, {}),
    });
    assert.equal(missing.verified, false);
    assert.equal(missing.errorCode, "missing_signature");

    const unconfigured = yield* jiraDriver.verifyInbound!({
      config: {},
      credentials: makeCredentials({}),
      request: inboundRequest(body, { "X-Jira-Webhook-Secret": secret }),
    });
    assert.equal(unconfigured.verified, false);
    assert.equal(unconfigured.errorCode, "webhook_secret_not_configured");
  }),
);

it.effect("jira normalizeInbound extracts issue and comment events", () =>
  Effect.gen(function* () {
    const normalized = yield* jiraDriver.normalizeInbound!({
      config: {},
      request: inboundRequest(
        {
          webhookEvent: "jira:issue_updated",
          timestamp: 1700000000000,
          user: { accountId: "acc-1", displayName: "Alice", accountType: "atlassian" },
          issue: {
            id: "10001",
            key: "ENG-7",
            fields: {
              summary: "Fix bug",
              description: {
                type: "doc",
                content: [{ type: "paragraph", content: [{ type: "text", text: "More detail" }] }],
              },
              project: { key: "ENG" },
            },
          },
        },
        {
          "X-Atlassian-Webhook-Identifier": "wh-1",
          "X-Jira-Webhook-Secret": "ignored",
        },
      ),
    });
    assert.isNotNull(normalized);
    assert.equal(normalized!.externalEventId, "wh-1");
    assert.equal(normalized!.externalAccountId, "ENG");
    assert.equal(normalized!.externalChannelId, "ENG");
    assert.equal(normalized!.externalThreadId, "ENG-7");
    assert.equal(normalized!.senderId, "acc-1");
    assert.equal(normalized!.senderName, "Alice");
    assert.equal(normalized!.isSelfEvent, false);
    assert.equal(normalized!.eventType, "jira:issue_updated");
    assert.equal(normalized!.text, "Fix bug\n\nMore detail");
    assert.equal(normalized!.timestamp, "2023-11-14T22:13:20.000Z");
    assert.equal(normalized!.metadata.issueKey, "ENG-7");

    const comment = yield* jiraDriver.normalizeInbound!({
      config: { botAccountId: "acc-bot" },
      request: inboundRequest({
        webhookEvent: "comment_created",
        timestamp: 1700000001000,
        user: { accountId: "acc-bot", displayName: "Puku", accountType: "app" },
        issue: {
          id: "10001",
          key: "ENG-7",
          fields: { summary: "Fix bug", project: { key: "ENG" } },
        },
        comment: {
          id: "20002",
          author: { accountId: "acc-bot", displayName: "Puku" },
          body: {
            type: "doc",
            content: [{ type: "paragraph", content: [{ type: "text", text: "Done!" }] }],
          },
        },
      }),
    });
    assert.equal(comment!.isSelfEvent, true);
    assert.equal(comment!.text, "Done!");
    assert.equal(comment!.externalEventId, "comment_created:ENG-7:20002:1700000001000");

    assert.isNull(
      yield* jiraDriver.normalizeInbound!({ config: {}, request: inboundRequest("oops") }),
    );
  }),
);

it.effect("notion test() authenticates with the integration token and version header", () =>
  Effect.gen(function* () {
    const { http, requests } = makeHttp(() =>
      jsonResponse(200, {
        id: "bot-1",
        name: "Puku",
        bot: { owner: { type: "workspace", workspace: true, workspace_name: "Acme Workspace" } },
      }),
    );
    const result = yield* notionDriver.test({
      connectionId: "conn-1",
      config: {},
      credentials: makeCredentials({ "api-token": "secret_notion_token" }),
      http,
    });
    assert.equal(result.ok, true);
    assert.equal(result.accountLabel, "Acme Workspace");
    assert.equal(result.externalAccountId, "bot-1");
    assert.equal(requests[0]!.url, "https://api.notion.com/v1/users/me");
    assert.equal(headerLookup(requests[0]!.headers, "authorization"), "Bearer secret_notion_token");
    assert.equal(headerLookup(requests[0]!.headers, "notion-version"), "2022-06-28");

    const customVersion = makeHttp(() => jsonResponse(200, { id: "bot-1", name: "Puku" }));
    yield* notionDriver.test({
      connectionId: "conn-1",
      config: { apiVersion: "2025-09-03" },
      credentials: makeCredentials({ "api-token": "secret_notion_token" }),
      http: customVersion.http,
    });
    assert.equal(headerLookup(customVersion.requests[0]!.headers, "notion-version"), "2025-09-03");
  }),
);

it.effect("notion test() reports auth failures and validateConfig applies defaults", () =>
  Effect.gen(function* () {
    const unauthorized = yield* notionDriver.test({
      connectionId: "conn-1",
      config: {},
      credentials: makeCredentials({ "api-token": "bad" }),
      http: makeHttp(() => jsonResponse(401, { message: "API token is invalid." })).http,
    });
    assert.equal(unauthorized.ok, false);
    assert.equal(unauthorized.errorCode, "unauthorized");

    const normalized = yield* notionDriver.validateConfig({
      workspaceId: " ws-1 ",
      databaseIds: [" db-1 "],
    });
    assert.deepEqual(normalized, {
      workspaceId: "ws-1",
      databaseIds: ["db-1"],
      apiVersion: "2022-06-28",
    });

    const invalid = yield* expectFailure(notionDriver.validateConfig({ databaseIds: [""] }));
    assert.equal(invalid.code, "invalid_config");
  }),
);

it.effect("notion operations enforce database destinations and resolve aliases", () =>
  Effect.gen(function* () {
    const search = makeHttp(() => jsonResponse(200, { results: [] }));
    const searchResult = yield* notionDriver.invoke(
      invokeContext(notionDriver, {
        http: search.http,
        operation: "search",
        slots: { "api-token": "secret_notion_token" },
        args: { query: "roadmap", filter: { property: "object", value: "page" }, pageSize: 10 },
      }),
    );
    assert.equal(searchResult.ok, true);
    assert.equal(search.requests[0]!.url, "https://api.notion.com/v1/search");
    assert.deepEqual(JSON.parse(search.requests[0]!.body ?? "{}"), {
      query: "roadmap",
      filter: { property: "object", value: "page" },
      page_size: 10,
    });

    const page = { id: "page-1", parent: { type: "database_id", database_id: "db-1" } };
    const getPage = makeHttp(() => jsonResponse(200, page));
    const getResult = yield* notionDriver.invoke(
      invokeContext(notionDriver, {
        http: getPage.http,
        operation: "pages.read",
        slots: { "api-token": "secret_notion_token" },
        args: { pageId: "page-1" },
        allowedDestinations: ["db-1"],
      }),
    );
    assert.equal(getResult.ok, true);
    assert.equal(getPage.requests[0]!.url, "https://api.notion.com/v1/pages/page-1");

    const deniedPage = yield* expectFailure(
      notionDriver.invoke(
        invokeContext(notionDriver, {
          http: makeHttp(() => jsonResponse(200, page)).http,
          operation: "notion.get_page",
          slots: { "api-token": "secret_notion_token" },
          args: { pageId: "page-1" },
          allowedDestinations: ["db-2"],
        }),
      ),
    );
    assert.equal(deniedPage.code, "destination_not_allowed");

    const create = makeHttp(
      sequence(
        jsonResponse(200, {
          object: "database",
          id: "db-1",
          properties: {
            Name: { id: "title", type: "title", title: {} },
            Status: { id: "status", type: "select", select: {} },
          },
        }),
        jsonResponse(200, { id: "page-2", url: "https://notion.so/page-2" }),
      ),
    );
    const createResult = yield* notionDriver.invoke(
      invokeContext(notionDriver, {
        http: create.http,
        operation: "pages.create",
        config: { defaultDatabaseId: "db-1", databaseIds: ["db-1"] },
        slots: { "api-token": "secret_notion_token" },
        args: { title: "New page" },
        allowedDestinations: ["db-1"],
      }),
    );
    assert.equal(createResult.ok, true);
    assert.equal(createResult.externalResultId, "page-2");
    assert.equal(create.requests[0]!.url, "https://api.notion.com/v1/databases/db-1");
    assert.equal(create.requests[1]!.method, "POST");
    assert.equal(create.requests[1]!.url, "https://api.notion.com/v1/pages");
    assert.deepEqual(JSON.parse(create.requests[1]!.body ?? "{}"), {
      parent: { database_id: "db-1" },
      properties: {
        Name: { title: [{ type: "text", text: { content: "New page" } }] },
      },
    });

    const deniedCreate = yield* expectFailure(
      notionDriver.invoke(
        invokeContext(notionDriver, {
          http: makeHttp(() => jsonResponse(200, {})).http,
          operation: "notion.create_page",
          config: { defaultDatabaseId: "db-2", databaseIds: ["db-1"] },
          slots: { "api-token": "secret_notion_token" },
          args: { title: "Nope" },
        }),
      ),
    );
    assert.equal(deniedCreate.code, "destination_not_allowed");

    const update = makeHttp(() => jsonResponse(200, { id: "page-2", object: "page" }));
    const updateResult = yield* notionDriver.invoke(
      invokeContext(notionDriver, {
        http: update.http,
        operation: "pages.update",
        config: { databaseIds: ["db-1"] },
        slots: { "api-token": "secret_notion_token" },
        args: { pageId: "page-2", properties: { Status: { select: { name: "Done" } } } },
      }),
    );
    assert.equal(updateResult.ok, true);
    assert.equal(update.requests[0]!.method, "PATCH");
    assert.equal(update.requests[0]!.url, "https://api.notion.com/v1/pages/page-2");
    assert.deepEqual(JSON.parse(update.requests[0]!.body ?? "{}"), {
      properties: { Status: { select: { name: "Done" } } },
    });

    const append = makeHttp(() =>
      jsonResponse(200, { results: [{ id: "block-1" }, { id: "block-2" }] }),
    );
    const appendResult = yield* notionDriver.invoke(
      invokeContext(notionDriver, {
        http: append.http,
        operation: "notion.append_blocks",
        slots: { "api-token": "secret_notion_token" },
        args: { blockId: "page-2", text: "Hello world" },
      }),
    );
    assert.equal(appendResult.ok, true);
    assert.equal(appendResult.externalResultId, "block-1");
    assert.equal(append.requests[0]!.method, "PATCH");
    assert.equal(append.requests[0]!.url, "https://api.notion.com/v1/blocks/page-2/children");
    const appendBody = JSON.parse(append.requests[0]!.body ?? "{}");
    assert.equal(appendBody.children[0].type, "paragraph");
    assert.equal(appendBody.children[0].paragraph.rich_text[0].text.content, "Hello world");

    const query = makeHttp(() => jsonResponse(200, { results: [], has_more: false }));
    const queryResult = yield* notionDriver.invoke(
      invokeContext(notionDriver, {
        http: query.http,
        operation: "databases.query",
        config: { defaultDatabaseId: "db-1", databaseIds: ["db-1"] },
        slots: { "api-token": "secret_notion_token" },
        args: { filter: { property: "Status", select: { equals: "Done" } }, pageSize: 5 },
        allowedDestinations: ["db-1"],
      }),
    );
    assert.equal(queryResult.ok, true);
    assert.equal(query.requests[0]!.method, "POST");
    assert.equal(query.requests[0]!.url, "https://api.notion.com/v1/databases/db-1/query");
    assert.deepEqual(JSON.parse(query.requests[0]!.body ?? "{}"), {
      filter: { property: "Status", select: { equals: "Done" } },
      page_size: 5,
    });

    const deniedQuery = yield* expectFailure(
      notionDriver.invoke(
        invokeContext(notionDriver, {
          http: makeHttp(() => jsonResponse(200, {})).http,
          operation: "notion.query_database",
          config: { defaultDatabaseId: "db-2", databaseIds: ["db-1"] },
          slots: { "api-token": "secret_notion_token" },
        }),
      ),
    );
    assert.equal(deniedQuery.code, "destination_not_allowed");

    const unsupported = yield* expectFailure(
      notionDriver.invoke(
        invokeContext(notionDriver, {
          http: makeHttp(() => jsonResponse(200, {})).http,
          operation: "notion.nope",
          slots: { "api-token": "secret_notion_token" },
        }),
      ),
    );
    assert.equal(unsupported.code, "unsupported_operation");
  }),
);

it.effect("google test() reads userinfo and reports the account", () =>
  Effect.gen(function* () {
    const { http, requests } = makeHttp(() =>
      jsonResponse(200, { sub: "1234", email: "bot@acme.com", name: "Puku Bot" }),
    );
    const result = yield* googleDriver.test({
      connectionId: "conn-1",
      config: {},
      credentials: makeCredentials({ "oauth-token": "ya29.token" }),
      http,
    });
    assert.equal(result.ok, true);
    assert.equal(result.accountLabel, "bot@acme.com");
    assert.equal(result.externalAccountId, "1234");
    assert.equal(requests[0]!.url, "https://www.googleapis.com/oauth2/v3/userinfo");
    assert.equal(headerLookup(requests[0]!.headers, "authorization"), "Bearer ya29.token");

    const unauthorized = yield* googleDriver.test({
      connectionId: "conn-1",
      config: {},
      credentials: makeCredentials({ "oauth-token": "expired" }),
      http: makeHttp(() => jsonResponse(401, { error: { message: "Invalid Credentials" } })).http,
    });
    assert.equal(unauthorized.ok, false);
    assert.equal(unauthorized.errorCode, "unauthorized");
  }),
);

it.effect("google validateConfig applies defaults and rejects malformed scopes", () =>
  Effect.gen(function* () {
    const normalized = yield* googleDriver.validateConfig({
      accountEmail: " bot@acme.com ",
      scopes: ["gmail.readonly"],
    });
    assert.deepEqual(normalized, {
      accountEmail: "bot@acme.com",
      scopes: ["gmail.readonly"],
    });
    const invalid = yield* expectFailure(googleDriver.validateConfig({ scopes: [""] }));
    assert.equal(invalid.code, "invalid_config");
  }),
);

it.effect("google Gmail operations list, read and send with recipient destination checks", () =>
  Effect.gen(function* () {
    const list = makeHttp(() => jsonResponse(200, { messages: [{ id: "m1" }] }));
    const listResult = yield* googleDriver.invoke(
      invokeContext(googleDriver, {
        http: list.http,
        operation: "gmail.read",
        slots: { "oauth-token": "ya29.token" },
        args: { query: "from:alice", maxResults: 5, labelIds: ["INBOX"], includeSpamTrash: true },
      }),
    );
    assert.equal(listResult.ok, true);
    const listUrl = new URL(list.requests[0]!.url);
    assert.equal(
      listUrl.origin + listUrl.pathname,
      "https://gmail.googleapis.com/gmail/v1/users/me/messages",
    );
    assert.equal(listUrl.searchParams.get("q"), "from:alice");
    assert.equal(listUrl.searchParams.get("maxResults"), "5");
    assert.equal(listUrl.searchParams.get("includeSpamTrash"), "true");
    assert.deepEqual(listUrl.searchParams.getAll("labelIds"), ["INBOX"]);

    const get = makeHttp(() => jsonResponse(200, { id: "m1", snippet: "Hello" }));
    const getResult = yield* googleDriver.invoke(
      invokeContext(googleDriver, {
        http: get.http,
        operation: "gmail.read",
        slots: { "oauth-token": "ya29.token" },
        args: { messageId: "m1", format: "full" },
      }),
    );
    assert.equal(getResult.ok, true);
    assert.equal(
      get.requests[0]!.url,
      "https://gmail.googleapis.com/gmail/v1/users/me/messages/m1?format=full",
    );

    const send = makeHttp(() => jsonResponse(200, { id: "m2", threadId: "t1" }));
    const sendResult = yield* googleDriver.invoke(
      invokeContext(googleDriver, {
        http: send.http,
        operation: "gmail.send",
        config: { accountEmail: "bot@acme.com" },
        slots: { "oauth-token": "ya29.token" },
        args: { to: "alice@acme.com", subject: "Status", body: "All green" },
        allowedDestinations: ["*@acme.com"],
      }),
    );
    assert.equal(sendResult.ok, true);
    assert.equal(sendResult.externalResultId, "m2");
    assert.equal(send.requests[0]!.method, "POST");
    assert.equal(
      send.requests[0]!.url,
      "https://gmail.googleapis.com/gmail/v1/users/me/messages/send",
    );
    const sendBody = JSON.parse(send.requests[0]!.body ?? "{}");
    const raw = Buffer.from(sendBody.raw, "base64url").toString("utf8");
    assert.include(raw, "From: bot@acme.com");
    assert.include(raw, "To: alice@acme.com");
    assert.include(raw, "Subject: Status");
    assert.include(raw, "All green");
    assert.notInclude(raw, "Reply-To:");

    const denied = yield* expectFailure(
      googleDriver.invoke(
        invokeContext(googleDriver, {
          http: makeHttp(() => jsonResponse(200, {})).http,
          operation: "google.gmail_send_message",
          slots: { "oauth-token": "ya29.token" },
          args: { to: "alice@acme.com", bcc: "spy@evil.example", subject: "Hi", body: "x" },
          allowedDestinations: ["*@acme.com"],
        }),
      ),
    );
    assert.equal(denied.code, "destination_not_allowed");

    const star = yield* googleDriver.invoke(
      invokeContext(googleDriver, {
        http: makeHttp(() => jsonResponse(200, { id: "m3" })).http,
        operation: "google.gmail_send_message",
        slots: { "oauth-token": "ya29.token" },
        args: { to: "anyone@anywhere.test", subject: "Hi", body: "x" },
        allowedDestinations: ["*"],
      }),
    );
    assert.equal(star.ok, true);
  }),
);

it.effect("google Calendar operations enforce allowed calendars and attendees", () =>
  Effect.gen(function* () {
    const list = makeHttp(() => jsonResponse(200, { items: [] }));
    const listResult = yield* googleDriver.invoke(
      invokeContext(googleDriver, {
        http: list.http,
        operation: "calendar.read",
        slots: { "oauth-token": "ya29.token" },
        args: {
          timeMin: "2024-01-01T00:00:00Z",
          maxResults: 10,
          singleEvents: true,
          orderBy: "startTime",
        },
      }),
    );
    assert.equal(listResult.ok, true);
    const listUrl = new URL(list.requests[0]!.url);
    assert.equal(listUrl.pathname, "/calendar/v3/calendars/primary/events");
    assert.equal(listUrl.searchParams.get("timeMin"), "2024-01-01T00:00:00Z");
    assert.equal(listUrl.searchParams.get("maxResults"), "10");
    assert.equal(listUrl.searchParams.get("singleEvents"), "true");

    const create = makeHttp(() =>
      jsonResponse(200, { id: "evt-1", htmlLink: "https://calendar.example/evt-1" }),
    );
    const createResult = yield* googleDriver.invoke(
      invokeContext(googleDriver, {
        http: create.http,
        operation: "calendar.write",
        config: { defaultCalendarId: "team@group.calendar.google.com" },
        slots: { "oauth-token": "ya29.token" },
        args: {
          summary: "Standup",
          description: "Daily sync",
          start: "2024-01-01T09:00:00Z",
          end: "2024-01-01T09:15:00Z",
          attendees: ["alice@acme.com", { email: "bob@acme.com" }],
          sendUpdates: "all",
        },
        allowedDestinations: ["team@group.calendar.google.com", "*@acme.com"],
      }),
    );
    assert.equal(createResult.ok, true);
    assert.equal(createResult.externalResultId, "evt-1");
    const createUrl = new URL(create.requests[0]!.url);
    assert.equal(
      createUrl.pathname,
      "/calendar/v3/calendars/team%40group.calendar.google.com/events",
    );
    assert.equal(createUrl.searchParams.get("sendUpdates"), "all");
    assert.deepEqual(JSON.parse(create.requests[0]!.body ?? "{}"), {
      summary: "Standup",
      description: "Daily sync",
      start: { dateTime: "2024-01-01T09:00:00Z" },
      end: { dateTime: "2024-01-01T09:15:00Z" },
      attendees: [{ email: "alice@acme.com" }, { email: "bob@acme.com" }],
    });

    const deniedAttendee = yield* expectFailure(
      googleDriver.invoke(
        invokeContext(googleDriver, {
          http: makeHttp(() => jsonResponse(200, {})).http,
          operation: "google.calendar_create_event",
          slots: { "oauth-token": "ya29.token" },
          args: {
            summary: "Sync",
            start: "2024-01-01T09:00:00Z",
            end: "2024-01-01T09:15:00Z",
            attendees: ["outsider@evil.example"],
          },
          allowedDestinations: ["*@acme.com"],
        }),
      ),
    );
    assert.equal(deniedAttendee.code, "destination_not_allowed");

    const deniedCalendar = yield* expectFailure(
      googleDriver.invoke(
        invokeContext(googleDriver, {
          http: makeHttp(() => jsonResponse(200, {})).http,
          operation: "google.calendar_list_events",
          config: { defaultCalendarId: "other-calendar" },
          slots: { "oauth-token": "ya29.token" },
          allowedDestinations: ["team-calendar"],
        }),
      ),
    );
    assert.equal(deniedCalendar.code, "destination_not_allowed");
  }),
);

it.effect("google Drive operations scope searches and enforce folder destinations", () =>
  Effect.gen(function* () {
    const search = makeHttp(() => jsonResponse(200, { files: [] }));
    const searchResult = yield* googleDriver.invoke(
      invokeContext(googleDriver, {
        http: search.http,
        operation: "drive.read",
        config: { defaultDriveFolderId: "folder-1" },
        slots: { "oauth-token": "ya29.token" },
        args: { query: "name contains 'report'", pageSize: 20 },
      }),
    );
    assert.equal(searchResult.ok, true);
    const searchUrl = new URL(search.requests[0]!.url);
    assert.equal(
      searchUrl.origin + searchUrl.pathname,
      "https://www.googleapis.com/drive/v3/files",
    );
    assert.equal(
      searchUrl.searchParams.get("q"),
      "(name contains 'report') and 'folder-1' in parents",
    );
    assert.equal(searchUrl.searchParams.get("pageSize"), "20");
    assert.include(searchUrl.searchParams.get("fields") ?? "", "files(id,name");

    const create = makeHttp(() => jsonResponse(200, { id: "file-1" }));
    const createResult = yield* googleDriver.invoke(
      invokeContext(googleDriver, {
        http: create.http,
        operation: "drive.write",
        config: { defaultDriveFolderId: "folder-1" },
        slots: { "oauth-token": "ya29.token" },
        args: { name: "notes.txt", content: "hello" },
        allowedDestinations: ["folder-1"],
      }),
    );
    assert.equal(createResult.ok, true);
    assert.equal(createResult.externalResultId, "file-1");
    assert.equal(
      create.requests[0]!.url,
      "https://www.googleapis.com/drive/v3/files?uploadType=multipart",
    );
    assert.include(
      headerLookup(create.requests[0]!.headers, "content-type") ?? "",
      "multipart/related",
    );
    assert.include(create.requests[0]!.body ?? "", '"parents":["folder-1"]');
    assert.include(create.requests[0]!.body ?? "", "hello");

    const denied = yield* expectFailure(
      googleDriver.invoke(
        invokeContext(googleDriver, {
          http: makeHttp(() => jsonResponse(200, {})).http,
          operation: "google.drive_create_file",
          config: { defaultDriveFolderId: "folder-2" },
          slots: { "oauth-token": "ya29.token" },
          args: { name: "notes.txt" },
          allowedDestinations: ["folder-1"],
        }),
      ),
    );
    assert.equal(denied.code, "destination_not_allowed");
  }),
);

it.effect("google verifyInbound accepts the channel token or a bearer secret", () =>
  Effect.gen(function* () {
    const secret = "google-channel-secret";
    const body = new Uint8Array();
    const request = (headers: Readonly<Record<string, string>>): DriverInboundRequest => ({
      headers,
      rawBody: body,
      rawBodyText: "",
      query: {},
    });

    const channelToken = yield* googleDriver.verifyInbound!({
      config: {},
      credentials: makeCredentials({ "webhook-secret": secret }),
      request: request({ "X-Goog-Channel-Token": secret }),
    });
    assert.equal(channelToken.verified, true);

    const wrongChannelToken = yield* googleDriver.verifyInbound!({
      config: {},
      credentials: makeCredentials({ "webhook-secret": secret }),
      request: request({ "X-Goog-Channel-Token": "nope" }),
    });
    assert.equal(wrongChannelToken.verified, false);
    assert.equal(wrongChannelToken.errorCode, "invalid_signature");

    const bearer = yield* googleDriver.verifyInbound!({
      config: {},
      credentials: makeCredentials({ "webhook-secret": secret }),
      request: request({ Authorization: `Bearer ${secret}` }),
    });
    assert.equal(bearer.verified, true);

    const wrongBearer = yield* googleDriver.verifyInbound!({
      config: {},
      credentials: makeCredentials({ "webhook-secret": secret }),
      request: request({ Authorization: "Bearer wrong" }),
    });
    assert.equal(wrongBearer.verified, false);
    assert.equal(wrongBearer.errorCode, "invalid_signature");

    const missing = yield* googleDriver.verifyInbound!({
      config: {},
      credentials: makeCredentials({ "webhook-secret": secret }),
      request: request({}),
    });
    assert.equal(missing.verified, false);
    assert.equal(missing.errorCode, "missing_signature");

    const unconfigured = yield* googleDriver.verifyInbound!({
      config: {},
      credentials: makeCredentials({}),
      request: request({ "X-Goog-Channel-Token": secret }),
    });
    assert.equal(unconfigured.verified, false);
    assert.equal(unconfigured.errorCode, "webhook_secret_not_configured");
  }),
);

it.effect("google normalizeInbound decodes Gmail Pub/Sub pushes and Drive push headers", () =>
  Effect.gen(function* () {
    const data = Buffer.from(
      JSON.stringify({ emailAddress: "bot@acme.com", historyId: "98765" }),
      "utf8",
    ).toString("base64url");
    const gmailPayload = {
      message: {
        data,
        messageId: "pubsub-msg-1",
        publishTime: "2024-05-06T07:08:09.000Z",
      },
      subscription: "projects/acme/subscriptions/gmail-push",
    };
    const gmailEvent = yield* googleDriver.normalizeInbound!({
      config: {},
      request: inboundRequest(gmailPayload),
    });
    assert.isNotNull(gmailEvent);
    assert.equal(gmailEvent!.eventType, "gmail.push");
    assert.equal(gmailEvent!.externalEventId, "pubsub-msg-1");
    assert.equal(gmailEvent!.externalAccountId, "bot@acme.com");
    assert.equal(gmailEvent!.externalChannelId, "bot@acme.com");
    assert.equal(gmailEvent!.senderId, null);
    assert.equal(gmailEvent!.isSelfEvent, false);
    assert.equal(gmailEvent!.timestamp, "2024-05-06T07:08:09.000Z");
    assert.equal(gmailEvent!.metadata.historyId, "98765");
    assert.equal(gmailEvent!.metadata.emailAddress, "bot@acme.com");

    const driveEvent = yield* googleDriver.normalizeInbound!({
      config: {},
      request: inboundRequest("", {
        "X-Goog-Resource-State": "add",
        "X-Goog-Channel-Id": "channel-1",
        "X-Goog-Resource-Id": "resource-1",
        "X-Goog-Message-Number": "42",
        "X-Goog-Changed": "content",
        "X-Goog-Resource-Uri": "https://www.googleapis.com/drive/v3/files/file-1",
      }),
    });
    assert.isNotNull(driveEvent);
    assert.equal(driveEvent!.eventType, "drive.add");
    assert.equal(driveEvent!.externalEventId, "channel-1:42:resource-1");
    assert.equal(driveEvent!.externalAccountId, "resource-1");
    assert.equal(driveEvent!.externalChannelId, "channel-1");
    assert.equal(driveEvent!.externalThreadId, "resource-1");
    assert.equal(driveEvent!.metadata.state, "add");
    assert.equal(driveEvent!.metadata.changed, "content");
    assert.equal(driveEvent!.metadata.messageNumber, "42");

    assert.isNull(
      yield* googleDriver.normalizeInbound!({
        config: {},
        request: inboundRequest("", {}),
      }),
    );
  }),
);
