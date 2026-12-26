import { describe, it } from "@effect/vitest";

import * as StoryContext from "../testkit/nodeHost/StoryContext.ts";
import * as Runner from "../testkit/story/Runner.ts";
import * as Story from "../testkit/story/Story.ts";

Runner.useContextFactory(StoryContext.makeNodeHostStoryContext);

describe("Node relay allowed users and the relay's own tokens", () => {
  const story = Story.make({ name: "allowed-users-tokens", startTime: "2026-08-25T12:00:00.000Z" });

  it.effect("a relay token stops working when its account leaves the allowed list", () => {
    const owner = Story.User.ref("user_leaves_list");
    const box = Story.Host.ref("env-leaves-list-1", { label: "Listed Box" });
    const dpop = Story.Dpop.ref("leaves-list-phone");

    return story(
      Story.User.link(owner, box),
      Story.User.checkStatus(owner, box, { dpop }),
      Story.ok({ environmentId: box.id }),
      Story.expect("the account leaves the list", () => {
        StoryContext.removedUsers.add(owner.userId);
      }),
      // The token was issued a moment ago and has not expired.
      Story.User.checkStatus(owner, box, { dpop }),
      Story.status(401),
    );
  });
});
