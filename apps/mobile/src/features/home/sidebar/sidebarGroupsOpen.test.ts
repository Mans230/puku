import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("expo-secure-store", () => ({}));

import {
  DEFAULT_SIDEBAR_GROUPS_OPEN,
  decodeCollapsedSidebarProjects,
  decodeSidebarGroupsOpen,
} from "./sidebarGroupsOpen";

describe("sidebar groups open state", () => {
  it("opens Projects and Threads by default and falls back per group", () => {
    expect(DEFAULT_SIDEBAR_GROUPS_OPEN.projects).toBe(true);
    expect(DEFAULT_SIDEBAR_GROUPS_OPEN.threads).toBe(true);
    expect(decodeSidebarGroupsOpen(null)).toEqual(DEFAULT_SIDEBAR_GROUPS_OPEN);
    expect(decodeSidebarGroupsOpen("not json")).toEqual(DEFAULT_SIDEBAR_GROUPS_OPEN);
    expect(decodeSidebarGroupsOpen('{"projects":false,"bots":"yes"}')).toEqual({
      ...DEFAULT_SIDEBAR_GROUPS_OPEN,
      projects: false,
    });
  });

  it("decodes collapsed project keys safely with all projects expanded by default", () => {
    expect([...decodeCollapsedSidebarProjects(null)]).toEqual([]);
    expect([...decodeCollapsedSidebarProjects("invalid")]).toEqual([]);
    expect([...decodeCollapsedSidebarProjects('["proj-a", 42, "proj-b"]')] ).toEqual([
      "proj-a",
      "proj-b",
    ]);
  });
});
