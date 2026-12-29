import { describe, expect, it } from "vite-plus/test";

import type { ThreadListRowItem } from "../../threads/threadList";
import { isSimpleActiveInsertion } from "../../threads/thread-list-scroll-anchor";
import {
  previewProjects,
  sidebarListItems,
  sidebarListItemsAreEqual,
  type SidebarBotItem,
} from "./sidebarListItems";

const thread = (key: string, pinned = false) =>
  ({
    type: "list-thread",
    key,
    item: { pinned, variant: "card", snoozed: false },
  }) as unknown as ThreadListRowItem;
const shelf = { type: "list-snoozed-shelf", key: "list-snoozed-shelf" } as ThreadListRowItem;
const keys = (items: ReadonlyArray<{ readonly key: string }>) => items.map((item) => item.key);

describe("chats sidebar list", () => {
  it("virtualizes each bot above Pinned, with stable cells and live selection and access", () => {
    const bots = Array.from(
      { length: 128 },
      (_, index) =>
        ({
          type: "sidebar-bot",
          key: `sidebar-bot:computer:${index}`,
          bot: { threadId: String(index) },
          environmentId: "computer",
          selected: false,
          canArchive: true,
          computer: null,
        }) as unknown as SidebarBotItem,
    );
    const open = { pinned: true, threads: true };
    const rows = [thread("p", true), thread("a"), shelf];
    const list = sidebarListItems(rows, open, "", bots);
    expect(keys(list).slice(126)).toEqual([
      "sidebar-bot:computer:126",
      "sidebar-bot:computer:127",
      "group:pinned",
      "p",
      "group:threads",
      "a",
      "list-snoozed-shelf",
    ]);
    const first = bots[0]!;
    expect(sidebarListItemsAreEqual(first, { ...first })).toBe(true);
    expect(sidebarListItemsAreEqual(first, { ...first, selected: true })).toBe(false);
    expect(sidebarListItemsAreEqual(first, { ...first, canArchive: false })).toBe(false);
    expect(sidebarListItemsAreEqual(first, { ...first, computer: "Work" })).toBe(false);
    expect(sidebarListItemsAreEqual(first, { ...first, bot: { ...first.bot } })).toBe(false);
    expect(sidebarListItemsAreEqual(first, rows[0]!)).toBe(false);
    expect(sidebarListItemsAreEqual(rows[0]!, first)).toBe(false);
    const inserted = sidebarListItems([thread("new"), ...rows], open, "", bots);
    expect(isSimpleActiveInsertion(list, inserted)).toBe(true);
    expect(isSimpleActiveInsertion(sidebarListItems(rows, open, ""), list)).toBe(false);
    expect(keys(sidebarListItems([], open, "Empty", bots))).toHaveLength(129);
  });

  it("heads pinned threads with Pinned and the rest with Threads, before the shelves", () => {
    const items = [thread("a", true), thread("b"), shelf, thread("snoozed")];
    expect(
      keys(sidebarListItems(items, { pinned: true, threads: true }, "No threads yet")),
    ).toEqual(["group:pinned", "a", "group:threads", "b", "list-snoozed-shelf", "snoozed"]);
  });

  it("keeps a closed group's header, and shows Pinned only with a pinned thread", () => {
    const items = [thread("a", true), thread("b")];
    expect(
      keys(sidebarListItems(items, { pinned: false, threads: false }, "No threads yet")),
    ).toEqual(["group:pinned", "group:threads"]);
    expect(
      keys(sidebarListItems([thread("b")], { pinned: true, threads: true }, "No threads yet")),
    ).toEqual(["group:threads", "b"]);
  });

  it("gives the Threads group its empty hint only when no group or shelf has a thread", () => {
    const threadsGroup = (items: ReadonlyArray<ThreadListRowItem>) =>
      sidebarListItems(items, { pinned: true, threads: true }, "No threads yet").find(
        (item) => item.key === "group:threads",
      );
    expect(threadsGroup([])).toMatchObject({ emptyHint: "No threads yet" });
    expect(threadsGroup([thread("a", true)])).toMatchObject({ emptyHint: null });
    expect(threadsGroup([shelf, thread("snoozed")])).toMatchObject({ emptyHint: null });
  });

  it("gives the Unsent divider to the first queued send after the drafts", () => {
    const pending = (key: string, kind: "draft" | "pending", showPendingDivider: boolean) =>
      ({
        type: "list-pending",
        key,
        pendingTask: { kind },
        showPendingDivider,
      }) as unknown as ThreadListRowItem;
    const dividers = (items: ReadonlyArray<ThreadListRowItem>) =>
      sidebarListItems(items, { pinned: true, threads: true }, "No threads yet").flatMap((item) =>
        item.type === "list-pending" ? [[item.key, item.showPendingDivider]] : [],
      );
    expect(
      dividers([
        pending("draft", "draft", true),
        pending("queued-1", "pending", false),
        pending("queued-2", "pending", false),
        thread("a"),
      ]),
    ).toEqual([
      ["draft", true],
      ["queued-1", true],
      ["queued-2", false],
    ]);
    expect(dividers([pending("queued", "pending", true), thread("a")])).toEqual([["queued", true]]);
  });

  it("lists three projects, the picked one taking the last place", () => {
    const projects = ["a", "b", "c", "d", "e"].map((key) => ({ key }));
    expect(keys(previewProjects(projects, null))).toEqual(["a", "b", "c"]);
    expect(keys(previewProjects(projects, "b"))).toEqual(["a", "b", "c"]);
    expect(keys(previewProjects(projects, "e"))).toEqual(["a", "b", "e"]);
  });

  it("nests project threads inside expanded Projects and keeps standalone threads in Threads", () => {
    const threadInProject = (key: string, environmentId: string, projectId: string) =>
      ({
        type: "list-thread",
        key,
        item: {
          pinned: false,
          variant: "card",
          snoozed: false,
          thread: { environmentId, projectId },
        },
      }) as unknown as ThreadListRowItem;
    const pukuProject = { id: "puku", environmentId: "env1", title: "Puku" } as never;
    const emptyProject = { id: "docs", environmentId: "env1", title: "Docs" } as never;
    const rows = [
      threadInProject("t-puku-1", "env1", "puku"),
      threadInProject("t-puku-2", "env1", "puku"),
      threadInProject("t-solo-1", "env1", "scratch"),
    ];
    const list = sidebarListItems(
      rows,
      { pinned: true, threads: true },
      "No standalone threads yet",
      [],
      {
        open: true,
        projects: [
          {
            key: "repo:puku",
            label: "Puku",
            project: pukuProject,
            projectRefKeys: new Set(["env1:puku"]),
          },
          {
            key: "repo:docs",
            label: "Docs",
            project: emptyProject,
            projectRefKeys: new Set(["env1:docs"]),
          },
        ],
        collapsedProjectKeys: new Set(),
        showAllProjectKeys: new Set(),
        selectedProjectKey: null,
        searching: false,
      },
    );
    expect(keys(list)).toEqual([
      "group:projects",
      "sidebar-project:repo:puku",
      "sidebar-project-thread:repo:puku:t-puku-1",
      "sidebar-project-thread:repo:puku:t-puku-2",
      "sidebar-project:repo:docs",
      "sidebar-project-empty:repo:docs",
      "group:threads",
      "t-solo-1",
    ]);

    const collapsed = sidebarListItems(
      rows,
      { pinned: true, threads: true },
      "No standalone threads yet",
      [],
      {
        open: true,
        projects: [
          {
            key: "repo:puku",
            label: "Puku",
            project: pukuProject,
            projectRefKeys: new Set(["env1:puku"]),
          },
        ],
        collapsedProjectKeys: new Set(["repo:puku"]),
        showAllProjectKeys: new Set(),
        selectedProjectKey: null,
        searching: false,
      },
    );
    expect(keys(collapsed)).toEqual([
      "group:projects",
      "sidebar-project:repo:puku",
      "group:threads",
      "t-solo-1",
    ]);

    const searching = sidebarListItems(rows, { pinned: true, threads: true }, "No results", [], {
      open: true,
      projects: [
        {
          key: "repo:puku",
          label: "Puku",
          project: pukuProject,
          projectRefKeys: new Set(["env1:puku"]),
        },
      ],
      collapsedProjectKeys: new Set(["repo:puku"]),
      showAllProjectKeys: new Set(),
      selectedProjectKey: null,
      searching: true,
    });
    expect(keys(searching)).toEqual(["group:threads", "t-puku-1", "t-puku-2", "t-solo-1"]);
  });
});
