import type { EnvironmentCloudLinkStateResult } from "@t3tools/contracts";
import type { RelayManagedEndpointProviderKind } from "@t3tools/contracts/relay";

export function offlineWebhookPreferences(
  link: Pick<
    EnvironmentCloudLinkStateResult,
    | "linked"
    | "linkRevoked"
    | "managedTunnelActive"
    | "holdWebhooksWhileOffline"
    | "publishAgentActivity"
  >,
  provider: RelayManagedEndpointProviderKind | undefined,
  enabled: boolean,
) {
  if (
    !link.linked ||
    link.linkRevoked ||
    !link.managedTunnelActive ||
    link.holdWebhooksWhileOffline === undefined ||
    (provider !== undefined && provider !== "cloudflare_tunnel")
  )
    return null;
  return { publishAgentActivity: link.publishAgentActivity, holdWebhooksWhileOffline: enabled };
}
