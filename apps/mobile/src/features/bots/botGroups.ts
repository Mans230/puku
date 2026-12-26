import type { ProjectId } from "@t3tools/contracts";
import { activeBots } from "@t3tools/tasks-client/bots/bots";
import type { TasksWebRpcClient } from "@t3tools/tasks-client/rpc";
import type { Bot, BotGroup, TaskAgentId } from "@t3tools/tasks-contracts/v1";

export const MAX_GROUP_MEMBERS = 32;

export function projectBots(bots: readonly Bot[], projectId: ProjectId, group?: BotGroup) {
  return activeBots(bots).filter(
    (bot) =>
      bot.projectId === projectId &&
      (!group || (group.projectId === projectId && group.memberIds.includes(bot.agent.id))),
  );
}

type Membership = Pick<BotGroup, "memberIds" | "presidentId">;

export function toggleMember(selection: Membership, id: TaskAgentId): Membership {
  if (selection.memberIds.includes(id)) {
    return {
      memberIds: selection.memberIds.filter((member) => member !== id),
      presidentId: selection.presidentId === id ? null : selection.presidentId,
    };
  }
  if (selection.memberIds.length >= MAX_GROUP_MEMBERS) return selection;
  return { ...selection, memberIds: [...selection.memberIds, id] };
}

export function currentMembers(selection: Membership, bots: readonly Bot[]): Membership {
  const available = new Set(bots.map((bot) => bot.agent.id));
  const memberIds = selection.memberIds.filter((id) => available.has(id));
  const { presidentId } = selection;
  return {
    memberIds,
    presidentId: presidentId && memberIds.includes(presidentId) ? presidentId : null,
  };
}

export type BotDispatch =
  | { readonly kind: "coordinate"; readonly groupId: string; readonly text: string }
  | {
      readonly kind: "message";
      readonly groupId?: string;
      readonly senderId: TaskAgentId;
      readonly recipientId: TaskAgentId;
      readonly text: string;
    };

// A timeout can follow an accepted send. Retry the same request until its contents change.
export function createBotDispatch(uuid: () => string) {
  let last: { key: string; requestId: string } | undefined;
  return (
    client: Pick<TasksWebRpcClient["bots"], "sendMessage" | "coordinate">,
    draft: BotDispatch,
  ) => {
    const key = JSON.stringify(draft);
    if (last?.key !== key) last = { key, requestId: uuid() };
    const { requestId } = last;
    const { kind, ...input } = draft;
    return kind === "coordinate"
      ? client.coordinate({ groupId: draft.groupId, text: draft.text, requestId })
      : client.sendMessage({
          ...input,
          senderId: draft.senderId,
          recipientId: draft.recipientId,
          requestId,
        });
  };
}
