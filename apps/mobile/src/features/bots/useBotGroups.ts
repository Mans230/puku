import type { EnvironmentId, ScopedProjectRef, ThreadId } from "@t3tools/contracts";
import {
  createGroupLists,
  shownGroups,
  type GroupDirectory,
} from "@t3tools/tasks-client/bots/groupList";
import type { Bot } from "@t3tools/tasks-contracts/v1";
import { useCallback, useMemo, useSyncExternalStore } from "react";

import { useAppActive } from "../../lib/appState";
import { useWorkspaceEnvironments } from "../../state/workspace";
import type { BotSection } from "./botState";
import { readTasksAccess, readTasksClient, useTasksAccess } from "../tasks/tasksRpc";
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

function groupDirectorySource(key: string, active: boolean) {
  const ids = key ? (key.split("\n") as EnvironmentId[]) : [];
  let snapshot: readonly GroupDirectory[] = [];
  return {
    ids,
    read: () => {
      const next = ids.map(directory.read);
      if (next.some((value, i) => value !== snapshot[i])) snapshot = next;
      return snapshot;
    },
    subscribe: (listener: () => void) => {
      const stops = active ? ids.map((id) => directory.subscribe(id, listener)) : [];
      return () => {
        for (const stop of stops) stop();
      };
    },
  };
}

export function useGroupDirectories(
  sections: readonly BotSection[],
  writable: ReadonlySet<EnvironmentId>,
  projectRefs: readonly ScopedProjectRef[] | null,
  query: string,
) {
  const active = useAppActive();
  const environments = useWorkspaceEnvironments();
  const key = sections
    .map(({ environmentId }) => environmentId)
    .filter(
      (id) =>
        environments.some(
          (entry) => entry.environmentId === id && entry.connectionState === "connected",
        ) &&
        (!projectRefs || projectRefs.some((ref) => ref.environmentId === id)) &&
        readTasksAccess(id).canReadAgents,
    )
    .join("\n");
  const source = useMemo(() => groupDirectorySource(key, active), [active, key]);
  const snapshots = useSyncExternalStore(source.subscribe, source.read, source.read);
  return source.ids.flatMap((environmentId, i) => {
    const snapshot = snapshots[i];
    if (!snapshot || snapshot.unsupported) return [];
    const section = sections.find((item) => item.environmentId === environmentId);
    const bots = section?.state === "ready" ? section.bots : NO_BOTS;
    const memberName = (id: string) => bots.find((bot) => bot.agent.id === id)?.agent.name;
    const groups = shownGroups(snapshot.groups ?? [], memberName, query).filter(
      (group) =>
        !projectRefs ||
        projectRefs.some(
          (ref) => ref.environmentId === environmentId && ref.projectId === group.projectId,
        ),
    );
    const label =
      environments.find((entry) => entry.environmentId === environmentId)?.environmentLabel ??
      environmentId;
    const projectId = projectRefs?.find((ref) => ref.environmentId === environmentId)?.projectId;
    return [
      {
        environmentId,
        label,
        bots,
        groups,
        memberName,
        projectId,
        error: snapshot.error,
        refresh: () => directory.refresh(environmentId),
        canWrite: writable.has(environmentId) && readTasksAccess(environmentId).canMutateAgents,
      },
    ];
  });
}
