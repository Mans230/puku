import type { ThreadStructure } from "@t3tools/client-runtime/state/models";
import type { OrchestrationV2RunBotGroup, RunId } from "@t3tools/contracts";
import type { BotGroup } from "@t3tools/tasks-contracts/v1";

const SILENT_REPLY = "NO_REPLY";

export interface GroupReply {
  readonly runId: RunId | null;
  readonly text: string;
  readonly streaming: boolean;
  readonly hasAttachments: boolean;
}

/** Whether this is the Chief's silent reply, or a streamed text that can still become one. */
export function mayBeSilentReply(reply: Omit<GroupReply, "runId">) {
  if (reply.hasAttachments) return false;
  // Models sometimes wrap the token in code or bold marks.
  const token = reply.text.replace(/^[\s*`]+|[\s*`]+$/gu, "");
  return reply.streaming ? SILENT_REPLY.startsWith(token) : token === SILENT_REPLY;
}

/** A silent reply is hidden only when every member the user addressed has answered. */
export function hidesGroupReply(
  reply: GroupReply,
  turn: OrchestrationV2RunBotGroup | undefined,
  items: ThreadStructure["visibleTurnItems"],
) {
  if (!turn?.silentAfter?.length || !mayBeSilentReply(reply)) return false;
  if (reply.streaming) return true;
  const answered = new Set(
    items.flatMap(({ item }) =>
      item.type === "notification" &&
      item.outcome === "completed" &&
      item.source.kind === "bot_mention" &&
      item.source.step === "reply" &&
      item.source.messageId
        ? [item.source.messageId]
        : [],
    ),
  );
  return turn.silentAfter.every((id) => answered.has(id));
}

/** The Chief recorded on the reply's own turn; older turns only have the group's current one. */
export function groupReplyState(
  reply: GroupReply,
  projection: Pick<ThreadStructure, "runs" | "visibleTurnItems"> | null | undefined,
  group: Pick<BotGroup, "presidentId"> | undefined,
) {
  const turn = projection?.runs.find((run) => run.id === reply.runId)?.botGroup;
  return {
    chiefId: turn?.chiefId ?? group?.presidentId ?? null,
    hidden: hidesGroupReply(reply, turn, projection?.visibleTurnItems ?? []),
  };
}
