// Go-live check for the Cloudflare token, account and zone in the relay's settings file. It makes
// every Cloudflare call the relay makes, on one throwaway tunnel and DNS record that it deletes
// again. Run from `infra/relay`:
//   node --env-file=<settings file> scripts/cloudflare-live-check.ts --confirm
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";

import * as CloudflareApiPause from "../src/environments/CloudflareApiPause.ts";
import * as ManagedEndpointProvider from "../src/environments/ManagedEndpointProvider.ts";
import * as CloudflareClients from "../src/nodeHost/CloudflareClients.ts";
import * as Host from "../src/nodeHost/host.ts";
import * as NodeRelayConfig from "../src/nodeHost/NodeRelayConfig.ts";
import * as PgliteRelayDb from "../src/nodeHost/PgliteRelayDb.ts";
import * as RelayRuntime from "../src/runtime.ts";

const fail = (message: string) =>
  Console.log(message).pipe(Effect.andThen(Effect.sync(() => void (process.exitCode = 1))));

// Cloudflare's own words for a refusal, never the request: the request carries the token.
const reasonOf = (error: unknown): string => {
  const cause = (error as { readonly cause?: unknown }).cause ?? error;
  const { _tag, message, status } = cause as {
    readonly _tag?: unknown;
    readonly message?: unknown;
    readonly status?: unknown;
  };
  return [_tag, status, message].filter((part) => part !== undefined).join(" ") || String(cause);
};

const step = <A, E, R>(name: string, effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.tap(() => Console.log(`PASS  ${name}`)),
    Effect.tapError((error) => Console.log(`FAIL  ${name}: ${reasonOf(error)}`)),
  );

const checks = Effect.fn("relay.cloudflare_live_check.run")(function* (zoneName: string) {
  const tunnels = yield* ManagedEndpointProvider.ManagedEndpointTunnelClient;
  const dns = yield* ManagedEndpointProvider.ManagedEndpointDnsClient;
  const suffix = (yield* Clock.currentTimeMillis).toString(36);
  const tunnelName = `upcomputer-livecheck-${suffix}`;
  const hostname = `livecheck-${suffix}.${zoneName}`;
  const created: { tunnelId?: string; recordId?: string } = {};
  const record = (content: string) => ({
    name: hostname,
    type: "CNAME" as const,
    content,
    proxied: true as const,
    ttl: 1 as const,
  });

  const run = Effect.gen(function* () {
    const tunnelId = String(
      (yield* step(
        `create tunnel ${tunnelName}`,
        tunnels.create({ name: tunnelName, configSrc: "cloudflare" }),
      )).id,
    );
    created.tunnelId = tunnelId;
    yield* step("list tunnels by name", tunnels.list({ name: tunnelName, isDeleted: false }));
    yield* step("read tunnel status", tunnels.get(tunnelId));
    yield* step(
      "write tunnel configuration",
      tunnels.putConfiguration(tunnelId, {
        ingress: [{ hostname, service: "http://localhost:9" }, { service: "http_status:404" }],
      }),
    );
    yield* step("read tunnel configuration", tunnels.getConfiguration(tunnelId));
    yield* step("read the connector token", tunnels.getToken(tunnelId));
    const recordId = (yield* step(
      `create DNS record ${hostname}`,
      dns.createRecord(record(`${tunnelId}.cfargotunnel.com`)),
    )).id;
    created.recordId = recordId;
    yield* step("list DNS records by name", dns.listRecords(hostname));
    yield* step(
      "update the DNS record",
      dns.updateRecord(recordId, record(`${tunnelId}.cfargotunnel.com`)),
    );
    yield* step("delete the DNS record", dns.deleteRecord(recordId));
    delete created.recordId;
    yield* step("disconnect the tunnel", tunnels.disconnect(tunnelId));
    yield* step("delete the tunnel", tunnels.delete(tunnelId));
    delete created.tunnelId;
  });

  // After a failure, whatever was created is removed, or named so it can be removed by hand.
  const cleanUp = Effect.gen(function* () {
    if (created.recordId !== undefined) {
      yield* dns.deleteRecord(created.recordId).pipe(
        Effect.matchEffect({
          onSuccess: () => Console.log(`Removed the DNS record ${hostname}.`),
          onFailure: () => Console.log(`Remove the DNS record ${hostname} by hand.`),
        }),
      );
    }
    if (created.tunnelId !== undefined) {
      yield* tunnels.delete(created.tunnelId).pipe(
        Effect.matchEffect({
          onSuccess: () => Console.log(`Removed the tunnel ${tunnelName}.`),
          onFailure: () => Console.log(`Remove the tunnel ${tunnelName} by hand.`),
        }),
      );
    }
  });

  yield* run.pipe(
    Effect.ensuring(cleanUp),
    Effect.matchEffect({
      onSuccess: () =>
        Console.log("\nEvery Cloudflare call the relay makes works with this token."),
      onFailure: () =>
        fail(
          "\nStopped at the first failure. A 403 means the token lacks a permission or is scoped to another account or zone.",
        ),
    }),
  );
});

const program = Effect.gen(function* () {
  if (!process.argv.includes("--confirm")) {
    return yield* fail(
      "This creates and then deletes one tunnel and one DNS record in the configured account and zone. Run it again with --confirm.",
    );
  }
  const settings = yield* NodeRelayConfig.load;
  const zoneName = settings.relay.managedEndpointBaseDomain;
  if (settings.cloudflare === null || zoneName === undefined) {
    return yield* fail(
      "Set CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, RELAY_TUNNEL_ZONE_ID and RELAY_TUNNEL_ZONE_NAME first.",
    );
  }
  yield* Console.log(`Account ${settings.cloudflare.accountId}, zone ${zoneName}.\n`);
  // The clients keep their rate-limit pause in the database, so they get a temporary one in memory.
  const db = yield* PgliteRelayDb.make({ migrations: Host.migrationSets() });
  const context = yield* Layer.build(
    CloudflareClients.layer(settings.cloudflare).pipe(
      Layer.provide(FetchHttpClient.layer),
      Layer.provide(CloudflareApiPause.layer),
      Layer.provide(RelayRuntime.layerWebcrypto),
      Layer.provide(db.layer),
    ),
  );
  yield* checks(zoneName).pipe(Effect.provide(context));
});

program.pipe(
  Effect.scoped,
  Effect.catchTags({
    ConfigError: (error) => fail(`Configuration problem: ${error.message}`),
  }),
  Effect.provide(NodeServices.layer),
  NodeRuntime.runMain,
);
