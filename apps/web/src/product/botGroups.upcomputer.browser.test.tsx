import "~/index.css";
import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { installBotServer } from "../../test/fakeBotServer";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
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

describe("Bot groups", () => {
  it("keeps an empty group visible and requires write access and confirmation to delete it", async () => {
    using data = installBotServer(bots);
    const now = "2026-01-01T00:00:00.000Z";
    data.groups = [
      {
        id: "team",
        projectId: bots[0]!.projectId,
        name: "Reviewers",
        description: "",
        presidentId: null,
        memberIds: [],
        createdAt: now,
        updatedAt: now,
      },
    ];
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
    await userEvent.click(screen.getByRole("button", { name: "Work together" }));
    await userEvent.fill(page.getByRole("textbox", { name: "Group task" }), "Check the release");
    await userEvent.click(page.getByRole("button", { name: "Send", exact: true }));
    await vi.waitFor(() =>
      expect(screen.router!.state.location.pathname).toBe("/team/president-chat"),
    );
    expect(data.brief).toMatchObject({ groupId: data.groups[0]!.id, text: "Check the release" });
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
