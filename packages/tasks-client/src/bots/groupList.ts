import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import {
  type BotGroup,
  type BotGroupSettings,
  defaultBotGroupSettings,
} from "@t3tools/tasks-contracts/v1";
import type { TasksWebRpcClient } from "../rpc/index.ts";
import { isUnknownMethodError } from "../rpc/unknownMethod.ts";

export interface GroupDirectory {
  readonly groups?: readonly BotGroup[];
  readonly error?: string;
  readonly unsupported?: boolean;
}

const empty: GroupDirectory = {};
type Entry = {
  value: GroupDirectory;
  readonly listeners: Set<() => void>;
  stop?: () => void;
  busy?: boolean;
  dirty?: boolean;
};

/** One directory per visible computer, shared by Chats, the thread header, mentions and Info. */
export function createGroupLists(
  client: (environmentId: EnvironmentId) => {
    readonly tasks: Pick<TasksWebRpcClient["tasks"], "subscribe">;
    readonly bots: Pick<TasksWebRpcClient["bots"], "groups">;
  },
) {
  const entries = new Map<EnvironmentId, Entry>();
  const refresh = async (id: EnvironmentId): Promise<void> => {
    const entry = entries.get(id);
    if (!entry || !entry.listeners.size) return;
    if (entry.busy) {
      entry.dirty = true;
      return;
    }
    entry.busy = true;
    const snapshot = entry.value;
    try {
      const groups = await client(id).bots.groups({});
      if (entries.get(id) !== entry) return;
      if (entry.value === snapshot) entry.value = { groups };
    } catch (error) {
      if (entries.get(id) !== entry) return;
      if (entry.value === snapshot)
        entry.value = isUnknownMethodError(error)
          ? { unsupported: true }
          : { ...entry.value, error: error instanceof Error ? error.message : String(error) };
    } finally {
      entry.busy = false;
    }
    for (const listener of entry.listeners) listener();
    if (entry.dirty) {
      entry.dirty = false;
      await refresh(id);
    }
  };
  return {
    read: (id: EnvironmentId | null) => (id && entries.get(id)?.value) || empty,
    refresh: (id: EnvironmentId) => void refresh(id),
    opened: (id: EnvironmentId, group: BotGroup, threadId: ThreadId) => {
      const entry = entries.get(id);
      if (!entry || entry.value.unsupported) return;
      const groups = entry.value.groups ?? [];
      const current = groups.find((candidate) => candidate.id === group.id);
      if (current?.threadId === threadId && current.updatedAt >= group.updatedAt) return;
      // The new route uses this directory to choose its header, menu and composer. The
      // change stream may still be catching up when openGroup returns for the first time.
      const next = {
        ...(current && current.updatedAt > group.updatedAt ? current : group),
        threadId,
      };
      entry.value = {
        groups: current
          ? groups.map((candidate) => (candidate.id === group.id ? next : candidate))
          : [...groups, next],
      };
      for (const listener of entry.listeners) listener();
      void refresh(id);
    },
    subscribe: (id: EnvironmentId, listener: () => void) => {
      const entry: Entry = entries.get(id) ?? { value: empty, listeners: new Set() };
      entries.set(id, entry);
      entry.listeners.add(listener);
      if (entry.listeners.size === 1) {
        let queued = false;
        const schedule = () => {
          if (queued) return;
          queued = true;
          queueMicrotask(() => {
            queued = false;
            if (entries.get(id) === entry) void refresh(id);
          });
        };
        entry.stop = client(id).tasks.subscribe((change) => {
          if (change.kind === "sync" || change.agentsChanged) schedule();
        });
        schedule();
      }
      return () => {
        if (!entry.listeners.delete(listener) || entry.listeners.size) return;
        entry.stop?.();
        entries.delete(id);
      };
    },
  };
}

export function shownGroups(
  groups: readonly BotGroup[],
  memberName: (id: string) => string | undefined,
  query: string,
) {
  const search = query.trim().toLowerCase();
  if (!search) return groups;
  return groups.filter((group) =>
    [group.name, group.description, ...group.memberIds.map(memberName)].some((value) =>
      value?.toLowerCase().includes(search),
    ),
  );
}

type GroupFields = Pick<
  BotGroup,
  "name" | "description" | "memberIds" | "presidentId" | "settings"
>;

export function sameGroup(a: GroupFields | undefined, b: GroupFields) {
  const saved = a?.settings ?? defaultBotGroupSettings;
  const edited = b.settings ?? defaultBotGroupSettings;
  const members = a?.memberIds ?? [];
  return (
    (a?.name ?? "") === b.name &&
    (a?.description ?? "") === b.description &&
    (a?.presidentId ?? null) === b.presidentId &&
    saved.instructions === edited.instructions &&
    saved.maxConcurrent === edited.maxConcurrent &&
    saved.retry === edited.retry &&
    saved.memories === edited.memories &&
    saved.folders.join("\n") === edited.folders.join("\n") &&
    members.length === b.memberIds.length &&
    members.every((id) => b.memberIds.includes(id))
  );
}

export function mergeGroupSettings(
  base: BotGroupSettings = defaultBotGroupSettings,
  edited: BotGroupSettings,
  latest: BotGroupSettings = defaultBotGroupSettings,
): BotGroupSettings {
  return {
    instructions:
      edited.instructions === base.instructions ? latest.instructions : edited.instructions,
    maxConcurrent:
      edited.maxConcurrent === base.maxConcurrent ? latest.maxConcurrent : edited.maxConcurrent,
    retry: edited.retry === base.retry ? latest.retry : edited.retry,
    memories: edited.memories === base.memories ? latest.memories : edited.memories,
    folders:
      edited.folders.join("\n") === base.folders.join("\n") ? latest.folders : edited.folders,
  };
}
