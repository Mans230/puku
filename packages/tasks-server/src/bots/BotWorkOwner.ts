import * as Context from "effect/Context";

/** The initiating bot's chat, null for a remote or ambiguous owner, absent for a person. */
export class BotWorkOwner extends Context.Reference<string | null | undefined>(
  "@t3tools/tasks-server/BotWorkOwner",
  { defaultValue: () => undefined },
) {}
