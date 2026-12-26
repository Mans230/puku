import { EnvironmentId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts";
import {
  BotGroup,
  BotGroupWriteInput,
  BotMessageInput,
  BotCoordinateInput,
  TaskAgentId,
  type Bot,
  type TaskChange,
} from "@t3tools/tasks-contracts/v1";
import * as Schema from "effect/Schema";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  createBotDispatch,
  currentMembers,
  groupChatDetails,
  groupEntryContent,
  groupFeedUnfinished,
  groupWriteInput,
  mergeGroupEdits,
  messageParticipants,
  projectBots,
  toggleMember,
  watchGroupChanges,
} from "./botGroups";

const decodeMessage = Schema.decodeSync(BotMessageInput);
const decodeBrief = Schema.decodeSync(BotCoordinateInput);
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
  it("reads on focus, follows agent changes and resyncs, and cancels pending reads on blur", async () => {
    const refresh = vi.fn();
    const unsubscribe = vi.fn();
    let emit: (change: TaskChange) => void = () => {};
    const watch = () =>
      watchGroupChanges(
        {
          subscribe: (listener) => {
            emit = listener;
            return unsubscribe;
          },
        },
        refresh,
      );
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
    expect(groupChatDetails(group, bots, true).forms).toEqual([{ kind: "edit", group }]);
    const active = [bot(alice), bot(bob)];
    expect(groupChatDetails(group, active, true).forms).toEqual([
      { kind: "message", group },
      { kind: "edit", group },
    ]);
    expect(groupChatDetails(group, active, false).forms).toEqual([]);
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

  it("keeps the bot whose menu was opened as sender and never defaults to a different bot if it disappeared", () => {
    const bots = [bot(alice), bot(bob)];
    expect(messageParticipants(bots, bob)).toEqual({
      sender: bots[1],
      recipients: [bots[0]],
      recipient: bots[0],
    });
    expect(messageParticipants(bots, charlie).sender).toBeUndefined();
    expect(messageParticipants(bots, bob, bob).recipient).toBeUndefined();
  });

  it("keeps a full group editable without exceeding 32 members", () => {
    const memberIds = Array.from({ length: 32 }, (_, i) => TaskAgentId.make(String(i)));
    const full = { memberIds, presidentId: null };
    expect(toggleMember(full, alice)).toEqual(full);
    expect(toggleMember(full, memberIds[0]!).memberIds).toHaveLength(31);
  });

  it("reuses the request after a timeout, changes it on edits and returns the chat", async () => {
    const result = { threadId: ThreadId.make("chat-alice"), messageId: MessageId.make("message") };
    const sendMessage = vi
      .fn(async (_input: BotMessageInput) => result)
      .mockRejectedValueOnce(new Error("timeout"));
    const coordinate = vi
      .fn(async (_input: BotCoordinateInput) => result)
      .mockRejectedValueOnce(new Error("timeout"));
    const client = { sendMessage, coordinate };
    let id = 0;
    const dispatch = createBotDispatch(() => String(++id));
    const message = { senderId: alice, recipientId: bob, text: "Review" };
    await expect(dispatch(client, message)).rejects.toThrow("timeout");
    expect(await dispatch(client, message)).toEqual(result);
    expect(sendMessage.mock.calls[0]).toEqual(sendMessage.mock.calls[1]);
    expect(sendMessage.mock.calls[1]?.[0]).toEqual(
      decodeMessage({
        senderId: alice,
        recipientId: bob,
        text: "Review",
        requestId: "1",
      }),
    );
    await dispatch(client, { ...message, groupId: group.id });
    expect(sendMessage.mock.calls[2]?.[0]).toMatchObject({ groupId: group.id, requestId: "2" });
    await dispatch(client, { ...message, groupId: group.id, text: "Review again" });
    expect(sendMessage.mock.calls[3]?.[0]).toMatchObject({ text: "Review again", requestId: "3" });
    const brief = { groupId: group.id, text: "Plan" };
    await expect(dispatch(client, brief)).rejects.toThrow("timeout");
    await dispatch(client, brief);
    expect(coordinate.mock.calls[0]).toEqual(coordinate.mock.calls[1]);
    expect(coordinate).toHaveBeenCalledWith(
      decodeBrief({
        groupId: group.id,
        text: "Plan",
        requestId: "4",
      }),
    );
    await dispatch(client, brief);
    expect(coordinate.mock.calls[2]?.[0].requestId).toBe("5");
  });

  it("follows a waiting member even when the president has already replied", () => {
    const reply = { kind: "reply", status: "working" } as const;
    expect(groupFeedUnfinished([{ kind: "message", status: "needs-input" }, reply])).toBe(true);
    expect(groupFeedUnfinished([{ kind: "brief", status: "failed" }, reply])).toBe(false);
  });
});
