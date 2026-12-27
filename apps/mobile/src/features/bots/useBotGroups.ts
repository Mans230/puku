import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { createGroupLists } from "@t3tools/tasks-client/bots/groupList";
import type { Bot } from "@t3tools/tasks-contracts/v1";
import { useCallback, useSyncExternalStore } from "react";

import { useAppActive } from "../../lib/appState";
import { readTasksClient, useTasksAccess } from "../tasks/tasksRpc";
import { botLists, useBotSections } from "./botsData";

const NO_BOTS: readonly Bot[] = [];
const directory = createGroupLists(readTasksClient);
export const rememberOpenedGroup = directory.opened;

export function useGroupDirectory(environmentId: EnvironmentId | null, enabled = true) {
  const active = useAppActive();
  const access = useTasksAccess(environmentId);
  const id = enabled && active && access?.canReadAgents ? environmentId : null;
  const subscribe = useCallback(
    (listener: () => void) => (id ? directory.subscribe(id, listener) : () => {}),
    [id],
  );
  const read = () => directory.read(enabled && access?.canReadAgents ? environmentId : null);
  const snapshot = useSyncExternalStore(subscribe, read, read);
  return {
    ...snapshot,
    refresh: () => {
      if (id) directory.refresh(id);
    },
  };
}

export function useThreadGroup(environmentId: EnvironmentId | null, threadId: ThreadId | null) {
  const { groups } = useGroupDirectory(threadId?.startsWith("bot-group:") ? environmentId : null);
  return groups?.find((group) => group.threadId === threadId) ?? null;
}

export function useBotGroups(environmentId: EnvironmentId, readable: boolean) {
  const section = useBotSections([environmentId])[0];
  const bots = section?.state === "ready" ? section.bots : NO_BOTS;
  const botsLoaded = section?.state === "ready" && !section.saved;
  const botsFailed = readable && (!section || (!botsLoaded && botLists.read(environmentId).failed));
  return { ...useGroupDirectory(environmentId, readable), bots, botsLoaded, botsFailed };
}
