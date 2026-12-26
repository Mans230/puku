import "~/index.css";
import { EnvironmentId, MessageId, ProjectId, TurnItemId } from "@t3tools/contracts";
import type { BotGroup, BotGroupMessage } from "@t3tools/tasks-contracts/v1";
import { installBotServer } from "../../test/fakeBotServer";
import * as DateTime from "effect/DateTime";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { BotGroupConversation } from "../../../../packages/tasks-web/src/bots/BotGroupConversation.tsx";
import { BotMentionNotificationCard } from "../../../../packages/tasks-web/src/bots/BotMentionNotificationCard.tsx";
import { BotGroupsPage } from "../../../../packages/tasks-web/src/bots/BotGroupsPage.tsx";
import { render } from "../../test/render";
import { SidebarProvider } from "../components/ui/sidebar";
import { bot } from "../uiStates/sidebarRowFixtures";

const bots = [
  bot("scout", "Scout"),
  { ...bot("other", "Other"), projectId: ProjectId.make("elsewhere") },
  {
    ...bot("disabled", "Disabled"),
    agent: { ...bot("disabled", "Disabled").agent, enabled: false },
  },
  bot("writer", "Writer"),
  bot("builder", "Builder"),
];

function setup(id: string, sender: string | null = null, canManage = true) {
  return (
    <SidebarProvider>
      <BotGroupsPage environmentId={EnvironmentId.make(id)} sender={sender} canManage={canManage} />
    </SidebarProvider>
  );
}

const now = "2026-01-01T00:00:00.000Z";

const group = (fields: Pick<BotGroup, "presidentId">): BotGroup => ({
  id: "team",
  projectId: bots[0]!.projectId,
  name: "Reviewers",
  description: "",
  memberIds: [bots[0]!.agent.id, bots[3]!.agent.id],
  createdAt: now,
  updatedAt: now,
  ...fields,
});

const entry = (
  id: string,
  fields: Pick<BotGroupMessage, "kind" | "text"> & Partial<BotGroupMessage>,
): BotGroupMessage => ({
  messageId: MessageId.make(id),
  senderId: null,
  recipientId: null,
  status: "done",
  threadId: bots[0]!.threadId,
  createdAt: now,
  ...fields,
});

function conversation(id: string) {
  return (
    <SidebarProvider>
      <BotGroupConversation environmentId={EnvironmentId.make(id)} groupId="team" canManage />
    </SidebarProvider>
  );
}

describe("Bot groups", () => {
  it("keeps an empty group visible and requires write access and confirmation to delete it", async () => {
    using data = installBotServer(bots);
    data.groups = [{ ...group({ presidentId: null }), memberIds: [] }];
    await using screen = await render(setup("empty-team", null, false));
    const heading = screen.getByRole("heading", { name: "Reviewers" });
    await expect.element(heading).toBeVisible();
    const edit = screen.getByRole("button", { name: "Edit group" });
    await expect.element(edit).not.toBeInTheDocument();
    await expect
      .element(screen.getByRole("button", { name: "Bot-to-bot message" }))
      .not.toBeInTheDocument();
    await screen.rerender(setup("empty-team"));
    await userEvent.click(edit);
    await userEvent.click(page.getByRole("button", { name: "Delete group" }));
    const confirm = page.getByRole("alertdialog", { name: "Delete Reviewers?" });
    await expect.element(confirm).toBeVisible();
    expect(data.groups).toHaveLength(1);
    await userEvent.click(confirm.getByRole("button", { name: "Delete group" }));
    await expect.element(heading).not.toBeInTheDocument();
    expect(data.groups).toHaveLength(0);
  });

  it("keeps the president among current project members and opens the returned chat for group work", async () => {
    using data = installBotServer(bots);
    await using screen = await render(setup("team"));
    await userEvent.click(screen.getByRole("button", { name: "New group" }));
    await userEvent.fill(page.getByRole("textbox", { name: "Group name" }), "Release");
    await expect.element(page.getByRole("checkbox", { name: "Other" })).not.toBeInTheDocument();
    await expect.element(page.getByRole("checkbox", { name: "Disabled" })).not.toBeInTheDocument();
    await userEvent.click(page.getByRole("checkbox", { name: "Scout" }));
    await userEvent.click(page.getByRole("checkbox", { name: "Builder" }));
    await userEvent.click(page.getByRole("combobox", { name: "President Bot" }));
    await expect.element(page.getByRole("option", { name: "Writer" })).not.toBeInTheDocument();
    await userEvent.click(page.getByRole("option", { name: "Scout" }));
    await userEvent.click(page.getByRole("checkbox", { name: "Scout" }));
    await expect
      .element(page.getByRole("combobox", { name: "President Bot" }))
      .toHaveTextContent("None");
    await userEvent.click(page.getByRole("checkbox", { name: "Writer" }));
    await userEvent.click(page.getByRole("combobox", { name: "President Bot" }));
    await userEvent.click(page.getByRole("option", { name: "Builder" }));
    await userEvent.click(page.getByRole("button", { name: "Create group" }));
    await expect.element(screen.getByRole("heading", { name: "Release" })).toBeVisible();
    expect(data.groups[0]).toMatchObject({
      name: "Release",
      presidentId: "builder",
      memberIds: ["writer", "builder"],
      projectId: data.bots[0]!.projectId,
    });
    await userEvent.click(screen.getByRole("button", { name: "Open conversation" }));
    await vi.waitFor(() =>
      expect(screen.router!.state.location.search).toMatchObject({
        environment: "team",
        groups: true,
        group: data.groups[0]!.id,
      }),
    );
  });

  it("shows who said what, links to the chat that waits, and briefs the president", async () => {
    using data = installBotServer(bots);
    data.groups = [group({ presidentId: bots[0]!.agent.id })];
    data.feed = [
      entry("brief", {
        kind: "brief",
        recipientId: bots[0]!.agent.id,
        text: "Check the **release**",
        status: "working",
      }),
      entry("ask", {
        kind: "message",
        senderId: bots[0]!.agent.id,
        recipientId: bots[3]!.agent.id,
        text: "Which version?",
        status: "needs-input",
        threadId: bots[3]!.threadId,
      }),
    ];
    await using screen = await render(conversation("talk"));
    const log = screen.getByRole("log", { name: "Conversation" });
    await vi.waitFor(() => expect(log.getByRole("listitem").elements()).toHaveLength(2));
    // Markdown, not its source.
    await expect.element(log.getByText("release", { exact: true })).toBeVisible();
    await expect.element(log.getByText("Scout is working on it")).toBeVisible();
    await expect.element(log.getByText("Writer needs your input")).toBeVisible();

    const field = screen.getByRole("textbox", { name: "Message Scout" });
    await userEvent.fill(field, "Ship it");
    data.feed = [
      ...data.feed,
      entry("second", { kind: "brief", recipientId: bots[0]!.agent.id, text: "Ship it" }),
    ];
    await userEvent.keyboard("{Enter}");
    await expect.element(log.getByText("Ship it")).toBeVisible();
    await expect.element(field).toHaveValue("");
    expect(data.brief).toEqual({
      groupId: "team",
      text: "Ship it",
      requestId: expect.any(String),
    });

    await userEvent.click(log.getByRole("button", { name: "Open Writer's chat" }));
    await vi.waitFor(() =>
      expect(screen.router!.state.location.pathname).toBe(`/talk/${bots[3]!.threadId}`),
    );
  });

  it("offers to choose a president before a group without one can be briefed", async () => {
    using data = installBotServer(bots);
    data.groups = [group({ presidentId: null })];
    await using screen = await render(conversation("leaderless"));
    await userEvent.click(screen.getByRole("button", { name: "Choose a President Bot" }));
    await userEvent.click(page.getByRole("combobox", { name: "President Bot" }));
    await userEvent.click(page.getByRole("option", { name: "Writer" }));
    await userEvent.click(page.getByRole("button", { name: "Save changes" }));
    await expect.element(screen.getByRole("textbox", { name: "Message Writer" })).toBeVisible();
  });

  it("keeps archived members when saving and never offers inactive bots as new ones", async () => {
    const archived = bot("retired", "Retired");
    using data = installBotServer([
      ...bots,
      { ...archived, agent: { ...archived.agent, archivedAt: now } },
    ]);
    data.groups = [
      {
        ...group({ presidentId: archived.agent.id }),
        memberIds: [bots[0]!.agent.id, archived.agent.id],
      },
    ];
    await using screen = await render(setup("archived-member"));
    await userEvent.click(screen.getByRole("button", { name: "Edit group" }));
    await expect.element(page.getByRole("checkbox", { name: "Retired Archived" })).toBeChecked();
    await expect.element(page.getByRole("checkbox", { name: "Disabled" })).not.toBeInTheDocument();
    await userEvent.fill(page.getByRole("textbox", { name: "Description" }), "Checks releases");
    await userEvent.click(page.getByRole("button", { name: "Save changes" }));
    await vi.waitFor(() =>
      expect(data.groups[0]).toMatchObject({
        description: "Checks releases",
        memberIds: ["scout", "retired"],
        presidentId: "retired",
      }),
    );
  });

  it("keeps edits over another client's change, and offers a new group after a deletion", async () => {
    using data = installBotServer(bots);
    data.groups = [group({ presidentId: bots[0]!.agent.id })];
    await using screen = await render(conversation("conflict"));
    await userEvent.click(screen.getByRole("button", { name: "Edit group" }));
    const name = page.getByRole("textbox", { name: "Group name" });
    await userEvent.fill(name, "Mine");

    data.groups = [
      { ...data.groups[0]!, description: "Theirs", updatedAt: "2026-01-02T00:00:00.000Z" },
    ];
    data.publishAgentsChanged();
    await userEvent.click(page.getByRole("button", { name: "Save changes" }));
    await expect
      .element(page.getByRole("alert"))
      .toMatchTextContent(/^This group changed while you were editing\./);
    await expect.element(name).toHaveValue("Mine");
    await expect.element(page.getByRole("textbox", { name: "Description" })).toHaveValue("Theirs");
    expect(data.groups[0]!.name).toBe("Reviewers");

    data.groups = [];
    data.publishAgentsChanged();
    await expect.element(page.getByText("This group no longer exists.")).toBeInTheDocument();
    await userEvent.click(page.getByRole("button", { name: "Save changes" }));
    await expect
      .element(page.getByRole("alert"))
      .toMatchTextContent(/^This group was deleted while you were editing\./);
    await expect.element(name).toHaveValue("Mine");
    await userEvent.click(page.getByRole("button", { name: "Create group" }));
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
    expect(data.groups[0]).toMatchObject({ id: "team", name: "Mine", description: "Theirs" });
  });

  it("shows another client's group edit on an open page", async () => {
    using data = installBotServer(bots);
    data.groups = [group({ presidentId: null })];
    await using screen = await render(setup("live"));
    await expect.element(screen.getByRole("heading", { name: "Reviewers" })).toBeVisible();
    data.groups = [{ ...data.groups[0]!, name: "Auditors" }];
    data.publishAgentsChanged();
    await expect.element(screen.getByRole("heading", { name: "Auditors" })).toBeVisible();
  });

  it.each([
    ["Sent to Writer", "You asked Writer"],
    ["Scout sent to Writer", "Scout sent to Writer"],
  ])("names who sent a message to a bot: %s", async (summary, shown) => {
    using _data = installBotServer(bots);
    await using screen = await render(
      <BotMentionNotificationCard
        environmentId={EnvironmentId.make("card")}
        notification={{
          type: "notification",
          id: TurnItemId.make("sent"),
          threadId: bots[0]!.threadId,
          runId: null,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "completed",
          title: null,
          startedAt: null,
          completedAt: null,
          updatedAt: DateTime.makeUnsafe(now),
          source: {
            kind: "bot_mention",
            agentId: bots[3]!.agent.id,
            name: "Writer",
            botThreadId: bots[3]!.threadId,
            step: "sent",
          },
          outcome: "updated",
          summary,
          detail: "Which version?",
        }}
        createdAt={now}
        timestampFormat="24-hour"
        onOpenThread={() => {}}
        renderMarkdown={(text) => text}
      />,
    );
    await expect.element(screen.getByText(shown, { exact: true })).toBeVisible();
  });

  it("sends from the chosen bot to a peer in the same project and retries without duplicating a turn", async () => {
    using data = installBotServer(bots, { interruptFirstMessage: true });
    await using screen = await render(setup("messages", "writer"));
    await expect.element(page.getByRole("combobox", { name: "From" })).toHaveTextContent("Writer");
    await userEvent.click(page.getByRole("combobox", { name: "To", exact: true }));
    await expect.element(page.getByRole("option", { name: "Writer" })).not.toBeInTheDocument();
    await userEvent.click(page.getByRole("option", { name: "Builder" }));
    await userEvent.fill(page.getByRole("textbox", { name: "Message" }), "Review this change");
    const send = page.getByRole("button", { name: "Send", exact: true });
    await userEvent.click(send);
    await expect.element(page.getByRole("alert")).toBeVisible();
    await userEvent.click(send);
    await vi.waitFor(() =>
      expect(screen.router!.state.location.pathname).toBe("/messages/reply-chat"),
    );
    expect(data.sent[0]).toEqual({
      senderId: "writer",
      recipientId: "builder",
      text: "Review this change",
      requestId: expect.any(String),
    });
    expect(data.sent[1]).toEqual(data.sent[0]);
  });
});
