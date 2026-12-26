import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Tracer from "effect/Tracer";

import type * as AccountEmails from "../../src/accounts/AccountEmails.ts";
import * as RelayDb from "../../src/db.ts";
import * as MobileTelemetry from "../../src/mobileTelemetry/MobileTelemetry.ts";
import * as AllowedUsers from "../../src/nodeHost/AllowedUsers.ts";
import * as Assembly from "../../src/nodeHost/assembly.ts";
import * as CloudflareClients from "../../src/nodeHost/CloudflareClients.ts";
import * as DurableQueue from "../../src/nodeHost/DurableQueue.ts";
import * as HookInboxFiles from "../../src/nodeHost/HookInboxFiles.ts";
import * as Host from "../../src/nodeHost/host.ts";
import * as HttpFront from "../../src/nodeHost/HttpFront.ts";
import * as PgliteRelayDb from "../../src/nodeHost/PgliteRelayDb.ts";
import * as Boundaries from "../story/Boundaries.ts";
import * as Crypto from "../story/Crypto.ts";
import * as FakeCloudflareApi from "./FakeCloudflareApi.ts";

const ACCOUNT_ID = "story-account";
const ZONE_ID = "story-zone";
const API_TOKEN = "story-cloudflare-token";

// Migrating a fresh database for every story costs seconds; each story restores this dump instead.
let migratedDump: Promise<Uint8Array> | undefined;
const loadMigratedDump = Effect.promise(() => {
  migratedDump ??= Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const db = yield* PgliteRelayDb.make({ migrations: Host.migrationSets() });
        return yield* db.backup;
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );
  return migratedDump;
});

/**
 * The story context on the Node host: the relay stories run against `nodeHost/assembly.ts` with
 * its own database wrapper, durable queues, hook inbox, HTTP front and Cloudflare clients. Only
 * the outside world stays fake: the identity provider, Cloudflare's HTTP API and external hosts,
 * all taken from the Worker story context so the stories' actors drive the same state.
 */
export const makeNodeHostStoryContext = Effect.fn("RelayStory.makeNodeHostContext")(function* (
  options: Boundaries.RelayContextOptions = {},
) {
  const base = yield* Boundaries.makeRelayTestContext(options);
  const config = base.config;

  const db = yield* PgliteRelayDb.make({
    migrations: Host.migrationSets(),
    restoreFrom: yield* loadMigratedDump,
  }).pipe(Effect.provide(NodeServices.layer), Effect.orDie);

  // The stories read queued jobs as arrays, so each queue is mirrored after every change.
  const durable = DurableQueue.make(db);
  const mirrors: Record<string, Array<unknown>> = {
    [Assembly.QUEUES.apns.name]: base.queues.apnsJobs,
    [Assembly.QUEUES.fcm.name]: base.queues.fcmJobs,
    [Assembly.QUEUES.webPush.name]: base.queues.webPushJobs,
    [Assembly.QUEUES.tunnelRelease.name]: base.queues.tunnelReleaseJobs,
  };
  const refreshMirror = (queue: string) =>
    durable.pending(queue).pipe(
      Effect.map((pending) => {
        const mirror = mirrors[queue]!;
        mirror.splice(0, mirror.length, ...pending);
      }),
      Effect.orDie,
    );
  const queues: DurableQueue.DurableQueues = {
    ...durable,
    send: (queue, bodies) =>
      durable.send(queue, bodies).pipe(Effect.tap(() => refreshMirror(queue))),
  };

  const hookInbox = yield* HookInboxFiles.make({}).pipe(
    Effect.provide(Layer.merge(base.http.layer, NodeServices.layer)),
    Effect.orDie,
  );

  const cloudflareApi = FakeCloudflareApi.make(base.cloudflare, {
    accountId: ACCOUNT_ID,
    zoneId: ZONE_ID,
    apiToken: API_TOKEN,
  });

  const sentEmails: Array<AccountEmails.AccountEmailMessage> = [];
  let emailFailNext: Error | null = null;

  const spans: Array<Tracer.NativeSpan> = [];
  const tracer = Tracer.make({
    span: (spanOptions) => {
      const span = new Tracer.NativeSpan(spanOptions);
      spans.push(span);
      return span;
    },
  });

  // App telemetry is off on the Node host by default. It is switched on here so the stories for
  // the shared route still run; they say nothing about the Node host's default.
  const layerMobileTelemetry = MobileTelemetry.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(
          MobileTelemetry.MobileTelemetrySettings,
          MobileTelemetry.MobileTelemetrySettings.of({
            axiomToken: Redacted.make("axiom-story-token"),
            destinations: {
              traces: { url: "https://axiom.example.test/v1/traces", dataset: "mobile-traces" },
              logs: { url: "https://axiom.example.test/v1/logs", dataset: "mobile-logs" },
              metrics: { url: "https://axiom.example.test/v1/metrics", dataset: "mobile-metrics" },
            },
          }),
        ),
        Layer.succeed(MobileTelemetry.MobileTelemetryRateLimiter, {
          allow: (key) => Effect.sync(() => base.rateLimits.allowMobileTelemetry(key)),
        }),
        MobileTelemetry.layerSourceMaps.pipe(
          Layer.provide(
            Layer.succeed(MobileTelemetry.SourceMapObjects, {
              get: (key) =>
                Effect.sync(() => {
                  const text = base.sourceMaps.get(key);
                  return text === undefined
                    ? undefined
                    : { size: Buffer.byteLength(text), text: Effect.succeed(text) };
                }),
            }),
          ),
        ),
      ),
    ),
    Layer.provide(base.http.layer),
  );

  const relay = yield* Assembly.make({
    config,
    db,
    queues,
    hookInbox,
    layerHttpClient: base.http.layer,
    // The allowed-users wrapper stays in the path, open to all, as `host.ts` composes it.
    layerIdentity: AllowedUsers.layer({
      allowAll: true,
      userIds: new Set(),
      emails: new Set(),
    }).pipe(Layer.provide(base.identity.layer)),
    layerCloudflare: CloudflareClients.layer({
      apiToken: Redacted.make(API_TOKEN),
      accountId: ACCOUNT_ID,
      zoneId: ZONE_ID,
    }).pipe(Layer.provide(Layer.succeed(HttpClient.HttpClient, cloudflareApi.httpClient))),
    accountEmails: {
      from: "noreply@mail.example.test",
      send: (message) =>
        Effect.suspend(() => {
          if (emailFailNext !== null) {
            const error = emailFailNext;
            emailFailNext = null;
            return Effect.fail(error);
          }
          sentEmails.push(message);
          return Effect.void;
        }),
    },
    layerMobileTelemetry,
    rateLimits: {
      allowHook: (key) => Effect.sync(() => base.rateLimits.allowHook(key)),
      allowEndpoint: (key) => Effect.sync(() => base.rateLimits.allowEndpoint(key)),
      allowHostRequestCreate: (key) =>
        Effect.sync(() => base.rateLimits.allowHostRequestCreate(key)),
      allowAgentActivityPublish: (key) =>
        Effect.sync(() => base.rateLimits.allowAgentActivityPublish(key)),
    },
    ...(options.recordSpans
      ? { requestContext: Context.make(Tracer.Tracer, tracer) as Context.Context<never> }
      : {}),
  });

  const front: HttpFront.HttpFrontSettings = {
    publicOrigin: Crypto.TEST_RELAY_ISSUER,
    trustedProxyHops: 1,
    maxBodyBytes: 4 * 1_048_576,
  };

  /** Sends the request through the Node front as the reverse proxy on loopback would. */
  const fetch = Effect.fn("RelayStory.nodeHostFetch")(function* (
    pathOrUrl: string,
    init?: RequestInit,
  ) {
    // The request target as a client sends it, with no normalising: stories probe odd paths.
    const target = pathOrUrl.startsWith("http")
      ? pathOrUrl.replace(/^https?:\/\/[^/]+/u, "")
      : pathOrUrl.startsWith("/")
        ? pathOrUrl
        : `/${pathOrUrl}`;
    const rawHeaders: Array<string> = [];
    let clientAddress: string | undefined;
    new Headers(init?.headers).forEach((value, name) => {
      // A story names the caller with Cloudflare's header; here the proxy reports it instead.
      if (name === "cf-connecting-ip") clientAddress = value;
      else if (name !== "x-forwarded-for") rawHeaders.push(name, value);
    });
    if (clientAddress !== undefined) rawHeaders.push("x-forwarded-for", clientAddress);
    const body =
      init?.body === undefined || init.body === null
        ? undefined
        : (new Response(init.body).body ?? undefined);
    const request = HttpFront.toRelayRequest(
      {
        method: init?.method,
        url: target,
        rawHeaders,
        peerAddress: "127.0.0.1",
      },
      body,
      front,
    );
    if (request === null)
      return yield* Effect.die(new Error("The Node front refused the request."));
    const response = yield* Effect.promise(() => relay.webHandler(request));
    const text = yield* Effect.promise(() => response.text());
    return {
      status: response.status,
      headers: response.headers,
      body: Boundaries.decodeJsonOrText(text),
      text,
    };
  });

  const drainApnsQueue = Effect.fn("RelayStory.nodeHostDrainApnsQueue")(function* () {
    const batch = [...base.queues.apnsJobs];
    const totals = yield* relay.processQueues.apns;
    yield* refreshMirror(Assembly.QUEUES.apns.name);
    return { processed: totals.received, batch };
  });

  const drainFcmQueue = Effect.fn("RelayStory.nodeHostDrainFcmQueue")(function* () {
    const totals = yield* relay.processQueues.fcm;
    yield* refreshMirror(Assembly.QUEUES.fcm.name);
    return {
      processed: totals.received,
      acked: totals.acked,
      retried: totals.retried + totals.dead,
    };
  });

  const drainTunnelReleaseQueue = Effect.fn("RelayStory.nodeHostDrainTunnelReleaseQueue")(
    function* () {
      const { dead, ...result } = yield* relay.processTunnelReleases;
      yield* refreshMirror(Assembly.QUEUES.tunnelRelease.name);
      return { ...result, retried: result.retried + dead };
    },
  );

  const runCron = Effect.fn("RelayStory.nodeHostRunCron")(function* () {
    yield* relay.cronEveryFiveMinutes;
    yield* relay.cronEveryMinute;
    yield* drainTunnelReleaseQueue();
  });

  const context = {
    ...base,
    db: Context.get(relay.runtimeContext, RelayDb.RelayDb),
    hookInbox: { ...hookInbox, wokenEndpoints: base.hookInbox.wokenEndpoints },
    emails: {
      sent: sentEmails,
      failNext: (error: Error) => {
        emailFailNext = error;
      },
    },
    spans,
    runtimeContext: relay.runtimeContext,
    fetch,
    run: relay.run,
    runCron,
    drainApnsQueue,
    drainFcmQueue,
    drainTunnelReleaseQueue,
    drainHookInbox: hookInbox.drain,
  };
  // `pg` is the Worker context's own database handle, which no story reads.
  return context as unknown as Boundaries.RelayTestContext;
});
