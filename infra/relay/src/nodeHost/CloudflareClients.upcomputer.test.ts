import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";

import * as FakeCloudflareApi from "../../testkit/nodeHost/FakeCloudflareApi.ts";
import { loadMigratedDump } from "../../testkit/nodeHost/MigratedDatabase.ts";
import type { FakeCloudflareState } from "../../testkit/story/Boundaries.ts";
import * as CloudflareApiPause from "../environments/CloudflareApiPause.ts";
import * as ManagedEndpointProvider from "../environments/ManagedEndpointProvider.ts";
import * as RelayRuntime from "../runtime.ts";
import * as CloudflareClients from "./CloudflareClients.ts";
import * as Host from "./host.ts";
import * as PgliteRelayDb from "./PgliteRelayDb.ts";

const ACCOUNT = "acct-1";
const ZONE = "zone-1";
const TOKEN = "cf-token-for-tests";
const HOSTNAME = "prod-abc.example.test";

const setup = Effect.fn("setup")(function* (apiToken: string = TOKEN) {
  const state: FakeCloudflareState = { tunnels: new Map(), dnsRecords: new Map(), calls: [] };
  const api = FakeCloudflareApi.make(state, { accountId: ACCOUNT, zoneId: ZONE, apiToken: TOKEN });
  const db = yield* PgliteRelayDb.make({
    migrations: Host.migrationSets(),
    restoreFrom: yield* loadMigratedDump,
  });
  const context = yield* Layer.build(
    CloudflareClients.layer({
      apiToken: Redacted.make(apiToken),
      accountId: ACCOUNT,
      zoneId: ZONE,
    }).pipe(
      Layer.provide(Layer.succeed(HttpClient.HttpClient, api.httpClient)),
      Layer.provide(CloudflareApiPause.layer),
      Layer.provide(RelayRuntime.layerWebcrypto),
      Layer.provide(db.layer),
    ),
  );
  return { state, api, context };
});

const dnsRecord = (content: string) => ({
  name: HOSTNAME,
  type: "CNAME" as const,
  content,
  proxied: true as const,
  ttl: 1 as const,
});

describe("Node Cloudflare clients over the Cloudflare HTTP API", () => {
  it.effect("create, configure, publish, read status, release and delete a tunnel", () =>
    Effect.gen(function* () {
      const { state, api, context } = yield* setup();
      yield* Effect.gen(function* () {
        const tunnels = yield* ManagedEndpointProvider.ManagedEndpointTunnelClient;
        const dns = yield* ManagedEndpointProvider.ManagedEndpointDnsClient;

        const tunnelId = String(
          (yield* tunnels.create({ name: "prod-abc", configSrc: "cloudflare" })).id,
        );
        const listed = yield* tunnels.list({ name: "prod-abc", isDeleted: false });
        expect(listed.result.map((tunnel) => tunnel.id)).toEqual([tunnelId]);
        expect((yield* tunnels.get(tunnelId)).status).toBe("inactive");

        const ingress = [
          { hostname: HOSTNAME, service: "http://localhost:3773" },
          { service: "http_status:404" },
        ];
        yield* tunnels.putConfiguration(tunnelId, { ingress });
        expect((yield* tunnels.getConfiguration(tunnelId)).ingress).toEqual(ingress);
        expect(yield* tunnels.getToken(tunnelId)).toBe(`token-${tunnelId}-v1`);

        const record = yield* dns.createRecord(dnsRecord(`${tunnelId}.cfargotunnel.com`));
        expect((yield* dns.listRecords(HOSTNAME)).map((entry) => entry.id)).toEqual([record.id]);
        yield* dns.updateRecord(record.id, dnsRecord("other.cfargotunnel.com"));
        expect(state.dnsRecords.get(record.id)?.content).toBe("other.cfargotunnel.com");

        // Cloudflare refuses to delete a tunnel with a live connector until it is disconnected.
        state.tunnels.get(tunnelId)!.connections = 1;
        const busy = yield* Effect.flip(Effect.asVoid(tunnels.delete(tunnelId)));
        expect(String((busy.cause as { readonly message?: string }).message)).toContain(
          "has active connections",
        );
        yield* tunnels.disconnect(tunnelId);
        expect(state.tunnels.get(tunnelId)?.token).toBe(`token-${tunnelId}-v1-rotated`);
        yield* dns.deleteRecord(record.id);
        yield* tunnels.delete(tunnelId);
        expect(state.tunnels.get(tunnelId)?.deletedAt).not.toBeNull();

        const missing = yield* Effect.flip(tunnels.get(tunnelId));
        expect((missing.cause as { readonly _tag?: string })._tag).toBe("TunnelNotFound");
        const missingRecord = yield* Effect.flip(Effect.asVoid(dns.deleteRecord(record.id)));
        expect((missingRecord.cause as { readonly _tag?: string })._tag).toBe("RecordNotFound");
      }).pipe(Effect.provide(context));

      // Every request stays inside the one account and the one zone the token is scoped to.
      expect(
        api.requests.every(
          (request) =>
            request.path.startsWith(`/client/v4/accounts/${ACCOUNT}/cfd_tunnel`) ||
            request.path.startsWith(`/client/v4/zones/${ZONE}/dns_records`),
        ),
      ).toBe(true);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("leaves a record alone that does not point at a tunnel", () =>
    Effect.gen(function* () {
      const { state, context } = yield* setup();
      const owned: ReadonlyArray<FakeCloudflareApi.FakeZoneRecord> = [
        { id: "site-a", name: HOSTNAME, type: "A", content: "203.0.113.7", proxied: true },
        {
          id: "site-txt",
          name: HOSTNAME,
          type: "TXT",
          content: "x.cfargotunnel.com",
          proxied: false,
        },
        { id: "site-cname", name: HOSTNAME, content: "pages.example.net", proxied: true },
        {
          id: "site-suffix",
          name: HOSTNAME,
          content: "x.cfargotunnel.com.example.net",
          proxied: true,
        },
      ];
      for (const record of owned) state.dnsRecords.set(record.id, { ...record });
      yield* Effect.gen(function* () {
        const dns = yield* ManagedEndpointProvider.ManagedEndpointDnsClient;
        for (const record of owned) {
          for (const change of [
            dns.updateRecord(record.id, dnsRecord("tunnel-1.cfargotunnel.com")),
            dns.deleteRecord(record.id),
          ]) {
            const refused = yield* Effect.flip(Effect.asVoid(change));
            expect((refused.cause as { readonly _tag?: string })._tag).toBe("DnsRecordNotOurs");
          }
          expect(state.dnsRecords.get(record.id)).toEqual(record);
        }
        // The relay's own record at the same name is still changed and removed.
        const ours = yield* dns.createRecord(dnsRecord("tunnel-1.cfargotunnel.com"));
        yield* dns.updateRecord(ours.id, dnsRecord("tunnel-2.cfargotunnel.com"));
        yield* dns.deleteRecord(ours.id);
        expect([...state.dnsRecords.keys()]).toEqual(owned.map((record) => record.id));
      }).pipe(Effect.provide(context));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("a 429 pauses every later call without sending it", () =>
    Effect.gen(function* () {
      const { state, api, context } = yield* setup();
      yield* Effect.gen(function* () {
        const tunnels = yield* ManagedEndpointProvider.ManagedEndpointTunnelClient;
        const dns = yield* ManagedEndpointProvider.ManagedEndpointDnsClient;
        state.onTunnelOp = () =>
          Effect.fail(
            new ManagedEndpointProvider.ManagedEndpointTunnelClientError({
              operation: "list",
              cause: { _tag: "TooManyRequests", status: 429 },
            }),
          );
        const limited = yield* Effect.flip(tunnels.list({ isDeleted: false }));
        expect(ManagedEndpointProvider.isCloudflareRateLimited(limited)).toBe(true);
        const sent = api.requests.length;
        state.onTunnelOp = undefined;

        const paused = yield* Effect.flip(tunnels.create({ name: "x", configSrc: "cloudflare" }));
        expect((paused.cause as { readonly _tag?: string })._tag).toBe("CloudflareApiPaused");
        const pausedDns = yield* Effect.flip(dns.listRecords(HOSTNAME));
        expect((pausedDns.cause as { readonly _tag?: string })._tag).toBe("CloudflareApiPaused");
        expect(api.requests.length).toBe(sent);
      }).pipe(Effect.provide(context));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("a wrong token is refused and the error does not carry the token", () =>
    Effect.gen(function* () {
      const wrongToken = "cf-wrong-token-value";
      const { context } = yield* setup(wrongToken);
      const error = yield* Effect.gen(function* () {
        const tunnels = yield* ManagedEndpointProvider.ManagedEndpointTunnelClient;
        return yield* Effect.flip(tunnels.create({ name: "x", configSrc: "cloudflare" }));
      }).pipe(Effect.provide(context));
      expect(error._tag).toBe("ManagedEndpointTunnelClientError");
      expect(JSON.stringify(error)).not.toContain(wrongToken);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
