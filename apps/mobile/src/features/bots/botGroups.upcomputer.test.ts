import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import {
  BotGroup,
  BotGroupWriteInput,
  defaultBotAppearance,
  defaultBotGroupSettings,
  TaskAgentId,
  validGroupFolders,
  type Bot,
  type TaskChange,
} from "@t3tools/tasks-contracts/v1";
import { botMentionTarget } from "@t3tools/tasks-client/bots/mentionTarget";
import { createGroupLists, sameGroup, shownGroups } from "@t3tools/tasks-client/bots/groupList";
import { themeColorContrastRatio } from "@t3tools/shared/mobileTheme";
import * as Schema from "effect/Schema";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  currentMembers,
  groupEntryContent,
  groupFeedUnfinished,
  groupWriteInput,
  mergeGroupEdits,
  mergeGroupSettings,
  projectBots,
  toggleMember,
} from "./botGroups";
import { botColor, botNameColor } from "./botPresentation";
import { botColors } from "./character/catalog";

const decodeGroup = Schema.decodeUnknownSync(BotGroupWriteInput);
const projectId = ProjectId.make("app");
const other = ProjectId.make("other");
const alice = TaskAgentId.make("alice");
const bob = TaskAgentId.make("bob");
const charlie = TaskAgentId.make("charlie");
const now = "2026-12-01T09:00:00.000Z";
const group = Schema.decodeSync(BotGroup)({
  id: "team",
  name: "Team",
  description: "",
  projectId,
  memberIds: [alice, bob],
  presidentId: alice,
  createdAt: now,
  updatedAt: now,
});
const bot = (id: TaskAgentId, project = projectId, archived = false, enabled = true) =>
  ({ projectId: project, agent: { id, enabled, archivedAt: archived ? now : null } }) as Bot;

describe("bot groups on mobile", () => {
  it("opens the member's group session, not its own chat, for a request or a failed reply", () => {
    const ownChat = ThreadId.make("alice-chat");
    const session = ThreadId.make("alice-in-team");
    const target = (
      step: "sent" | "request" | "reply",
      outcome: "updated" | "completed" | "failed",
    ) =>
      botMentionTarget(
        { kind: "bot_mention", agentId: alice, name: "Alice", botThreadId: session, step },
        outcome,
        ownChat,
      );
    expect(target("request", "updated")).toBe(session);
    expect(target("reply", "failed")).toBe(session);
    expect(target("reply", "completed")).toBe(ownChat);
  });

  it("hydrates a new group's header before navigating even with an older read in flight", async () => {
    const id = EnvironmentId.make("app");
    const room = ThreadId.make("bot-group:room");
    const request = Promise.withResolvers<readonly BotGroup[]>();
    const groups = vi
      .fn()
      .mockReturnValueOnce(request.promise)
      .mockResolvedValue([{ ...group, threadId: room }]);
    const directory = createGroupLists(() => ({
      tasks: { subscribe: () => () => {} },
      bots: { groups },
    }));
    const stop = directory.subscribe(id, () => {});
    await Promise.resolve();
    directory.opened(id, group, room);
    expect(directory.read(id).groups?.[0]?.threadId).toBe(room);
    request.resolve([group]);
    await request.promise;
    expect(directory.read(id).groups?.[0]?.threadId).toBe(room);
    expect(groups).toHaveBeenCalledTimes(2);
    stop();
    expect(directory.read(id).groups).toBeUndefined();
  });

  it("recognizes edits before closing Info or changing conversations", () => {
    const draft = { ...group, memberIds: [bob, alice], settings: defaultBotGroupSettings };
    expect(sameGroup(group, draft)).toBe(true);
    expect(sameGroup(group, { ...draft, presidentId: bob })).toBe(false);
    expect(
      sameGroup(group, { ...draft, settings: { ...draft.settings, instructions: "Review" } }),
    ).toBe(false);
    expect(sameGroup(group, { ...draft, settings: { ...draft.settings, folders: ["app"] } })).toBe(
      false,
    );
    expect(
      sameGroup(undefined, { name: "", description: "", memberIds: [], presidentId: null }),
    ).toBe(true);
    expect(sameGroup(undefined, draft)).toBe(false);
  });

  it("validates project folders the same way on the phone and the server", () => {
    expect(validGroupFolders(["app/src", "docs\\guides"])).toBe(true);
    for (const path of [
      "/tmp",
      "C:\\work",
      "../other",
      "app/../other",
      "app\nother",
      "a".repeat(501),
    ]) {
      expect(validGroupFolders([path])).toBe(false);
    }
    expect(validGroupFolders(Array.from({ length: 13 }, (_, index) => String(index)))).toBe(false);
  });

  it("reads on focus, follows agent changes and resyncs, and cancels pending reads on blur", async () => {
    const refresh = vi.fn();
    const unsubscribe = vi.fn();
    let emit: (change: TaskChange) => void = () => {};
    const id = EnvironmentId.make("app");
    const directory = createGroupLists(() => ({
      tasks: {
        subscribe(listener) {
          emit = listener;
          return unsubscribe;
        },
      },
      bots: {
        groups: async () => {
          refresh();
          return [group];
        },
      },
    }));
    const watch = () => directory.subscribe(id, () => {});
    const change: TaskChange = {
      kind: "changed",
      sequence: 1,
      taskIds: [],
      rootThreadIds: [],
      listChanged: true,
      runsChanged: false,
    };
    const blur = watch();
    await Promise.resolve();
    expect(refresh).toHaveBeenCalledTimes(1);
    emit(change);
    await Promise.resolve();
    expect(refresh).toHaveBeenCalledTimes(1);
    emit({ ...change, agentsChanged: true });
    await Promise.resolve();
    expect(refresh).toHaveBeenCalledTimes(2);
    emit({ ...change, kind: "sync" });
    await Promise.resolve();
    expect(refresh).toHaveBeenCalledTimes(3);
    emit({ ...change, agentsChanged: true });
    blur();
    await Promise.resolve();
    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(refresh).toHaveBeenCalledTimes(3);
    const stop = watch();
    emit({ ...change, kind: "sync" });
    await Promise.resolve();
    expect(refresh).toHaveBeenCalledTimes(4);
    stop();
  });

  it("keeps the saved group id and validates the name, members and presidency", () => {
    const input = {
      id: group.id,
      projectId,
      name: "  Review  ",
      description: "  Plan  ",
      memberIds: [alice],
      presidentId: alice,
    };
    expect(decodeGroup(groupWriteInput(input))).toEqual({
      ...input,
      expectedUpdatedAt: null,
      name: "Review",
      description: "Plan",
    });
    expect(groupWriteInput(input, group)?.expectedUpdatedAt).toBe(group.updatedAt);
    expect(groupWriteInput({ ...input, name: "  " })).toBeNull();
    expect(groupWriteInput({ ...input, name: "a".repeat(101) })).toBeNull();
    expect(groupWriteInput({ ...input, memberIds: [], presidentId: null })).toBeNull();
    expect(groupWriteInput({ ...input, memberIds: [alice, alice] })).toBeNull();
    expect(groupWriteInput({ ...input, presidentId: bob })).toBeNull();
    expect(groupWriteInput({ ...input, presidentId: null })?.presidentId).toBeNull();
  });

  it("only offers active bots in the project's optional group", () => {
    const bots = [
      bot(alice),
      bot(bob, projectId, true),
      bot(charlie),
      bot(bob, other),
      bot(bob, projectId, false, false),
    ];
    expect(projectBots(bots, projectId)).toEqual([bots[0], bots[2]]);
    expect(projectBots(bots, projectId, group)).toEqual([bots[0]]);
    expect(projectBots(bots, other, group)).toEqual([]);
    expect(shownGroups([group], (id) => id, "BoB")).toEqual([group]);
    expect(shownGroups([group], (id) => id, "other")).toEqual([]);
  });

  it("keeps Markdown in the group's workspace and opens the chat for failures and input requests", () => {
    const environmentId = EnvironmentId.make("desktop");
    const entry = {
      kind: "message",
      threadId: ThreadId.make("chat-bob"),
      text: "**See** [report](./report.md)",
    } as const;
    for (const status of ["needs-input", "failed"] as const) {
      expect(groupEntryContent({ ...entry, status }, environmentId, "/project")).toEqual({
        status,
        output: { markdown: entry.text, environmentId, cwd: "/project" },
        chatThreadId: entry.threadId,
      });
    }
    expect(
      groupEntryContent({ ...entry, kind: "reply", status: "failed" }, environmentId, null),
    ).toMatchObject({ status: "done", chatThreadId: null });
  });

  it("keeps an archived president of the saved group and clears a removed one", () => {
    const removed = toggleMember(group, alice);
    expect(removed).toEqual({ memberIds: [bob], presidentId: null });
    expect(toggleMember(removed, alice)).toEqual({ memberIds: [bob, alice], presidentId: null });
    expect(currentMembers(group, [bot(bob)])).toEqual(removed);
    const active = projectBots([
      bot(alice, projectId, true),
      bot(bob),
      bot(charlie, projectId, false, false),
    ]);
    expect(currentMembers(toggleMember(group, charlie), active, group)).toEqual({
      memberIds: [alice, bob],
      presidentId: alice,
    });
    expect(currentMembers(group, [], group).memberIds).toEqual([alice, bob]);
    expect(currentMembers(removed, active, group)).toEqual(removed);
    expect(currentMembers(group, [])).toEqual({ memberIds: [], presidentId: null });
    expect(toggleMember(group, bob)).toEqual({ memberIds: [alice], presidentId: alice });
  });

  it("keeps local edits without dropping another client's newly added member or reviving its removed one", () => {
    const latest = {
      ...group,
      name: "Renamed",
      memberIds: [alice, charlie],
      presidentId: charlie,
      updatedAt: "2026-12-01T10:00:00.000Z",
    };
    const merged = mergeGroupEdits(group, { ...group, description: "Local changes" }, latest);
    expect(merged).toEqual({
      name: "Renamed",
      description: "Local changes",
      memberIds: [alice, charlie],
      presidentId: charlie,
    });
    expect(groupWriteInput({ ...merged, id: group.id, projectId }, latest)?.expectedUpdatedAt).toBe(
      latest.updatedAt,
    );
  });

  it("preserves remote settings while editing the goal", () => {
    const current = { ...defaultBotGroupSettings, maxConcurrent: 3, folders: ["app"] };
    const merged = mergeGroupSettings(
      undefined,
      { ...defaultBotGroupSettings, instructions: "Review" },
      current,
    );
    expect(merged).toEqual({ ...current, instructions: "Review" });
    expect(groupWriteInput({ ...group, settings: { ...merged, maxConcurrent: 0 } })).toBeNull();
  });

  it("keeps a full group editable without exceeding 32 members", () => {
    const memberIds = Array.from({ length: 32 }, (_, i) => TaskAgentId.make(String(i)));
    const full = { memberIds, presidentId: null };
    expect(toggleMember(full, alice)).toEqual(full);
    expect(toggleMember(full, memberIds[0]!).memberIds).toHaveLength(31);
  });

  it("follows a waiting member even when the president has already replied", () => {
    const reply = { kind: "reply", status: "working" } as const;
    expect(groupFeedUnfinished([{ kind: "message", status: "needs-input" }, reply])).toBe(true);
    expect(groupFeedUnfinished([{ kind: "brief", status: "failed" }, reply])).toBe(false);
  });
});

it("keeps every bot's name readable as small text in light and dark mode", () => {
  for (const { fill, id } of botColors) {
    expect(
      botColor({ ...bot(alice), appearance: { ...defaultBotAppearance(alice), color: id } }),
    ).toBe(fill);
    expect(themeColorContrastRatio(botNameColor(fill, "light"), "#ebebf0")).toBeGreaterThanOrEqual(
      4.5,
    );
    expect(themeColorContrastRatio(botNameColor(fill, "dark"), "#2c2c2e")).toBeGreaterThanOrEqual(
      4.5,
    );
  }
});
