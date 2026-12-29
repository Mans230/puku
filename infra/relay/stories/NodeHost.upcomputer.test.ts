import * as StoryContext from "../testkit/nodeHost/StoryContext.ts";
import * as Runner from "../testkit/story/Runner.ts";

// The relay's own stories, unchanged, on the Node host's assembly instead of the Worker's test
// assembly. The factory is set before any story body runs.
Runner.useContextFactory(StoryContext.makeNodeHostStoryContext);

await import("./AuthAndLinking.story.ts");
await import("./TunnelsAndConnect.story.ts");
await import("./HooksAndInbox.story.ts");
await import("./BotHooks.upcomputer.test.ts");
await import("./AgentActivityAndPush.story.ts");
await import("./AccountDeletionAndTelemetry.story.ts");
await import("./UnlinkOnline.upcomputer.story.ts");
