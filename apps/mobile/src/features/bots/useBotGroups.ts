import { useIsFocused } from "@react-navigation/native";
import type { EnvironmentId } from "@t3tools/contracts";
import type { BotGroup } from "@t3tools/tasks-contracts/v1";
import { useCallback, useEffect, useRef, useState } from "react";

import { useAppActive } from "../../lib/appState";
import { readTasksClient } from "../tasks/tasksRpc";
import { watchGroupChanges } from "./botGroups";
import { useBotSections } from "./botsData";

export function useBotGroups(environmentId: EnvironmentId, readable: boolean) {
  const focused = useIsFocused();
  const active = useAppActive();
  const section = useBotSections([environmentId])[0];
  const request = useRef(0);
  const [load, setLoad] = useState<{ groups?: readonly BotGroup[]; error?: string }>({});
  const refresh = useCallback(() => {
    if (!active || !focused || !readable) return;
    const current = ++request.current;
    void readTasksClient(environmentId)
      .bots.groups({})
      .then(
        (groups) => {
          if (current === request.current) setLoad({ groups });
        },
        (cause: unknown) => {
          if (current === request.current)
            setLoad((previous) => ({
              ...previous,
              error: cause instanceof Error ? cause.message : String(cause),
            }));
        },
      );
  }, [environmentId, readable, active, focused]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- read groups on focus, then follow edits and reconnects on the shared Tasks stream
  useEffect(() => {
    if (!active || !focused || !readable) return;
    const stop = watchGroupChanges(readTasksClient(environmentId).tasks, refresh);
    return () => {
      request.current++;
      stop();
    };
  }, [environmentId, readable, active, focused, refresh]);
  return { ...load, section, refresh };
}
