import type { EnvironmentId } from "@t3tools/contracts";
import { createGroupLists } from "@t3tools/tasks-client/bots/groupList";
import { isUnknownMethodError } from "@t3tools/tasks-client/rpc";
import type { BotGroup } from "@t3tools/tasks-contracts/v1";
import { useNavigate } from "@tanstack/react-router";
import { useCallback, useRef, useState, useSyncExternalStore } from "react";
import { readTasksWebClient } from "../environmentApi.ts";
import { botPage } from "./botData.tsx";

export const groupLists = createGroupLists(readTasksWebClient);

export function useBotGroups(environmentId: EnvironmentId, enabled: boolean) {
  const subscribe = useCallback(
    (listener: () => void) => (enabled ? groupLists.subscribe(environmentId, listener) : () => {}),
    [environmentId, enabled],
  );
  const read = () => groupLists.read(enabled ? environmentId : null);
  const state = useSyncExternalStore(subscribe, read, read);
  return {
    ...state,
    error: state.error ?? null,
    refresh: useCallback(() => groupLists.refresh(environmentId), [environmentId]),
  };
}

export function useOpenGroup(environmentId: EnvironmentId, canManage: boolean) {
  const navigate = useNavigate();
  const busy = useRef(false);
  const [error, setError] = useState<unknown>(null);
  const open = async (group: BotGroup) => {
    if (busy.current) return;
    busy.current = true;
    setError(null);
    const earlier = () => navigate(botPage(environmentId, { groups: true, group: group.id }));
    try {
      // Reading history must work even when no member can start a new conversation.
      const threadId =
        canManage && !group.threadId
          ? await readTasksWebClient(environmentId).bots.openGroup({ id: group.id })
          : group.threadId;
      if (threadId) {
        groupLists.opened(environmentId, group, threadId);
        await navigate({ to: "/$environmentId/$threadId", params: { environmentId, threadId } });
      } else await earlier();
    } catch (cause) {
      if (isUnknownMethodError(cause)) await earlier();
      else setError(cause);
    } finally {
      busy.current = false;
    }
  };
  return { open, error };
}
