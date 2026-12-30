import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { describe, expect, it } from "@effect/vitest";
import { MessageId, RunId, ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Mac from "effect/crypto/Mac";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import { HttpClient, HttpRouter, HttpServerResponse } from "effect/http";
import * as Inspectable from "effect/Inspectable";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as References from "effect/References";
import * as Tracer from "effect/Tracer";

import * as ServerHttp from "../../../../apps/server/src/http.ts";
import {
  ensureNotBotTurn,
  isBotOwnTurn,
} from "../../../../apps/server/src/orchestration-v2/BotOwnTurn.ts";
import { resolveMessageDispatchIntent } from "../../../../apps/server/src/orchestration-v2/CommandPolicy.ts";
import { emptyProjection } from "../../../../apps/server/src/orchestration-v2/ProjectionStore.ts";
import { composeExperimentalServerFeatures } from "../../../../apps/server/src/product/ServerProduct.ts";
import { makeRun, makeThread } from "../../../../apps/server/testkit/PersistenceFixtures.ts";
import * as BotConnectionIngress from "./BotConnectionIngress.ts";
import {
  BOT_CONNECTIONS_HTTP_ROUTES,
  type BotHookHttpHandler,
  BotOAuthCallbackHttpHandler,
  createBotConnectionsHttpRouteContribution,
} from "./httpRoutes.ts";

const hook = "/api/extensions/upcomputer.tasks/bot-hooks/SYNTHETIC_HOOK";
const callback = "/api/extensions/upcomputer.tasks/bot-oauth/slack/callback";
const accepted = { status: 202, contentType: "application/json", body: '{"status":"queued"}' };

const routeLayer = (httpRoutes: typeof BOT_CONNECTIONS_HTTP_ROUTES) =>
  composeExperimentalServerFeatures([{ id: "upcomputer.tasks", version: 1, httpRoutes }])
    .httpRoutesLayer;

const makeRequest = Effect.fnUntraced(function* (
  handlers: Partial<BotHookHttpHandler & BotOAuthCallbackHttpHandler>,
) {
  const routes = createBotConnectionsHttpRouteContribution({
    handleInboundWebhook: () => Effect.die("Unexpected hook"),
    handleCallback: () => Effect.die("Unexpected callback"),
    ...handlers,
  });
  const { handler, dispose } = HttpRouter.toWebHandler(routeLayer(routes), { disableLogger: true });
  yield* Effect.addFinalizer(() => Effect.promise(dispose));
  return (path: string, init?: RequestInit) =>
    Effect.promise(() => handler(new Request(`https://env.test${path}`, init)));
});

describe("bot connection webhooks", () => {
  it.effect("preserves signed bytes, drops browser cookies and sends the exact challenge", () =>
    Effect.gen(function* () {
      const body = Uint8Array.of(0xef, 0xbb, 0xbf, 0x7b, 0x0d, 0x0a, 0xff, 0x00, 0x7d);
      const mac = yield* Mac.Mac;
      const key = yield* Mac.key(Mac.hmacSha256, new TextEncoder().encode("test signing key"));
      const signature = yield* mac.sign(key, body);
      const challenge = '{ "challenge": "a+b" }\n';
      const received: Array<BotConnectionIngress.InboundWebhookInput> = [];
      const request = yield* makeRequest({
        handleInboundWebhook: (input) => {
          received.push(input);
          return Effect.succeed({ status: 200, contentType: "application/json", body: challenge });
        },
      });
      const response = yield* request(`${hook}?channel=team%2B1&name=two+words`, {
        method: "POST",
        headers: { "X-Signature": Hex.encode(signature), Cookie: "session=private" },
        body,
      });
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("content-type")).toBe("application/json");
      expect(yield* Effect.promise(() => response.text())).toBe(challenge);
      expect(received).toHaveLength(1);
      const input = received[0]!;
      expect(input.hookId).toBe("SYNTHETIC_HOOK");
      expect(input.query).toEqual({ channel: "team+1", name: "two words" });
      expect(input.headers["x-signature"]).toBe(Hex.encode(signature));
      expect(input.headers).not.toHaveProperty("cookie");
      expect(yield* mac.verify(key, signature, input.rawBody)).toBe(true);
    }).pipe(Effect.provide(NodeCrypto.layerMac)),
  );

  it.effect(
    "accepts exactly 256 KiB and rejects oversized declared and streamed bodies before ingress",
    () =>
      Effect.gen(function* () {
        const lengths: number[] = [];
        const request = yield* makeRequest({
          handleInboundWebhook: ({ rawBody }) => {
            lengths.push(rawBody.byteLength);
            return Effect.succeed(accepted);
          },
        });
        const max = 256 * 1024;
        const ok = yield* request(hook, { method: "POST", body: new Uint8Array(max) });
        expect(ok.status).toBe(202);
        expect(yield* Effect.promise(() => ok.text())).toBe(accepted.body);
        const declared = yield* request(hook, {
          method: "POST",
          headers: { "Content-Length": String(max + 1) },
        });
        let cancelled = false;
        const body = new ReadableStream<Uint8Array>(
          {
            start(controller) {
              controller.enqueue(new Uint8Array(max));
              controller.enqueue(Uint8Array.of(1));
            },
            pull(controller) {
              controller.close();
            },
            cancel() {
              cancelled = true;
            },
          },
          { highWaterMark: 0 },
        );
        const streamed = yield* request(hook, { method: "POST", body, duplex: "half" });
        for (const response of [declared, streamed]) {
          expect(response.status).toBe(413);
          expect(response.headers.get("cache-control")).toBe("no-store");
        }
        expect(cancelled).toBe(true);
        expect(lengths).toEqual([max]);
      }),
  );

  it.effect("preserves ingress denials without exposing internal failures", () =>
    Effect.gen(function* () {
      const request = yield* makeRequest({
        handleInboundWebhook: ({ query }) =>
          query.status === "500"
            ? Effect.die("SYNTHETIC_SECRET")
            : Effect.succeed({
                status: Number(query.status),
                contentType: "text/plain",
                body: "Denied",
              }),
      });
      for (const status of [401, 404, 500]) {
        const response = yield* request(`${hook}?status=${status}`, { method: "POST" });
        expect(response.status).toBe(status);
        expect(response.headers.get("cache-control")).toBe("no-store");
        expect(yield* Effect.promise(() => response.text())).toBe(status === 500 ? "" : "Denied");
      }
    }),
  );
});

describe("bot OAuth callbacks", () => {
  it.effect("delivers decoded parameters and never renders secrets, including on failure", () =>
    Effect.gen(function* () {
      const received: Array<Parameters<BotOAuthCallbackHttpHandler["handleCallback"]>[0]> = [];
      const request = yield* makeRequest({
        handleCallback: (input) => {
          received.push(input);
          return input.error === undefined
            ? Effect.succeed({ storeKey: "SYNTHETIC_STORE_KEY" })
            : Effect.die(`SYNTHETIC_TOKEN ${input.errorDescription}`);
        },
      });
      const success = yield* request(
        `${callback}?state=SYNTHETIC_STATE&code=SYNTHETIC%2BCODE&currentConnectionRevision=7&expectedRedirectUri=SYNTHETIC_URL`,
      );
      const failure = yield* request(
        `${callback}?state=SYNTHETIC_OTHER&error=access_denied&error_description=%3Cscript%3ESYNTHETIC_TOKEN%3C%2Fscript%3E`,
      );
      expect(received).toEqual([
        { driver: "slack", state: "SYNTHETIC_STATE", code: "SYNTHETIC+CODE" },
        {
          driver: "slack",
          state: "SYNTHETIC_OTHER",
          error: "access_denied",
          errorDescription: "<script>SYNTHETIC_TOKEN</script>",
        },
      ]);
      expect(success.status).toBe(200);
      expect(failure.status).toBe(400);
      for (const response of [success, failure]) {
        expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8");
        expect(response.headers.get("cache-control")).toBe("no-store");
        expect(response.headers.get("referrer-policy")).toBe("no-referrer");
        expect(response.headers.get("content-security-policy")).toBe("default-src 'none'");
        const html = yield* Effect.promise(() => response.text());
        expect(html).toContain(response.ok ? "Sign-in succeeded" : "sign_in_failed");
        expect(html).toContain("close this tab");
        expect(html).not.toMatch(/SYNTHETIC|access_denied|<script/i);
      }
    }),
  );

  it.effect("does not consume state on HEAD or ambiguous callbacks", () =>
    Effect.gen(function* () {
      let calls = 0;
      const request = yield* makeRequest({
        handleCallback: () => {
          calls++;
          return Effect.void;
        },
      });
      const url = `${callback}?state=private&code=secret`;
      expect((yield* request(url, { method: "HEAD" })).status).toBe(405);
      for (const invalid of [
        `${callback}?code=secret`,
        `${url}&state=second`,
        `${url}&error=denied`,
      ]) {
        const response = yield* request(invalid);
        expect(response.status).toBe(400);
        expect(yield* Effect.promise(() => response.text())).not.toMatch(/private|secret|second/);
      }
      expect(calls).toBe(0);
    }),
  );
});

it.effect("excludes matched and unmatched bot URLs from request logs and server traces", () => {
  const logs: string[] = [];
  const logger = Logger.make(({ fiber, message }) => {
    logs.push(
      Inspectable.toStringUnknown([message, fiber.getRef(References.CurrentLogAnnotations)]),
    );
  });
  const spans: Tracer.Span[] = [];
  const tracer = Tracer.make({
    span(options) {
      const span = new Tracer.NativeSpan(options);
      if (span.kind === "server") spans.push(span);
      return span;
    },
  });
  return Effect.gen(function* () {
    const app = Layer.mergeAll(
      routeLayer(BOT_CONNECTIONS_HTTP_ROUTES),
      ServerHttp.layerUnloggedWebhookRequests,
      HttpRouter.add("GET", "/ordinary", HttpServerResponse.empty()),
    );
    const services = yield* Layer.build(
      HttpRouter.serve(app, { disableListenLog: true }).pipe(
        ServerHttp.withUntracedRequests,
        Layer.provideMerge(NodeHttpServer.layerTest),
        Layer.provide(
          Layer.succeed(BotConnectionIngress.BotConnectionIngress, {
            handleInboundWebhook: () => Effect.succeed(accepted),
          }),
        ),
        Layer.provide(
          Layer.succeed(BotOAuthCallbackHttpHandler, {
            handleCallback: ({ errorDescription }) =>
              errorDescription === undefined ? Effect.void : Effect.die(errorDescription),
          }),
        ),
      ),
    );
    const client = Context.get(services, HttpClient.HttpClient);
    expect((yield* client.post(`${hook}?key=SYNTHETIC_SECRET`)).status).toBe(202);
    expect(
      (yield* client.get(`${callback}?code=SYNTHETIC_CODE&state=SYNTHETIC_STATE`)).status,
    ).toBe(200);
    expect(
      (yield* client.get(
        `${callback}?error=denied&state=SYNTHETIC_STATE&error_description=SYNTHETIC_TOKEN`,
      )).status,
    ).toBe(400);
    yield* client.get(`${hook}/unmatched`);
    yield* client.get(`${callback}/unmatched?code=SYNTHETIC_CODE`);
    expect((yield* client.post(hook.replace("bot-hooks", "%62OT-hooks/"))).status).toBe(202);
    yield* client.get("/ordinary");
    const logged = logs.join("\n");
    expect(logged).toContain("/ordinary");
    expect(logged).not.toMatch(/SYNTHETIC|bot-oauth/);
    expect(spans.map((span) => span.attributes.get("http.route"))).toEqual(["/ordinary"]);
  }).pipe(
    Effect.withTracer(tracer),
    Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
  );
});

it.effect(
  "keeps inbound messages, their continuations and external conversations in separate turns",
  () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const privateChat = ThreadId.make("bot:private");
      const user = makeRun(privateChat, RunId.make("user"), now, { status: "running" });
      const inbound = makeRun(privateChat, RunId.make("inbound"), now, {
        userMessageId: MessageId.make("bot-inbound:delivery"),
      });
      const resumed = makeRun(privateChat, RunId.make("continued"), now, {
        manualContinuationOfRunId: inbound.id,
        status: "running",
      });
      const external = makeRun(
        ThreadId.make("bot-ext:bot:connection:conversation"),
        RunId.make("external"),
        now,
        {
          status: "running",
        },
      );
      const message = MessageId.make("ordinary");
      expect(
        yield* Effect.isFailure(ensureNotBotTurn(inbound.userMessageId, [user], user.id)),
      ).toBe(true);
      expect(yield* Effect.isSuccess(ensureNotBotTurn(message, [user], user.id))).toBe(true);
      for (const target of [resumed, external]) {
        const runs = target === resumed ? [inbound, resumed] : [external];
        expect(isBotOwnTurn(runs, target.id)).toBe(true);
        expect(yield* Effect.isFailure(ensureNotBotTurn(message, runs, target.id))).toBe(true);
        const projection = {
          ...emptyProjection({ payload: makeThread(target.threadId, now), occurredAt: now }),
          runs,
        };
        for (const intent of ["steer", "restart"] as const) {
          expect(
            resolveMessageDispatchIntent(projection, { type: "start_immediately" }, intent),
          ).toEqual({
            type: "queue_after_active",
          });
        }
      }
    }),
);
