import * as SecureStore from "expo-secure-store";
import { useSyncExternalStore } from "react";

/** The home sidebar's collapsible sections. */
export type SidebarGroup = "computers" | "projects" | "groups" | "bots" | "pinned" | "threads";

export type SidebarGroupsOpen = Readonly<Record<SidebarGroup, boolean>>;

/** Projects and Threads both start open by default so work is immediately visible. */
export const DEFAULT_SIDEBAR_GROUPS_OPEN: SidebarGroupsOpen = {
  computers: false,
  projects: true,
  groups: true,
  bots: true,
  pinned: true,
  threads: true,
};

/** The stored open states, each group falling back to its default when missing or unreadable. */
export function decodeSidebarGroupsOpen(raw: string | null): SidebarGroupsOpen {
  let stored: unknown = null;
  try {
    stored = raw ? JSON.parse(raw) : null;
  } catch {
    stored = null;
  }
  const record = typeof stored === "object" && stored !== null ? stored : {};
  const value = (group: SidebarGroup) => {
    const entry = (record as Record<string, unknown>)[group];
    return typeof entry === "boolean" ? entry : DEFAULT_SIDEBAR_GROUPS_OPEN[group];
  };
  return {
    computers: value("computers"),
    projects: value("projects"),
    groups: value("groups"),
    bots: value("bots"),
    pinned: value("pinned"),
    threads: value("threads"),
  };
}

const STORAGE_KEY = "upcomputer.chats-sidebar-groups.v2";
const listeners = new Set<() => void>();
let current: SidebarGroupsOpen | null = null;

function read(): SidebarGroupsOpen {
  if (current === null) {
    try {
      current = decodeSidebarGroupsOpen(SecureStore.getItem(STORAGE_KEY));
    } catch {
      current = DEFAULT_SIDEBAR_GROUPS_OPEN;
    }
  }
  return current;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function toggleSidebarGroup(group: SidebarGroup) {
  const open = read();
  current = { ...open, [group]: !open[group] };
  for (const listener of listeners) listener();
  void SecureStore.setItemAsync(STORAGE_KEY, JSON.stringify(current)).catch(() => undefined);
}

export function useSidebarGroupsOpen(): SidebarGroupsOpen {
  return useSyncExternalStore(subscribe, read, read);
}

const COLLAPSED_PROJECTS_KEY = "upcomputer.chats-collapsed-projects.v1";
const projectListeners = new Set<() => void>();
let collapsedProjects: ReadonlySet<string> | null = null;

export function decodeCollapsedSidebarProjects(raw: string | null): ReadonlySet<string> {
  try {
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((entry): entry is string => typeof entry === "string"));
  } catch {
    return new Set();
  }
}

function readCollapsedProjects(): ReadonlySet<string> {
  if (collapsedProjects === null) {
    try {
      collapsedProjects = decodeCollapsedSidebarProjects(
        SecureStore.getItem(COLLAPSED_PROJECTS_KEY),
      );
    } catch {
      collapsedProjects = new Set();
    }
  }
  return collapsedProjects;
}

function subscribeCollapsedProjects(listener: () => void) {
  projectListeners.add(listener);
  return () => {
    projectListeners.delete(listener);
  };
}

/** Projects start expanded by default; toggling adds/removes the project key from the collapsed set. */
export function toggleSidebarProject(projectKey: string) {
  const next = new Set(readCollapsedProjects());
  if (!next.delete(projectKey)) next.add(projectKey);
  collapsedProjects = next;
  for (const listener of projectListeners) listener();
  void SecureStore.setItemAsync(COLLAPSED_PROJECTS_KEY, JSON.stringify([...next])).catch(
    () => undefined,
  );
}

export function useCollapsedSidebarProjects(): ReadonlySet<string> {
  return useSyncExternalStore(
    subscribeCollapsedProjects,
    readCollapsedProjects,
    readCollapsedProjects,
  );
}
