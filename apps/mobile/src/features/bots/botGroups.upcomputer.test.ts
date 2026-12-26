import { MessageId, ProjectId, ThreadId } from "@t3tools/contracts";
import { BotGroup, BotMessageInput, BotCoordinateInput, TaskAgentId, type Bot } from "@t3tools/tasks-contracts/v1";
import * as Schema from "effect/Schema";
import { describe, expect, it, vi } from "vite-plus/test";

import { createBotDispatch, currentMembers, projectBots, toggleMember } from "./botGroups";

const projectId = ProjectId.make("app");
const other = ProjectId.make("other");
const alice = TaskAgentId.make("alice");
const bob = TaskAgentId.make("bob");
const charlie = TaskAgentId.make("charlie");
const now = "2026-12-01T09:00:00.000Z";
const group = Schema.decodeSync(BotGroup)({
  id: "team", name: "Team", description: "", projectId,
  memberIds: [alice, bob], presidentId: alice, createdAt: now, updatedAt: now,
});
const bot = (id: TaskAgentId, project = projectId, archived = false) =>
  ({ projectId: project, agent: { id, archivedAt: archived ? now : null } }) as Bot;

describe("bot groups on mobile", () => {
  it("only offers active bots in the project's optional group", () => {
    const bots = [bot(alice), bot(bob, projectId, true), bot(charlie), bot(bob, other)];
    expect(projectBots(bots, projectId)).toEqual([bots[0], bots[2]]);
    expect(projectBots(bots, projectId, group)).toEqual([bots[0]]);
    expect(projectBots(bots, other, group)).toEqual([]);
  });

  it("clears the presidency when its member is removed, archived or moved", () => {
    const removed = toggleMember(group, alice);
    expect(removed).toEqual({ memberIds: [bob], presidentId: null });
    expect(toggleMember(removed, alice)).toEqual({ memberIds: [bob, alice], presidentId: null });
    expect(currentMembers(group, [bot(bob)])).toEqual(removed);
    expect(currentMembers(group, [])).toEqual({ memberIds: [], presidentId: null });
    expect(toggleMember(group, bob)).toEqual({ memberIds: [alice], presidentId: alice });
  });

  it("keeps a full group editable without exceeding 32 members", () => {
    const memberIds = Array.from({ length: 32 }, (_, i) => TaskAgentId.make(String(i)));
    const full = { memberIds, presidentId: null };
    expect(toggleMember(full, alice)).toEqual(full);
    expect(toggleMember(full, memberIds[0]!).memberIds).toHaveLength(31);
  });

  it("reuses the request after a timeout, changes it on edits and opens the returned thread", async () => {
    const result = { threadId: ThreadId.make("chat-alice"), messageId: MessageId.make("message") };
    const sendMessage = vi.fn(async (_input: BotMessageInput) => result).mockRejectedValueOnce(new Error("timeout"));
    const coordinate = vi.fn(async (_input: BotCoordinateInput) => result);
    const client = { sendMessage, coordinate };
    let id = 0;
    const dispatch = createBotDispatch(() => String(++id));
    const message = { kind: "message", senderId: alice, recipientId: bob, text: "Review" } as const;
    await expect(dispatch(client, message)).rejects.toThrow("timeout");
    expect(await dispatch(client, message)).toEqual(result);
    expect(sendMessage.mock.calls[0]).toEqual(sendMessage.mock.calls[1]);
    expect(sendMessage.mock.calls[1]?.[0]).toEqual(Schema.decodeSync(BotMessageInput)({
      senderId: alice, recipientId: bob, text: "Review", requestId: "1",
    }));
    await dispatch(client, { ...message, groupId: group.id });
    expect(sendMessage.mock.calls[2]?.[0]).toMatchObject({ groupId: group.id, requestId: "2" });
    await dispatch(client, { ...message, groupId: group.id, text: "Review again" });
    expect(sendMessage.mock.calls[3]?.[0]).toMatchObject({ text: "Review again", requestId: "3" });
    await dispatch(client, { kind: "coordinate", groupId: group.id, text: "Plan" });
    expect(coordinate).toHaveBeenCalledWith(Schema.decodeSync(BotCoordinateInput)({
      groupId: group.id, text: "Plan", requestId: "4",
    }));
  });
});
