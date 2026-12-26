import * as Cloudflare from "@alchemy.run/cloudflare";
import { fromApiToken } from "@distilled.cloud/cloudflare/Credentials";
import type * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import type * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import * as ManagedEndpointProvider from "../environments/ManagedEndpointProvider.ts";
import * as ManagedTunnelBinding from "../environments/ManagedTunnelBinding.ts";

export interface CloudflareApiSettings {
  /** Needs "Cloudflare Tunnel Write" on the account and "DNS Write" on the tunnel zone. */
  readonly apiToken: Redacted.Redacted<string>;
  readonly accountId: string;
  /** The zone that holds the tunnel hostnames. */
  readonly zoneId: string;
  /** Cloudflare's API unless a test points it at a stand-in. */
  readonly apiBaseUrl?: string;
}

// The Worker gets its clients from Alchemy bindings, which read a token minted at deploy time.
// Nothing here reads this context: the token comes from configuration instead.
const noRuntimeContext: Alchemy.BaseRuntimeContext = {
  Type: "T3CodeRelay.NodeHost",
  id: "relay-node-host",
  env: {},
  get: () => Effect.undefined,
  set: (id) => Effect.succeed(id),
};

export class DnsRecordNotOurs extends Schema.TaggedError<DnsRecordNotOurs>()("DnsRecordNotOurs", {
  dnsRecordId: Schema.String,
}) {
  override get message(): string {
    return `DNS record ${this.dnsRecordId} does not point at a Cloudflare tunnel, so the relay leaves it alone.`;
  }
}

/** The only records the relay makes: a CNAME to a tunnel's own name. */
const isTunnelRecord = (record: { readonly type?: unknown; readonly content?: unknown }) =>
  record.type === "CNAME" &&
  typeof record.content === "string" &&
  /^[a-z0-9-]+\.cfargotunnel\.com\.?$/iu.test(record.content);

/**
 * Reads a record before changing or deleting it and refuses unless it points at a tunnel. The
 * relay reconciles by host name, and its token can edit the whole zone: a record of the owner's
 * that happens to sit at a generated name must survive. A record that is gone stays "not found".
 */
export const guardDnsClient = (
  client: Cloudflare.DNS.ReadWriteDnsClient,
): Cloudflare.DNS.ReadWriteDnsClient => {
  const requireTunnelRecord = (dnsRecordId: string) =>
    client
      .getDnsRecord(dnsRecordId)
      .pipe(
        Effect.flatMap((record) =>
          isTunnelRecord(record) ? Effect.void : Effect.fail(new DnsRecordNotOurs({ dnsRecordId })),
        ),
      );
  return {
    ...client,
    updateDnsRecord: ((dnsRecordId, request) =>
      requireTunnelRecord(dnsRecordId).pipe(
        Effect.andThen(client.updateDnsRecord(dnsRecordId, request)),
      )) as Cloudflare.DNS.ReadWriteDnsClient["updateDnsRecord"],
    deleteDnsRecord: ((dnsRecordId) =>
      requireTunnelRecord(dnsRecordId).pipe(
        Effect.andThen(client.deleteDnsRecord(dnsRecordId)),
      )) as Cloudflare.DNS.ReadWriteDnsClient["deleteDnsRecord"],
  };
};

/**
 * The tunnel and DNS clients the Worker binds, built on the same Cloudflare API operations with a
 * token from configuration. Rate-limit pauses, timeouts and error mapping stay in
 * `ManagedEndpointProvider.layerCloudflareClients`.
 */
export const layer = (settings: CloudflareApiSettings) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const httpClient = yield* HttpClient.HttpClient;
      const layerApi = Layer.merge(
        fromApiToken({
          apiToken: settings.apiToken,
          ...(settings.apiBaseUrl === undefined ? {} : { apiBaseUrl: settings.apiBaseUrl }),
        }),
        Layer.succeed(HttpClient.HttpClient, httpClient),
      );
      const auth: Cloudflare.Tunnel.TunnelAuth = {
        authorize: (effect) => Effect.provide(effect, layerApi),
        accountId: Effect.succeed(settings.accountId),
      };
      return ManagedEndpointProvider.layerCloudflareClients(
        ManagedTunnelBinding.makeClient(auth),
        guardDnsClient(Cloudflare.DNS.dnsReadWriteClient(auth, Effect.succeed(settings.zoneId))),
        noRuntimeContext,
      );
    }),
  );
