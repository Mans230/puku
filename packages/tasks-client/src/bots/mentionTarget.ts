import type { OrchestrationV2Notification, ThreadId } from "@t3tools/contracts";

/**
 * The chat a bot's notice opens. Its finished reply leads to the bot's own chat. Anything else,
 * such as an approval to give or a failure to look into, is in the session that did the work: in
 * a group that is the member's session there, not its own chat.
 */
export function botMentionTarget(
  source: Extract<OrchestrationV2Notification["source"], { kind: "bot_mention" }>,
  outcome: OrchestrationV2Notification["outcome"],
  ownChat: ThreadId | undefined,
): ThreadId {
  return source.step === "reply" && outcome === "completed"
    ? (ownChat ?? source.botThreadId)
    : source.botThreadId;
}
