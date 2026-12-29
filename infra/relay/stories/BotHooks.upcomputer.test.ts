import { describe, expect, it } from "@effect/vitest";
import { RelayHookDeliveryProofPayload } from "@t3tools/contracts/relay";
import { RELAY_HOOK_DELIVERY_TYP, verifyRelayJwt } from "@t3tools/shared/relayJwt";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import * as RelayRuntime from "../src/runtime.ts";
import * as Crypto from "../testkit/story/Crypto.ts";
import * as Story from "../testkit/story/Story.ts";

const botPath = "/v1/hooks/:key/bot-hooks/private%2Dhook";
const owner = Story.User.ref("user_bot_hooks");
const host = Story.Host.ref("env-bot-hooks");

describe("Bot connection webhooks", () => {
  it.effect("routes signed bytes and returns the environment's challenge response verbatim", () => {
    const story = Story.make({ name: "bot-hook-challenge", recordSpans: true });
    const body = new TextEncoder().encode(
      '{\r\n  "type": "url_verification", "challenge": "abc\\u0031"\r\n}\n',
    );
    const query = "state=private-query%2B1&tag=a&tag=b";
    const vendorHeaders = {
      "content-type": "application/json; charset=utf-8",
      "x-slack-signature": "v0=private-slack",
      "x-slack-request-timestamp": "1790000001",
      "x-signature-ed25519": "private-ed25519",
      "x-signature-timestamp": "1790000002",
      "x-telegram-bot-api-secret-token": "private-telegram",
      "x-hub-signature": "sha256=private-jira",
      "x-hub-signature-256": "sha256=private-hub",
      "linear-signature": "private-linear",
      "x-webhook-signature-256": "sha256=private-webhook",
      "x-webhook-secret": "private-secret",
      "x-goog-channel-token": "private-google",
    };
    const challenge = '{ "challenge": "abc1" }\n';
    return story(
      Story.User.link(owner, host),
      Story.Hook.send(host, { hookId: "scheduled-task:1", token: "task-token", body: "{}" }),
      Story.ok(),
      Story.Host.respondWith(host, {
        onHook: () => new Response(challenge, { headers: { "content-type": "application/json" } }),
      }),
      Story.External.clearRecorded("spans"),
      Story.Hook.send(host, {
        pathOverride: `${botPath}?${query}`,
        body,
        headers: {
          ...vendorHeaders,
          cookie: "session=private-cookie",
          "x-t3-relay-delivery": "forged",
          "x-t3-relay-delivery-id": "forged",
          "x-t3-relay-received-at": "forged",
        },
      }),
      Story.ok({ challenge: "abc1" }),
      Story.header("content-type", "application/json"),
      Story.response("only the bot delivery reaches the extension", (response, state) =>
        Effect.gen(function* () {
          expect(response.text).toBe(challenge);
          const { hostname, endpointKey } = state.getLinkedHost(host);
          const received = state.ctx.http.hostHookRequests.get(hostname)!;
          expect(received.map((request) => request.url)).toEqual([
            `https://${hostname}/api/hooks/scheduled-task:1/task-token`,
            `https://${hostname}/api/extensions/upcomputer.tasks/bot-hooks/private%2Dhook?${query}`,
          ]);
          const sent = received[1]!;
          expect(sent.method).toBe("POST");
          expect(sent.bodyBytes).toEqual(body);
          expect(sent.headers).toMatchObject(vendorHeaders);
          expect(sent.headers.cookie).toBeUndefined();
          expect(sent.headers["x-t3-relay-delivery-id"]).not.toBe("forged");
          expect(sent.headers["x-t3-relay-received-at"]).not.toBe("forged");
          const claims = yield* verifyRelayJwt(RelayHookDeliveryProofPayload, {
            publicKey: state.ctx.config.cloudMintPublicKey,
            token: sent.headers["x-t3-relay-delivery"]!,
            typ: RELAY_HOOK_DELIVERY_TYP,
            issuer: Crypto.TEST_RELAY_ISSUER,
            audience: `t3-env:${host.id}`,
          }).pipe(Effect.provide(RelayRuntime.layerWebcrypto));
          expect(claims).toMatchObject({
            environmentId: host.id,
            hookId: "private-hook",
            deliveryId: sent.headers["x-t3-relay-delivery-id"],
            receivedAt: sent.headers["x-t3-relay-received-at"],
          });
          const serverSpan = state.ctx.spans.find((span) => span.kind === "server");
          expect(serverSpan?.attributes.get("url.path")).toBe(
            `/v1/hooks/${endpointKey}/bot-hooks/redacted`,
          );
          for (const span of state.ctx.spans) {
            expect(JSON.stringify([span.name, ...span.attributes])).not.toContain("private");
          }
        }),
      ),
    );
  });

  it.effect("never queues bot requests when the endpoint holds scheduled tasks offline", () => {
    const story = Story.make({ name: "bot-hook-offline" });
    return story(
      Story.User.link(owner, host),
      Story.Host.setPreferences(host, { holdWebhooksWhileOffline: true }),
      Story.ok({ holdWebhooksWhileOffline: true }),
      Story.do("hold the tunnel response until the vendor's deadline", (state) =>
        Effect.gen(function* () {
          const started = yield* Deferred.make<void>();
          const reply = yield* Deferred.make<Response>();
          yield* Story.Host.respondWith(host, {
            onHook: () =>
              Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(reply))),
          }).run(state);
          const pending = yield* Effect.forkChild(
            Story.Hook.send(host, { pathOverride: botPath, body: '{"type":1}' }).run(state),
          );
          yield* Deferred.await(started);
          yield* TestClock.adjust("3 seconds");
          yield* Deferred.succeed(reply, Response.json({ type: 1 }));
          yield* Fiber.join(pending);
        }),
      ),
      Story.status(503, { error: "environment_timeout" }),
      Story.Host.respondWith(host, { onHook: () => new Response(null, { status: 530 }) }),
      Story.Hook.send(host, { pathOverride: botPath, body: '{"type":1}' }),
      Story.status(503, { error: "environment_unavailable" }),
      Story.expect("the bot delivery never entered the inbox", (state) => {
        expect(state.ctx.hookInbox.stores.has(state.getLinkedHost(host).endpointKey!)).toBe(false);
      }),
      Story.Hook.send(host, { body: "{}" }),
      Story.status(202, { queued: true }),
      Story.Host.respondWith(host, { onHook: () => Response.json({ type: 1 }) }),
      Story.Hook.send(host, { pathOverride: botPath, body: '{"type":1}' }),
      Story.ok({ type: 1 }),
    );
  });

  it.effect(
    "bounds declared and streamed payloads, and shares endpoint and per-hook limits",
    () => {
      const story = Story.make({ name: "bot-hook-limits" });
      const max = 256 * 1024;
      const binary = new Uint8Array(max);
      binary.set([0xff, 0x00, 0xc3, 0x28]);
      const keys: Array<string> = [];
      return story(
        Story.User.link(owner, host),
        Story.Hook.send(host, { pathOverride: botPath, method: "GET" }),
        Story.status(405),
        Story.header("allow", "POST"),
        Story.Hook.send(host, {
          pathOverride: botPath,
          headers: { "content-length": String(max + 1) },
          body: "x",
        }),
        Story.status(413, { error: "payload_too_large" }),
        Story.Hook.send(host, { pathOverride: botPath, body: new Uint8Array(max + 1) }),
        Story.status(413, { error: "payload_too_large" }),
        Story.External.setRateLimit("allowHook", (key) => {
          keys.push(key);
          return keys.length === 1;
        }),
        Story.Hook.send(host, { pathOverride: botPath, body: binary }),
        Story.ok(),
        Story.Hook.send(host, { pathOverride: "/v1/hooks/:key/%62OT-hooks/private-hook?q=1" }),
        Story.status(429),
        Story.header("retry-after", "60"),
        Story.External.setRateLimit("allowEndpoint", () => false),
        Story.Hook.send(host, { pathOverride: botPath }),
        Story.status(429),
        Story.expect(
          "only the allowed body passed, and alternate spellings share one hash",
          (state) => {
            const received = state.ctx.http.hostHookRequests.get(
              state.getLinkedHost(host).hostname,
            )!;
            expect(received).toHaveLength(1);
            expect(received[0]!.bodyBytes.byteLength).toBe(max);
            expect(received[0]!.bodyBytes.slice(0, 4)).toEqual(binary.slice(0, 4));
            expect(keys).toEqual([expect.stringMatching(/^[0-9a-f]{64}$/), keys[0]]);
          },
        ),
      );
    },
  );
});
