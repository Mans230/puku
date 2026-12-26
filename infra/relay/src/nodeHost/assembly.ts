import * as Cloudflare from "@alchemy.run/cloudflare";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as HttpClient from "effect/http/HttpClient";
import * as HttpEffect from "effect/http/HttpEffect";
import * as HttpMiddleware from "effect/http/HttpMiddleware";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as AccountEmails from "../accounts/AccountEmails.ts";
import * as AgentActivityPublisher from "../agentActivity/AgentActivityPublisher.ts";
import * as ApnsDeliveries from "../agentActivity/ApnsDeliveries.ts";
import * as ApnsDeliveryQueue from "../agentActivity/ApnsDeliveryQueue.ts";
import * as FcmDeliveryQueueConsumer from "../agentActivity/FcmDeliveryQueueConsumer.ts";
import * as FcmDeliveryQueueSender from "../agentActivity/FcmDeliveryQueueSender.ts";
import * as WebPushDeliveryQueueConsumer from "../agentActivity/WebPushDeliveryQueueConsumer.ts";
import * as WebPushDeliveryQueueSender from "../agentActivity/WebPushDeliveryQueueSender.ts";
import type * as IdentityProvider from "../auth/IdentityProvider.ts";
import * as RelayTokens from "../auth/RelayTokens.ts";
import * as RelayConfiguration from "../Config.ts";
import * as CloudflareApiPause from "../environments/CloudflareApiPause.ts";
import * as HostRequests from "../environments/HostRequests.ts";
import * as ManagedEndpointProvider from "../environments/ManagedEndpointProvider.ts";
import * as ManagedEndpointReleaseQueue from "../environments/ManagedEndpointReleaseQueue.ts";
import * as HookForwarder from "../hooks/HookForwarder.ts";
import * as MobileTelemetry from "../mobileTelemetry/MobileTelemetry.ts";
import * as RelayRuntime from "../runtime.ts";
import type { DurableQueues, QueueMessage, QueueSettings } from "./DurableQueue.ts";
import type { HookInboxFiles } from "./HookInboxFiles.ts";
import type { PgliteRelayDb } from "./PgliteRelayDb.ts";
import { makeRateLimiter } from "./RateLimits.ts";

// Batch sizes, retries and delays are the Worker's (`worker.ts`). Push jobs carry device tokens
// and thread titles, so their dead letters go after a day, as the Worker's dead-letter queues do.
const ONE_DAY = "1 day";
const FOUR_DAYS = "4 days";
export const QUEUES = {
  apns: {
    name: "apns-delivery",
    batchSize: 10,
    maxRetries: 5,
    retryDelay: "30 seconds",
    deadLetterRetention: ONE_DAY,
  },
  fcm: {
    name: "fcm-delivery",
    batchSize: 100,
    maxRetries: 5,
    retryDelay: "30 seconds",
    deadLetterRetention: ONE_DAY,
  },
  webPush: {
    name: "web-push-delivery",
    batchSize: 10,
    maxRetries: 5,
    retryDelay: "30 seconds",
    deadLetterRetention: FOUR_DAYS,
  },
  tunnelRelease: {
    name: "tunnel-release",
    batchSize: 20,
    maxRetries: 5,
    retryDelay: "60 seconds",
    deadLetterRetention: FOUR_DAYS,
  },
} as const satisfies Record<string, QueueSettings>;

const sendFailed = (queue: string) => (cause: unknown) =>
  new Cloudflare.Queues.SendError({ message: `Could not store a ${queue} job.`, cause });

/** Clients for a relay with no Cloudflare token: every call fails, so linking reports it. */
export const layerCloudflareNotConfigured = Layer.merge(
  ManagedEndpointProvider.layerTunnelClient(
    new Proxy({} as ManagedEndpointProvider.ManagedEndpointTunnelClient["Service"], {
      get: () => () =>
        Effect.fail(
          new ManagedEndpointProvider.ManagedEndpointTunnelClientError({
            operation: "get",
            cause: new Error("The relay has no Cloudflare API token configured."),
          }),
        ),
    }),
  ),
  ManagedEndpointProvider.layerDnsClient(
    new Proxy({} as ManagedEndpointProvider.ManagedEndpointDnsClient["Service"], {
      get: () => () =>
        Effect.fail(
          new ManagedEndpointProvider.ManagedEndpointDnsClientError({
            operation: "list-records",
            cause: new Error("The relay has no Cloudflare API token configured."),
          }),
        ),
    }),
  ),
);

/** Accepts and drops app telemetry: this host forwards it nowhere. */
export const layerMobileTelemetryOff = Layer.succeed(
  MobileTelemetry.MobileTelemetry,
  MobileTelemetry.MobileTelemetry.of({
    handle: Effect.fn("relay.node.mobile_telemetry.drop")(() =>
      Effect.succeed(HttpServerResponse.text("{}", { contentType: "application/json" })),
    ),
  }),
);

/** Account email is off: a deletion notice is recorded as handled and nothing is sent. */
export const accountEmailsOff: Parameters<typeof AccountEmails.layer>[0] = {
  from: "noreply@relay.invalid",
  send: () => Effect.logInfo("Account email is off; no deletion notice was sent"),
};

export interface RateLimitChecks {
  readonly allowHook: (key: string) => Effect.Effect<boolean>;
  readonly allowEndpoint: (key: string) => Effect.Effect<boolean>;
  readonly allowHostRequestCreate: (key: string) => Effect.Effect<boolean>;
  readonly allowAgentActivityPublish: (key: string) => Effect.Effect<boolean>;
}

export const makeRateLimitChecks = (): RateLimitChecks => ({
  allowHook: makeRateLimiter(HookForwarder.RELAY_HOOK_RATE_LIMIT),
  allowEndpoint: makeRateLimiter(HookForwarder.RELAY_HOOK_ENDPOINT_RATE_LIMIT),
  allowHostRequestCreate: makeRateLimiter(HostRequests.HOST_REQUEST_CREATE_RATE_LIMIT),
  allowAgentActivityPublish: makeRateLimiter(
    AgentActivityPublisher.AGENT_ACTIVITY_PUBLISH_RATE_LIMIT,
  ),
});

export interface RelayNodeBoundaries {
  /** Shared by reference with the runtime, as the Worker shares its settings. */
  readonly config: RelayConfiguration.RelayConfiguration["Service"];
  readonly db: PgliteRelayDb;
  readonly queues: DurableQueues;
  readonly hookInbox: HookInboxFiles;
  readonly layerIdentity: Layer.Layer<IdentityProvider.IdentityProvider>;
  /**
   * Asked for the account of every relay token a client presents. A token the relay issued
   * before an account left the allowed list stops working at once, not when it expires.
   */
  readonly isUserAllowed?: (userId: string) => Effect.Effect<boolean>;
  readonly layerHttpClient: Layer.Layer<HttpClient.HttpClient>;
  /** The tunnel and DNS clients: `CloudflareClients.layer`, or the not-configured stand-in. */
  readonly layerCloudflare: Layer.Layer<
    | ManagedEndpointProvider.ManagedEndpointTunnelClient
    | ManagedEndpointProvider.ManagedEndpointDnsClient,
    never,
    CloudflareApiPause.CloudflareApiPause | SecureRandom.SecureRandom
  >;
  readonly accountEmails?: Parameters<typeof AccountEmails.layer>[0];
  readonly layerMobileTelemetry?: Layer.Layer<MobileTelemetry.MobileTelemetry>;
  readonly rateLimits?: RateLimitChecks;
  /** Extra services for the request handler, such as a tracer a test records with. */
  readonly requestContext?: Context.Context<never>;
}

// A failed run is logged and the next one still happens, as with a Worker's cron trigger.
const repeatEvery = <A, E, R>(job: Effect.Effect<A, E, R>, name: string, every: Duration.Input) =>
  job.pipe(
    Effect.catchCauseIf(
      (cause) => !Cause.hasInterrupts(cause),
      (cause) => Effect.logError("Scheduled relay job failed", { job: name, cause }),
    ),
    Effect.repeat(Schedule.spaced(every)),
    Effect.asVoid,
  );

/**
 * The relay on Node: the same domain runtime and HTTP API the Cloudflare Worker assembles
 * (`worker.ts`), with the Worker's bindings replaced by the boundaries passed in. Nothing here
 * starts a timer or a listener: `startBackground` and the caller do.
 */
export const make = Effect.fn("relay.node.assemble")(function* (boundaries: RelayNodeBoundaries) {
  const { config, db, queues, hookInbox } = boundaries;
  const rateLimits = boundaries.rateLimits ?? makeRateLimitChecks();

  const layerQueueSenders = Layer.mergeAll(
    Layer.succeed(
      ManagedEndpointReleaseQueue.ManagedEndpointReleaseQueueSender,
      ManagedEndpointReleaseQueue.ManagedEndpointReleaseQueueSender.of({
        sendBatch: Effect.fn("relay.node.queue.send_tunnel_release")(function* (jobs) {
          yield* queues
            .send(QUEUES.tunnelRelease.name, jobs)
            .pipe(Effect.mapError(sendFailed(QUEUES.tunnelRelease.name)));
        }),
      }),
    ),
    Layer.succeed(
      ApnsDeliveryQueue.ApnsDeliveryQueueSender,
      ApnsDeliveryQueue.ApnsDeliveryQueueSender.of({
        send: Effect.fn("relay.node.queue.send_apns")(function* (body) {
          yield* queues
            .send(QUEUES.apns.name, [body])
            .pipe(Effect.mapError(sendFailed(QUEUES.apns.name)));
        }),
      }),
    ),
    Layer.succeed(
      FcmDeliveryQueueSender.FcmDeliveryQueueSender,
      FcmDeliveryQueueSender.FcmDeliveryQueueSender.of({
        send: Effect.fn("relay.node.queue.send_fcm")(function* (body) {
          yield* queues
            .send(QUEUES.fcm.name, [body])
            .pipe(Effect.mapError(sendFailed(QUEUES.fcm.name)));
        }),
      }),
    ),
    Layer.succeed(
      WebPushDeliveryQueueSender.WebPushDeliveryQueueSender,
      WebPushDeliveryQueueSender.WebPushDeliveryQueueSender.of({
        send: Effect.fn("relay.node.queue.send_web_push")(function* (body) {
          yield* queues
            .send(QUEUES.webPush.name, [body])
            .pipe(Effect.mapError(sendFailed(QUEUES.webPush.name)));
        }),
      }),
    ),
  );

  const layerRuntime = RelayRuntime.layerRelayRuntime.pipe(
    Layer.provideMerge(
      boundaries.layerCloudflare.pipe(
        Layer.provide(CloudflareApiPause.layer),
        Layer.provide(RelayRuntime.layerWebcrypto),
      ),
    ),
    Layer.provideMerge(
      Layer.mergeAll(
        hookInbox.layer,
        AccountEmails.layer(boundaries.accountEmails ?? accountEmailsOff),
        layerQueueSenders,
      ),
    ),
    Layer.provideMerge(boundaries.layerIdentity),
    Layer.provideMerge(boundaries.layerHttpClient),
    Layer.provideMerge(db.layer),
    Layer.provideMerge(Layer.succeed(RelayConfiguration.RelayConfiguration, config)),
  );

  const layerRateLimiters = Layer.mergeAll(
    Layer.succeed(HostRequests.HostRequestRateLimiter, {
      allowCreate: rateLimits.allowHostRequestCreate,
    }),
    Layer.succeed(AgentActivityPublisher.AgentActivityPublishRateLimiter, {
      allow: rateLimits.allowAgentActivityPublish,
    }),
    Layer.succeed(HookForwarder.HookRateLimiter, {
      allowHook: rateLimits.allowHook,
      allowEndpoint: rateLimits.allowEndpoint,
    }),
  );

  const builtContext = yield* Layer.build(layerRuntime);
  const relayTokens = Context.get(builtContext, RelayTokens.RelayTokens);
  const { isUserAllowed } = boundaries;
  const runtimeContext =
    isUserAllowed === undefined
      ? builtContext
      : Context.add(
          builtContext,
          RelayTokens.RelayTokens,
          RelayTokens.RelayTokens.of({
            ...relayTokens,
            verifyDpopAccessToken: Effect.fn("relay.node.verify_dpop_access_token")(
              function* (input) {
                const claims = yield* relayTokens.verifyDpopAccessToken(input);
                return claims !== null && (yield* isUserAllowed(claims.sub)) ? claims : null;
              },
            ),
          }),
        );
  const layerApp = RelayRuntime.layerRelayHttpApp.pipe(
    Layer.provide(
      Layer.mergeAll(layerRateLimiters, boundaries.layerMobileTelemetry ?? layerMobileTelemetryOff),
    ),
    Layer.provide(Layer.succeedContext(runtimeContext)),
  );
  const httpEffect = yield* RelayRuntime.makeRelayHttpEffect(layerApp).pipe(
    Effect.provide(NodeServices.layer),
  );
  // The relay names and redacts its own request span; the generic one would record raw URLs.
  const handlerContext = Context.add(
    Context.merge(yield* Effect.context<never>(), boundaries.requestContext ?? Context.empty()),
    HttpMiddleware.TracerDisabledWhen,
    () => true,
  );
  const webHandler = HttpEffect.toWebHandlerWith<
    never,
    HttpServerRequest.HttpServerRequest | Scope.Scope
  >(handlerContext)(Effect.provide(httpEffect, runtimeContext));

  const run = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.provide(effect, runtimeContext);
  const stream = (messages: ReadonlyArray<QueueMessage>) => Stream.fromIterable(messages);

  const processQueues = {
    apns: queues.processDue(QUEUES.apns, (messages) =>
      Context.get(runtimeContext, ApnsDeliveries.ApnsDeliveries).processBatch(stream(messages)),
    ),
    fcm: queues.processDue(QUEUES.fcm, (messages) =>
      run(FcmDeliveryQueueConsumer.processBatch(stream(messages))),
    ),
    webPush: queues.processDue(QUEUES.webPush, (messages) =>
      run(
        stream(messages).pipe(
          Stream.withSpan("relay.web_push_delivery_queue.process_batch"),
          Stream.runForEach(WebPushDeliveryQueueConsumer.processMessage),
        ),
      ),
    ),
  };

  /** Runs the release consumer over every due job; its totals are summed across batches. */
  const processTunnelReleases = Effect.gen(function* () {
    const totals = {
      received: 0,
      deleted: 0,
      deletedLegacy: 0,
      skipped: 0,
      disabled: 0,
      failed: 0,
      rateLimited: false,
    };
    const queue = yield* queues.processDue(QUEUES.tunnelRelease, (messages) =>
      run(ManagedEndpointReleaseQueue.processBatch(stream(messages))).pipe(
        Effect.tap((batch) =>
          Effect.sync(() => {
            totals.received += batch.received;
            totals.deleted += batch.deleted;
            totals.deletedLegacy += batch.deletedLegacy;
            totals.skipped += batch.skipped;
            totals.disabled += batch.disabled;
            totals.failed += batch.failed;
            totals.rateLimited ||= batch.rateLimited;
          }),
        ),
      ),
    );
    return { ...totals, retried: queue.retried, dead: queue.dead };
  });

  const cronEveryMinute = run(
    RelayRuntime.runRelayCronTunnelReaper.pipe(Effect.withSpan("relay.cron.tunnel_reaper")),
  );
  const cronEveryFiveMinutes = run(
    Effect.all(
      [
        RelayRuntime.runRelayCronPrune,
        RelayRuntime.runRelayCronAccountDeletions,
        RelayRuntime.runRelayCronIdleLiveActivities,
      ],
      { concurrency: 3, discard: true },
    ).pipe(Effect.withSpan("relay.cron.prune_expired_state")),
  );

  /**
   * Forks what the Worker gets from Cloudflare's schedulers: queue consumers, the two cron
   * triggers and the held-webhook alarms. They stop when the scope closes.
   */
  const startBackground = Effect.gen(function* () {
    yield* Effect.forkScoped(queues.runWith(QUEUES.tunnelRelease, processTunnelReleases));
    yield* Effect.forkScoped(queues.runWith(QUEUES.apns, processQueues.apns));
    yield* Effect.forkScoped(queues.runWith(QUEUES.fcm, processQueues.fcm));
    yield* Effect.forkScoped(queues.runWith(QUEUES.webPush, processQueues.webPush));
    yield* Effect.forkScoped(hookInbox.start);
    yield* Effect.forkScoped(repeatEvery(cronEveryMinute, "relay.cron.tunnel_reaper", "1 minute"));
    yield* Effect.forkScoped(
      repeatEvery(cronEveryFiveMinutes, "relay.cron.prune_expired_state", "5 minutes"),
    );
  });

  return {
    runtimeContext,
    webHandler,
    run,
    processQueues,
    processTunnelReleases,
    cronEveryMinute,
    cronEveryFiveMinutes,
    startBackground,
  };
});

export type RelayNodeAssembly = Effect.Success<ReturnType<typeof make>>;
