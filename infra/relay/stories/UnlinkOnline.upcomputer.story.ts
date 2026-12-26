import { describe, expect, it } from "@effect/vitest";

import * as Story from "../testkit/story/Story.ts";

describe("Unlinking a machine that is online", () => {
  const story = Story.make({ name: "unlink-online", startTime: "2026-08-25T12:00:00.000Z" });

  it.effect("drops the live connector and removes the tunnel with its DNS record", () => {
    const owner = Story.User.ref("user_unlink_online");
    const box = Story.Host.ref("env-unlink-online-1", { label: "Online Box" });
    let tunnelId = "";

    return story(
      Story.User.link(owner, box),
      // Cloudflare refuses to delete a tunnel while a connector is attached.
      Story.Cloudflare.setConnections(box, 1),
      Story.expect("the tunnel exists", (state) => {
        tunnelId = state.getLinkedHost(box).tunnelId!;
        expect(state.ctx.cloudflare.tunnels.get(tunnelId)?.deletedAt).toBeNull();
        expect(state.ctx.cloudflare.dnsRecords.size).toBe(1);
      }),
      Story.User.unlink(owner, box),
      Story.ok({ ok: true }),
      Story.expect("nothing of the machine is left at Cloudflare", (state) => {
        expect(state.ctx.cloudflare.tunnels.get(tunnelId)?.deletedAt).not.toBeNull();
        expect(state.ctx.cloudflare.dnsRecords.size).toBe(0);
      }),
    );
  });
});
