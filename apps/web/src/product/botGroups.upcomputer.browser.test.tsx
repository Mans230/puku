import "~/index.css";
import { RegistryContext } from "@effect/atom-react";
import {
  AuthStandardClientScopes,
  type AuthSessionState,
  EnvironmentId,
  MessageId,
  ProjectId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import type { Bot, BotGroup, BotGroupMessage } from "@t3tools/tasks-contracts/v1";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { environmentSession } from "../state/session";
import { installBotServer } from "../../test/fakeBotServer";
import * as DateTime from "effect/DateTime";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { BotGroupConversation } from "../../../../packages/tasks-web/src/bots/BotGroupConversation.tsx";
import { BotMentionNotificationCard } from "../../../../packages/tasks-web/src/bots/BotMentionNotificationCard.tsx";
import { GroupChatsSection } from "../../../../packages/tasks-web/src/bots/GroupChats.tsx";
import { groupLists } from "../../../../packages/tasks-web/src/bots/groupData.ts";
import { readTasksWebAccess } from "../../../../packages/tasks-web/src/environmentApi.ts";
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

function setup(id: string, canManage = true) {
  return (
    <SidebarProvider>
      <BotGroupsPage environmentId={EnvironmentId.make(id)} canManage={canManage} />
    </SidebarProvider>
  );
}

const now = "2026-01-01T00:00:00.000Z";

// The in-memory Tasks server answers bot RPCs. The sidebar also checks the host session.
function editorSidebar(environmentId: EnvironmentId, available: readonly Bot[]) {
  const session: AuthSessionState = {
    authenticated: true,
    auth: {
      policy: "loopback-browser",
      bootstrapMethods: ["one-time-token"],
      sessionMethods: ["browser-session-cookie"],
      sessionCookieName: "t3_session",
    },
    scopes: AuthStandardClientScopes,
  };
  const atom = environmentSession.sessionStateAtom(environmentId);
  const registry = AtomRegistry.make({
    initialValues: [Atom.initialValue(atom, AsyncResult.success(session))],
  });
  registry.mount(atom);
  return {
    view: (
      <RegistryContext value={registry}>
        <SidebarProvider>
          <GroupChatsSection lists={[{ environmentId, bots: available, loaded: true }]} />
        </SidebarProvider>
      </RegistryContext>
    ),
    [Symbol.dispose]: () => registry.dispose(),
  };
}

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

function conversation(id: string, groupId = "team") {
  return (
    <SidebarProvider>
      <BotGroupConversation environmentId={EnvironmentId.make(id)} groupId={groupId} canManage />
    </SidebarProvider>
  );
}

describe("Bot groups", () => {
  it("keeps an empty group visible and requires write access and confirmation to delete it", async () => {
    using data = installBotServer(bots);
    data.groups = [{ ...group({ presidentId: null }), memberIds: [] }];
    await using screen = await render(setup("empty-team", false));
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
    await using screen = await render(setup("team"), {
      router: "/bots?environment=team&groups=true",
    });
    await userEvent.click(screen.getByRole("button", { name: "New group" }));
    await userEvent.fill(page.getByRole("textbox", { name: "Group name" }), "Release");
    await expect.element(page.getByRole("checkbox", { name: "Other" })).not.toBeInTheDocument();
    await expect.element(page.getByRole("checkbox", { name: "Disabled" })).not.toBeInTheDocument();
    await userEvent.fill(
      page.getByRole("textbox", { name: "Instructions" }),
      "Review the changelog together",
    );
    await userEvent.click(page.getByRole("combobox", { name: "Bots at once" }));
    await userEvent.click(page.getByRole("option", { name: "3", exact: true }));
    await userEvent.click(page.getByRole("checkbox", { name: "Scout" }));
    await userEvent.click(page.getByRole("checkbox", { name: "Builder" }));
    await userEvent.click(page.getByRole("combobox", { name: "Lead bot" }));
    await expect.element(page.getByRole("option", { name: "Writer" })).not.toBeInTheDocument();
    await userEvent.click(page.getByRole("option", { name: "Scout" }));
    await userEvent.click(page.getByRole("checkbox", { name: "Scout" }));
    await expect
      .element(page.getByRole("combobox", { name: "Lead bot" }))
      .toHaveTextContent("None");
    await userEvent.click(page.getByRole("checkbox", { name: "Writer" }));
    await userEvent.click(page.getByRole("combobox", { name: "Lead bot" }));
    await userEvent.click(page.getByRole("option", { name: "Builder" }));
    await userEvent.click(page.getByRole("button", { name: "Create group" }));
    await expect.element(screen.getByRole("heading", { name: "Release" })).toBeVisible();
    expect(data.groups[0]).toMatchObject({
      name: "Release",
      presidentId: "builder",
      settings: { instructions: "Review the changelog together", maxConcurrent: 3, retry: "wait" },
      memberIds: ["writer", "builder"],
      projectId: data.bots[0]!.projectId,
    });
    await userEvent.click(screen.getByRole("button", { name: "Open conversation" }));
    await vi.waitFor(() =>
      expect(decodeURIComponent(screen.router!.state.location.pathname)).toBe(
        `/team/bot-group:${data.groups[0]!.id}`,
      ),
    );
    expect(data.groups[0]!.threadId).not.toBe(bots[4]!.threadId);
    screen.router!.history.back();
    await vi.waitFor(() => {
      expect(screen.router!.state.location.search).toEqual({ environment: "team", groups: true });
      expect(screen.router!.state.location.state.__TSR_index).toBe(0);
    });
  });

  it("keeps earlier messages readable and links to a member who needs input", async () => {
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

    await expect.element(screen.getByRole("textbox")).not.toBeInTheDocument();
    expect(data.brief).toBeNull();

    await userEvent.click(log.getByRole("button", { name: "Open Writer's chat" }));
    await vi.waitFor(() =>
      expect(screen.router!.state.location.pathname).toBe(`/talk/${bots[3]!.threadId}`),
    );
  });

  it("returns to the selected project's groups after opening a conversation", async () => {
    using data = installBotServer(bots);
    const other = bots[1]!;
    data.groups = [
      {
        ...group({ presidentId: other.agent.id }),
        projectId: other.projectId,
        memberIds: [other.agent.id],
      },
    ];
    await using screen = await render(setup("projects"), {
      router: "/bots?environment=projects&groups=true",
    });
    await userEvent.click(screen.getByRole("combobox", { name: "Project" }));
    await userEvent.click(page.getByRole("option", { name: other.projectId }));
    await userEvent.click(screen.getByRole("button", { name: "Open conversation" }));
    await vi.waitFor(() =>
      expect(decodeURIComponent(screen.router!.state.location.pathname)).toBe(
        "/projects/bot-group:team",
      ),
    );
    screen.router!.history.back();
    await vi.waitFor(() => expect(screen.router!.state.location.pathname).toBe("/bots"));
    await screen.rerender(setup("projects"));
    await expect
      .element(screen.getByRole("combobox", { name: "Project" }))
      .toHaveTextContent(other.projectId);
    await expect.element(screen.getByRole("heading", { name: "Reviewers" })).toBeVisible();
    expect(screen.router!.state.location.state.__TSR_index).toBe(0);
  });

  it("offers to choose a lead before opening a group that needs one", async () => {
    using data = installBotServer(bots);
    data.groups = [group({ presidentId: null })];
    await using screen = await render(setup("leaderless"));
    await userEvent.click(screen.getByRole("button", { name: "Assign lead bot" }));
    await userEvent.click(page.getByRole("combobox", { name: "Lead bot" }));
    await userEvent.click(page.getByRole("option", { name: "Writer" }));
    await userEvent.click(page.getByRole("button", { name: "Save changes" }));
    await vi.waitFor(() => expect(data.groups[0]!.presidentId).toBe("writer"));
  });

  it("keeps earlier messages in view with all 32 group members", async () => {
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    await using _viewport = {
      [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
    };
    await page.viewport(600, 600);
    const members = Array.from({ length: 32 }, (_, index) =>
      bot(`member-${index}`, `Project release coordinator ${index}`),
    );
    using data = installBotServer(members);
    data.groups = [
      {
        ...group({ presidentId: members[0]!.agent.id }),
        memberIds: members.map((member) => member.agent.id),
      },
    ];
    data.feed = [entry("brief", { kind: "brief", text: "Check the release" })];
    await using screen = await render(conversation("large-team"));
    const message = screen.getByText("Check the release");
    await expect.element(message).toBeVisible();
    expect(message.element().getBoundingClientRect().bottom).toBeLessThanOrEqual(
      window.innerHeight,
    );
    expect(message.element().getBoundingClientRect().top).toBeGreaterThan(0);
    await userEvent.click(screen.getByRole("button", { name: members[31]!.agent.name }));
    await vi.waitFor(() =>
      expect(screen.router!.state.location.pathname).toBe(`/large-team/${members[31]!.threadId}`),
    );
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
    await userEvent.fill(page.getByRole("textbox", { name: "Title" }), "Checks releases");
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
    await expect.element(page.getByRole("textbox", { name: "Title" })).toHaveValue("Theirs");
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

  it("keeps the row below Groups in place when an empty computer finishes loading", async () => {
    using data = installBotServer([]);
    data.groups = [];
    const environmentId = EnvironmentId.make("empty-sidebar");
    const sidebar = (loaded: boolean) => (
      <SidebarProvider>
        <div>
          <GroupChatsSection lists={loaded ? [{ environmentId, bots: [], loaded: true }] : []} />
          <div data-testid="after-groups">Threads</div>
        </div>
      </SidebarProvider>
    );
    await using screen = await render(sidebar(false));
    await expect.element(screen.getByRole("button", { name: "Groups" })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "New group" })).not.toBeInTheDocument();
    const top = () => screen.getByTestId("after-groups").element().getBoundingClientRect().top;
    const before = top();
    // The real sidebar supplies a list only after the computer grants access to its bots.
    await vi.waitFor(() => expect(readTasksWebAccess(environmentId).canReadAgents).toBe(true));
    await screen.rerender(sidebar(true));
    await vi.waitFor(() => expect(groupLists.read(environmentId).groups).toEqual([]));
    await expect.element(screen.getByRole("button", { name: "Retry" })).not.toBeInTheDocument();
    expect(top()).toBe(before);
  });

  it.each(["disabled", "archived", "removed"] as const)(
    "opens existing group history when its lead is %s",
    async (state) => {
      const lead = bots[2]!;
      const others = bots.filter((item) => item !== lead);
      const available =
        state === "removed"
          ? others
          : state === "disabled"
            ? bots
            : [...others, { ...lead, agent: { ...lead.agent, enabled: true, archivedAt: now } }];
      using data = installBotServer(available);
      const environmentId = EnvironmentId.make("old-room-" + state);
      data.groups = [
        {
          ...group({ presidentId: lead.agent.id }),
          memberIds: [bots[0]!.agent.id, lead.agent.id],
          threadId: ThreadId.make("bot-group:earlier"),
        },
      ];
      using sidebar = editorSidebar(environmentId, available);
      await using screen = await render(sidebar.view);
      await expect.element(screen.getByRole("button", { name: "New group" })).toBeVisible();
      await userEvent.click(screen.getByRole("button", { name: "Reviewers" }));
      await vi.waitFor(() =>
        expect(decodeURIComponent(screen.router!.state.location.pathname)).toBe(
          "/" + environmentId + "/bot-group:earlier",
        ),
      );
      expect(data.sent).toEqual([]);
      expect(data.opened).toEqual([]);
    },
  );

  it("asks for a new lead when the original lead moved before the first conversation", async () => {
    using data = installBotServer(bots);
    const environmentId = EnvironmentId.make("moved-lead");
    data.groups = [
      {
        ...group({ presidentId: bots[1]!.agent.id }),
        memberIds: [bots[0]!.agent.id, bots[1]!.agent.id],
      },
    ];
    using sidebar = editorSidebar(environmentId, bots);
    await using screen = await render(sidebar.view);
    await expect.element(screen.getByRole("button", { name: "New group" })).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Reviewers" }));
    await expect.element(page.getByRole("combobox", { name: "Lead bot" })).toBeVisible();
    expect(data.opened).toEqual([]);
  });

  it("opens the new conversation returned by the group editor exactly once", async () => {
    using data = installBotServer(bots);
    const environmentId = EnvironmentId.make("restart-group");
    const threadId = ThreadId.make("bot-group:previous");
    data.groups = [{ ...group({ presidentId: bots[0]!.agent.id }), threadId }];
    await using screen = await render(setup(environmentId));
    await userEvent.click(screen.getByRole("button", { name: "Edit group" }));
    await userEvent.click(page.getByRole("button", { name: "New conversation", exact: true }));
    const confirm = page.getByRole("alertdialog", { name: "Start a new conversation?" });
    await userEvent.click(confirm.getByRole("button", { name: "New conversation" }));
    await vi.waitFor(() =>
      expect(decodeURIComponent(screen.router!.state.location.pathname)).toBe(
        "/restart-group/bot-group:team:1",
      ),
    );
    expect(data.opened).toEqual([{ id: "team", action: { type: "new", threadId } }]);
    expect(groupLists.read(environmentId).groups?.[0]?.threadId).toBe("bot-group:team:1");
    expect(screen.router!.state.location.state.__TSR_index).toBe(0);
  });

  it("opens a group by name in the sidebar without a sender picker or an extra directory", async () => {
    using data = installBotServer(bots);
    const environmentId = EnvironmentId.make("messages");
    // A read-only viewer can open an existing chat without creating a thread.
    data.groups = [
      { ...group({ presidentId: bots[0]!.agent.id }), threadId: ThreadId.make("bot-group:team") },
    ];
    await using screen = await render(
      <SidebarProvider>
        <GroupChatsSection lists={[{ environmentId, bots, loaded: true }]} />
      </SidebarProvider>,
    );
    const row = screen.getByRole("button", { name: "Reviewers" });
    await expect.element(row).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "Bot groups" }))
      .not.toBeInTheDocument();
    await userEvent.click(row);
    await vi.waitFor(() =>
      expect(decodeURIComponent(screen.router!.state.location.pathname)).toBe(
        "/messages/bot-group:team",
      ),
    );
    expect(data.sent).toEqual([]);
    expect(data.brief).toBeNull();
  });
});
