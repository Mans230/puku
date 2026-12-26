import { describe, expect, it } from "vite-plus/test";
import { deliveryTextChunks, webhookDeliveryLabel } from "./scheduledTaskPresentation";
import { offlineWebhookPreferences } from "./offlineWebhookPreferences";

describe("offline webhook preferences", () => {
  it("only updates a supported managed link and preserves live activity publishing", () => {
    const state = {
      linked: true,
      managedTunnelActive: true,
      holdWebhooksWhileOffline: false,
      publishAgentActivity: true,
    };
    expect(offlineWebhookPreferences(state, "cloudflare_tunnel", true)).toEqual({
      publishAgentActivity: true,
      holdWebhooksWhileOffline: true,
    });
    expect(offlineWebhookPreferences(state, "manual", true)).toBeNull();
    expect(offlineWebhookPreferences({ ...state, linkRevoked: true }, undefined, true)).toBeNull();
    expect(
      offlineWebhookPreferences({ ...state, managedTunnelActive: false }, undefined, true),
    ).toBeNull();
    const { holdWebhooksWhileOffline: _, ...older } = state;
    expect(offlineWebhookPreferences(older, undefined, true)).toBeNull();
  });
});

describe("webhook delivery history", () => {
  it("bounds native text layout without losing payload content or splitting surrogate pairs", () => {
    const body = "a".repeat(2047) + "📦" + "a".repeat(100_000);
    const chunks = deliveryTextChunks(body);
    expect(chunks.join("")).toBe(body);
    expect(chunks.every((part) => part.length <= 2048 && part.isWellFormed())).toBe(true);
  });

  it("distinguishes a pending window from a run and accepts future outcomes", () => {
    expect(webhookDeliveryLabel({ outcome: "accepted", pendingWindow: true })).toBe(
      "Opened window",
    );
    expect(webhookDeliveryLabel({ outcome: "accepted" })).toBe("Ran");
    expect(webhookDeliveryLabel({ outcome: "new_result" })).toBe("new result");
  });
});
