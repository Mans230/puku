import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";

import { scopedProjectKey } from "../../../lib/scopedEntities";
import type { ShownBot } from "../../bots/botState";
import { threadListRowsAreEqual, type ThreadListRowItem } from "../../threads/threadList";

/** The header of the Projects, Pinned or Threads group, as a row of the chats list. */
export interface SidebarGroupHeaderItem {
  readonly type: "sidebar-group";
  readonly key: string;
  readonly group: "projects" | "pinned" | "threads";
  readonly open: boolean;
  /** Shown under the open group when it has no rows. */
  readonly emptyHint: string | null;
}

/** A separate list item lets LegendList unmount offscreen characters, gestures and subscriptions. */
export interface SidebarBotItem extends ShownBot {
  readonly type: "sidebar-bot";
  readonly key: string;
  readonly selected: boolean;
  readonly canArchive: boolean;
  readonly computer: string | null;
}

/** A real project entry under Projects that expands inline to show its threads. */
export interface SidebarProjectEntry {
  readonly key: string;
  readonly label: string;
  readonly project: EnvironmentProject;
  readonly projectRefKeys: ReadonlySet<string>;
}

export interface SidebarProjectsSectionInput {
  readonly open: boolean;
  readonly projects: ReadonlyArray<SidebarProjectEntry>;
  readonly collapsedProjectKeys: ReadonlySet<string>;
  readonly showAllProjectKeys: ReadonlySet<string>;
  readonly selectedProjectKey: string | null;
  readonly searching: boolean;
  readonly emptyProjectsHint?: string | null;
  readonly previewLimit?: number;
}

export interface SidebarProjectFolderItem {
  readonly type: "sidebar-project";
  readonly key: string;
  readonly projectKey: string;
  readonly label: string;
  readonly project: EnvironmentProject;
  readonly expanded: boolean;
  readonly threadCount: number;
  readonly workingCount: number;
  readonly selected: boolean;
}

export interface SidebarProjectThreadItem {
  readonly type: "sidebar-project-thread";
  readonly key: string;
  readonly projectKey: string;
  readonly row: ThreadListRowItem;
}

export interface SidebarProjectEmptyItem {
  readonly type: "sidebar-project-empty";
  readonly key: string;
  readonly projectKey: string;
  readonly label: string;
  readonly project: EnvironmentProject;
}

export interface SidebarProjectMoreItem {
  readonly type: "sidebar-project-more";
  readonly key: string;
  readonly projectKey: string;
  readonly hiddenCount: number;
  readonly expanded: boolean;
}

export type SidebarListItem =
  | ThreadListRowItem
  | SidebarGroupHeaderItem
  | SidebarBotItem
  | SidebarProjectFolderItem
  | SidebarProjectThreadItem
  | SidebarProjectEmptyItem
  | SidebarProjectMoreItem;

const DEFAULT_PROJECT_THREAD_PREVIEW_COUNT = 4;

const isShelf = (item: ThreadListRowItem) =>
  item.type === "list-working-shelf" ||
  item.type === "list-snoozed-shelf" ||
  item.type === "list-settled-shelf";

const isSnoozedOrSettledShelf = (item: ThreadListRowItem) =>
  item.type === "list-snoozed-shelf" || item.type === "list-settled-shelf";

function rowScopedProjectKey(item: ThreadListRowItem): string | null {
  if (item.type === "list-thread") {
    return scopedProjectKey(item.item.thread.environmentId, item.item.thread.projectId);
  }
  if (item.type === "list-pending") {
    return scopedProjectKey(item.pendingTask.environmentId, item.pendingTask.projectId);
  }
  return null;
}

function isRowWorking(item: ThreadListRowItem): boolean {
  return item.type === "list-thread" && isThreadWorking(item.item.thread);
}

/**
 * Nests project threads inside expanded Projects and keeps standalone threads
 * in Threads; stays flat when searching or without `projectsConfig`.
 */
export function sidebarListItems(
  rows: ReadonlyArray<ThreadListRowItem>,
  open: { readonly pinned: boolean; readonly threads: boolean },
  emptyHint: string,
  bots: ReadonlyArray<SidebarBotItem> = [],
  projectsConfig?: SidebarProjectsSectionInput,
): ReadonlyArray<SidebarListItem> {
  const items = unsentDividerAfterDrafts(rows);

  if (!projectsConfig || projectsConfig.searching) {
    const shelvesAt = items.findIndex(isShelf);
    const active = shelvesAt < 0 ? items : items.slice(0, shelvesAt);
    const shelves = shelvesAt < 0 ? [] : items.slice(shelvesAt);
    const pinned = active.filter((item) => item.type === "list-thread" && item.item.pinned);
    const threads = active.filter((item) => !(item.type === "list-thread" && item.item.pinned));
    return [
      ...bots,
      ...(pinned.length > 0
        ? [
            {
              type: "sidebar-group",
              key: "group:pinned",
              group: "pinned",
              open: open.pinned,
              emptyHint: null,
            } as const,
            ...(open.pinned ? pinned : []),
          ]
        : []),
      {
        type: "sidebar-group",
        key: "group:threads",
        group: "threads",
        open: open.threads,
        emptyHint: items.length === 0 ? emptyHint : null,
      } as const,
      ...(open.threads ? threads : []),
      ...shelves,
    ];
  }

  // Separate active/working threads from snoozed/settled shelves so working project
  // threads stay visible right inside their project folders and standalone working
  // threads appear directly in Threads (never hidden behind a collapsed shelf).
  const lateShelfAt = items.findIndex(isSnoozedOrSettledShelf);
  const mainItems = (lateShelfAt < 0 ? items : items.slice(0, lateShelfAt)).filter(
    (item) => item.type !== "list-working-shelf",
  );
  const lateShelves = lateShelfAt < 0 ? [] : items.slice(lateShelfAt);

  const projectByRefKey = new Map<string, SidebarProjectEntry>();
  for (const project of projectsConfig.projects) {
    for (const refKey of project.projectRefKeys) {
      projectByRefKey.set(refKey, project);
    }
  }

  const threadsByProjectKey = new Map<string, ThreadListRowItem[]>();
  const standaloneRows: ThreadListRowItem[] = [];
  for (const row of mainItems) {
    const refKey = rowScopedProjectKey(row);
    const owner = refKey === null ? undefined : projectByRefKey.get(refKey);
    if (owner !== undefined) {
      const bucket = threadsByProjectKey.get(owner.key);
      if (bucket) bucket.push(row);
      else threadsByProjectKey.set(owner.key, [row]);
    } else {
      standaloneRows.push(row);
    }
  }

  const previewLimit = projectsConfig.previewLimit ?? DEFAULT_PROJECT_THREAD_PREVIEW_COUNT;
  const visibleProjects =
    projectsConfig.selectedProjectKey === null
      ? projectsConfig.projects
      : projectsConfig.projects.filter(
          (entry) => entry.key === projectsConfig.selectedProjectKey,
        );

  const projectSectionItems: SidebarListItem[] = [
    {
      type: "sidebar-group",
      key: "group:projects",
      group: "projects",
      open: projectsConfig.open,
      emptyHint:
        visibleProjects.length === 0 ? (projectsConfig.emptyProjectsHint ?? null) : null,
    },
  ];

  if (projectsConfig.open) {
    for (const entry of visibleProjects) {
      const projectRows = threadsByProjectKey.get(entry.key) ?? [];
      const expanded = !projectsConfig.collapsedProjectKeys.has(entry.key);
      const workingCount = projectRows.filter(isRowWorking).length;
      projectSectionItems.push({
        type: "sidebar-project",
        key: `sidebar-project:${entry.key}`,
        projectKey: entry.key,
        label: entry.label,
        project: entry.project,
        expanded,
        threadCount: projectRows.length,
        workingCount,
        selected: projectsConfig.selectedProjectKey === entry.key,
      });
      if (!expanded) continue;
      if (projectRows.length === 0) {
        projectSectionItems.push({
          type: "sidebar-project-empty",
          key: `sidebar-project-empty:${entry.key}`,
          projectKey: entry.key,
          label: entry.label,
          project: entry.project,
        });
        continue;
      }
      const showAll = projectsConfig.showAllProjectKeys.has(entry.key);
      const visibleRows = showAll ? projectRows : projectRows.slice(0, previewLimit);
      for (const row of visibleRows) {
        projectSectionItems.push({
          type: "sidebar-project-thread",
          key: `sidebar-project-thread:${entry.key}:${row.key}`,
          projectKey: entry.key,
          row,
        });
      }
      if (projectRows.length > previewLimit) {
        projectSectionItems.push({
          type: "sidebar-project-more",
          key: `sidebar-project-more:${entry.key}`,
          projectKey: entry.key,
          hiddenCount: projectRows.length - previewLimit,
          expanded: showAll,
        });
      }
    }
  }

  const standalonePinned = standaloneRows.filter(
    (item) => item.type === "list-thread" && item.item.pinned,
  );
  const standaloneThreads = standaloneRows.filter(
    (item) => !(item.type === "list-thread" && item.item.pinned),
  );

  return [
    ...bots,
    ...projectSectionItems,
    ...(standalonePinned.length > 0
      ? [
          {
            type: "sidebar-group",
            key: "group:pinned",
            group: "pinned",
            open: open.pinned,
            emptyHint: null,
          } as const,
          ...(open.pinned ? standalonePinned : []),
        ]
      : []),
    {
      type: "sidebar-group",
      key: "group:threads",
      group: "threads",
      open: open.threads,
      emptyHint:
        standaloneRows.length === 0 && lateShelves.length === 0 ? emptyHint : null,
    } as const,
    ...(open.threads ? standaloneThreads : []),
    ...lateShelves,
  ];
}

/**
 * Draft rows here are plain thread rows without the "Unsent" divider, and drafts sort before
 * queued sends, so the divider the first pending row carries moves to the first queued send.
 */
function unsentDividerAfterDrafts(
  items: ReadonlyArray<ThreadListRowItem>,
): ReadonlyArray<ThreadListRowItem> {
  const queuedAt = items.findIndex(
    (item) => item.type === "list-pending" && item.pendingTask.kind !== "draft",
  );
  const queued = items[queuedAt];
  const previous = items[queuedAt - 1];
  if (
    queued?.type !== "list-pending" ||
    queued.showPendingDivider ||
    previous?.type !== "list-pending" ||
    previous.pendingTask.kind !== "draft"
  ) {
    return items;
  }
  return items.map((item, index) =>
    index === queuedAt ? { ...queued, showPendingDivider: true } : item,
  );
}

export function sidebarListItemsAreEqual(previous: SidebarListItem, item: SidebarListItem) {
  if (item.type === "sidebar-bot" || previous.type === "sidebar-bot") {
    return (
      item.type === "sidebar-bot" &&
      previous.type === "sidebar-bot" &&
      previous.key === item.key &&
      previous.bot === item.bot &&
      previous.canArchive === item.canArchive &&
      previous.computer === item.computer &&
      previous.selected === item.selected
    );
  }
  if (item.type === "sidebar-group" || previous.type === "sidebar-group") {
    return (
      item.type === "sidebar-group" &&
      previous.type === "sidebar-group" &&
      previous.key === item.key &&
      previous.open === item.open &&
      previous.emptyHint === item.emptyHint
    );
  }
  if (item.type === "sidebar-project" || previous.type === "sidebar-project") {
    return (
      item.type === "sidebar-project" &&
      previous.type === "sidebar-project" &&
      previous.key === item.key &&
      previous.label === item.label &&
      previous.project === item.project &&
      previous.expanded === item.expanded &&
      previous.threadCount === item.threadCount &&
      previous.workingCount === item.workingCount &&
      previous.selected === item.selected
    );
  }
  if (item.type === "sidebar-project-thread" || previous.type === "sidebar-project-thread") {
    return (
      item.type === "sidebar-project-thread" &&
      previous.type === "sidebar-project-thread" &&
      previous.key === item.key &&
      previous.projectKey === item.projectKey &&
      threadListRowsAreEqual(previous.row, item.row)
    );
  }
  if (item.type === "sidebar-project-empty" || previous.type === "sidebar-project-empty") {
    return (
      item.type === "sidebar-project-empty" &&
      previous.type === "sidebar-project-empty" &&
      previous.key === item.key &&
      previous.label === item.label &&
      previous.project === item.project
    );
  }
  if (item.type === "sidebar-project-more" || previous.type === "sidebar-project-more") {
    return (
      item.type === "sidebar-project-more" &&
      previous.type === "sidebar-project-more" &&
      previous.key === item.key &&
      previous.hiddenCount === item.hiddenCount &&
      previous.expanded === item.expanded
    );
  }
  return threadListRowsAreEqual(previous, item);
}

/** As on the desktop: three projects, the picked one taking the last place, then More. */
const SIDEBAR_PROJECT_PREVIEW_COUNT = 3;

/** The projects the Projects group lists before its More row. */
export function previewProjects<T extends { readonly key: string }>(
  projects: ReadonlyArray<T>,
  selectedKey: string | null,
): ReadonlyArray<T> {
  const first = projects.slice(0, SIDEBAR_PROJECT_PREVIEW_COUNT);
  const picked = projects.find((project) => project.key === selectedKey);
  if (!picked || first.includes(picked)) return first;
  return [...first.slice(0, SIDEBAR_PROJECT_PREVIEW_COUNT - 1), picked];
}
