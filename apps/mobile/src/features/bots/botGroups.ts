import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { activeBots } from "@t3tools/tasks-client/bots/bots";
import type { TasksWebRpcClient } from "@t3tools/tasks-client/rpc";
import {
  type Bot,
  type BotCoordinateInput,
  type BotGroup,
  type BotGroupMessage,
  BotGroupWriteInput,
  type BotMessageInput,
  type TaskAgentId,
} from "@t3tools/tasks-contracts/v1";
import * as Schema from "effect/Schema";

export const MAX_GROUP_MEMBERS = 32;

/** Reload on focus even during stream backoff. An already connected stream also syncs on join. */
export function watchGroupChanges(
  tasks: Pick<TasksWebRpcClient["tasks"], "subscribe">,
  refresh: () => void,
) {
  let queued = false;
  let stopped = false;
  const schedule = () => {
    if (queued || stopped) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      if (!stopped) refresh();
    });
  };
  const unsubscribe = tasks.subscribe((change) => {
    if (change.kind === "sync" || change.agentsChanged) schedule();
  });
  schedule();
  return () => {
    stopped = true;
    unsubscribe();
  };
}

function groupEntryStatus(entry: Pick<BotGroupMessage, "kind" | "status">) {
  return entry.kind === "reply" ? "done" : entry.status;
}

export function groupEntryContent(
  entry: Pick<BotGroupMessage, "kind" | "status" | "threadId" | "text">,
  environmentId: EnvironmentId,
  cwd: string | null,
) {
  const status = groupEntryStatus(entry);
  return {
    status,
    output: { markdown: entry.text, environmentId, cwd },
    chatThreadId: status === "needs-input" || status === "failed" ? entry.threadId : null,
  };
}

export function groupFeedUnfinished(entries: readonly Pick<BotGroupMessage, "kind" | "status">[]) {
  return entries.some((entry) => {
    const status = groupEntryStatus(entry);
    return status !== "done" && status !== "failed";
  });
}

export function projectBots(bots: readonly Bot[], projectId?: ProjectId, group?: BotGroup) {
  return activeBots(bots).filter(
    (bot) =>
      bot.agent.enabled &&
      (!projectId || bot.projectId === projectId) &&
      (!group || (group.projectId === bot.projectId && group.memberIds.includes(bot.agent.id))),
  );
}

export type GroupChatForm = { readonly kind: "edit" | "message"; readonly group: BotGroup };

export function groupChatDetails(group: BotGroup, bots: readonly Bot[], canManage: boolean) {
  const members = projectBots(bots, group.projectId, group);
  const president = members.find((bot) => bot.agent.id === group.presidentId);
  const forms: GroupChatForm[] = [];
  if (canManage) {
    if (members.length > 1) forms.push({ kind: "message", group });
    forms.push({ kind: "edit", group });
  }
  return { members, president, forms };
}

type Membership = Pick<BotGroup, "memberIds" | "presidentId">;
const isGroupInput = Schema.is(BotGroupWriteInput);

export function groupWriteInput(
  draft: BotGroupWriteInput,
  saved?: BotGroup,
): BotGroupWriteInput | null {
  const { name, description, memberIds, presidentId } = draft;
  const input = {
    ...draft,
    name: name.trim(),
    description: description.trim(),
    expectedUpdatedAt: saved?.updatedAt ?? null,
  };
  if (new Set(memberIds).size !== memberIds.length) return null;
  if (presidentId !== null && !memberIds.includes(presidentId)) return null;
  return isGroupInput(input) ? input : null;
}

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

export function currentMembers(
  selection: Membership,
  active: readonly Bot[],
  saved?: BotGroup,
): Membership {
  const available = new Set(active.map((bot) => bot.agent.id));
  const memberIds = selection.memberIds.filter(
    (id) => available.has(id) || saved?.memberIds.includes(id),
  );
  const { presidentId } = selection;
  return {
    memberIds,
    presidentId:
      // An archived president keeps its post until someone picks another.
      presidentId &&
      memberIds.includes(presidentId) &&
      (available.has(presidentId) || saved?.presidentId === presidentId)
        ? presidentId
        : null,
  };
}

/** Reapply only this editor's changes to the new revision, then let the person review before saving. */
export function mergeGroupEdits(
  base: BotGroup,
  draft: Pick<BotGroup, "name" | "description" | "memberIds" | "presidentId">,
  latest: BotGroup,
) {
  const memberIds = latest.memberIds.filter(
    (id) => !base.memberIds.includes(id) || draft.memberIds.includes(id),
  );
  for (const id of draft.memberIds) {
    if (!base.memberIds.includes(id) && !memberIds.includes(id)) memberIds.push(id);
  }
  const presidentId =
    draft.presidentId === base.presidentId ? latest.presidentId : draft.presidentId;
  return {
    name: draft.name === base.name ? latest.name : draft.name,
    description: draft.description === base.description ? latest.description : draft.description,
    memberIds,
    presidentId: presidentId && memberIds.includes(presidentId) ? presidentId : null,
  };
}

export function messageParticipants(
  bots: readonly Bot[],
  senderId?: TaskAgentId,
  recipientId?: TaskAgentId,
) {
  const sender = senderId ? bots.find((bot) => bot.agent.id === senderId) : bots[0];
  const recipients = bots.filter((bot) => bot.agent.id !== sender?.agent.id);
  const recipient = recipientId
    ? recipients.find((bot) => bot.agent.id === recipientId)
    : recipients[0];
  return { sender, recipients, recipient };
}

type BotDispatch = Omit<BotMessageInput, "requestId"> | Omit<BotCoordinateInput, "requestId">;

// A timeout can follow an accepted send. Retry the same request until its contents change.
export function createBotDispatch(uuid: () => string) {
  let last: { key: string; requestId: string } | undefined;
  return async (
    client: Pick<TasksWebRpcClient["bots"], "sendMessage" | "coordinate">,
    draft: BotDispatch,
  ) => {
    const key = JSON.stringify(draft);
    if (last?.key !== key) last = { key, requestId: uuid() };
    const request = last;
    const { requestId } = request;
    const result = await ("senderId" in draft
      ? client.sendMessage({ ...draft, requestId })
      : client.coordinate({ ...draft, requestId }));
    // After confirmation the person may intentionally send the same brief again.
    if (last === request) last = undefined;
    return result;
  };
}
