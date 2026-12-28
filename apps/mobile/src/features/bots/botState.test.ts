import type {
  EnvironmentThreadShell,
  ThreadStructureTurnItem,
} from "@t3tools/client-runtime/state/models";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { EMPTY_BOT_LIST } from "@t3tools/tasks-client/bots/botList";
import {
  TaskAgentId,
  TaskError,
  type Bot,
  type BotIntroduceInput,
  type BotMemory,
} from "@t3tools/tasks-contracts/v1";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  applyBotMemoryChange,
  archivedBots,
  changeBotFact,
  createBotIntroduction,
  botMentionMessage,
  botMentionText,
  botOpening,
  botRoutines,
  botSectionOf,
  botStatusOf,
  loadBotMemory,
  matchMentionBots,
  newBotEnvironmentId,
  newBotIdentity,
  reviewedBotFact,
  shownBots,
  type BotSection,
} from "./botState";

const here = EnvironmentId.make("env-here");
const there = EnvironmentId.make("env-there");
const app = ProjectId.make("project-app");
const site = ProjectId.make("project-site");

const bot = (name: string, patch: Partial<Bot> = {}) =>
  ({
    agent: { id: TaskAgentId.make(`bot-${name.toLowerCase()}`), name, archivedAt: null },
    threadId: ThreadId.make(`chat-${name.toLowerCase()}`),
    projectId: app,
    allowedProjectIds: [],
    ...patch,
  }) as unknown as Bot;

const shell = (patch: Partial<EnvironmentThreadShell>) =>
  ({
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pendingSubagentRequest: null,
    runtime: null,
    latestRun: null,
    interactionMode: "default",
    hasActionableProposedPlan: false,
    lastVisitedAt: "2026-11-26T09:00:00.000Z",
    ...patch,
  }) as EnvironmentThreadShell;

const nova = bot("Nova");
const release = bot("Release helper", { projectId: site });

it("retries a lost introduction by id but starts a fresh one after success", async () => {
  let id = 0;
  const request = createBotIntroduction(() => String(++id));
  const introduce = vi
    .fn(async (_input: BotIntroduceInput) => {})
    .mockRejectedValueOnce(new Error("timeout"));
  const again = () => request({ introduce }, nova.agent.id, "de");
  await expect(again()).rejects.toThrow("timeout");
  await again();
  await again();
  expect(introduce.mock.calls.map(([input]) => input.requestId)).toEqual(["1", "1", "2"]);
});

it("only offers controls for schedules bound to this bot's permanent chat", () => {
  const routine = { threadId: nova.threadId, enabled: false };
  expect(
    botRoutines(nova, [
      { threadId: null, enabled: true },
      { threadId: bot("Other").threadId, enabled: true },
      routine,
    ]),
  ).toEqual([routine]);
});

describe("bot memory", () => {
  const fact: BotMemory = {
    agentId: nova.agent.id,
    id: "fact",
    owner: "bot",
    text: "Prefers short replies",
    source: "Chat",
    inclusion: "searchable",
    projectId: null,
    createdAt: "2026-12-01T09:00:00Z",
    updatedAt: "2026-12-01T09:00:00Z",
  };
  it("does not overwrite a newer fact or recreate a deleted one from a stale draft", async () => {
    const changed = { ...fact, text: "Prefers examples", updatedAt: "2026-12-02T09:00:00Z" };
    const unexpected = async (): Promise<never> => {
      throw new Error("Stale write");
    };
    const client = { memory: async () => [changed], remember: unexpected, forget: unexpected };
    expect(await changeBotFact(client, fact, "My edit")).toMatchObject({
      conflict: true,
      entries: [changed],
    });
    expect(await changeBotFact(client, fact, null)).toMatchObject({ conflict: true });
    expect(
      await changeBotFact(
        { ...client, memory: async () => [{ ...fact, projectId: site }] },
        fact,
        null,
      ),
    ).toMatchObject({ conflict: true });
    expect(
      await changeBotFact({ ...client, memory: async () => [] }, fact, "My edit"),
    ).toMatchObject({
      conflict: true,
      entries: [],
    });
  });
  it("keeps the identity and inclusion on edit and uses the ownership returned by the host", async () => {
    const saved = { ...fact, owner: "user" as const, text: "My edit" };
    const result = await changeBotFact(
      {
        memory: async () => [fact],
        remember: async (input) => {
          expect(input).toEqual({
            id: fact.id,
            agentId: fact.agentId,
            expectedUpdatedAt: fact.updatedAt,
            projectId: fact.projectId,
            source: fact.source,
            text: saved.text,
            inclusion: "searchable",
          });
          return saved;
        },
        forget: async () => {
          throw new Error("Unexpected deletion");
        },
      },
      fact,
      "  My edit ",
    );
    expect(result).toEqual({ conflict: false, entries: [saved] });
  });
  it("uses the reviewed revision for overwrite, inclusion and deletion", async () => {
    const changed = { ...fact, text: "Prefers examples", updatedAt: "2026-12-02T09:00:00Z" };
    const saved = { ...changed, text: "My edit", updatedAt: "2026-12-03T09:00:00Z" };
    const remember = vi.fn(async () => saved);
    const forget = vi.fn(async () => {});
    const client = { memory: async () => [changed], remember, forget };
    const first = await changeBotFact(client, fact, saved.text);
    expect(first.conflict).toBe(true);
    expect(remember).not.toHaveBeenCalled();
    const reviewed = first.entries[0]!;
    await changeBotFact(client, reviewed, saved.text);
    expect(remember).toHaveBeenCalledWith(
      expect.objectContaining({ expectedUpdatedAt: changed.updatedAt, text: saved.text }),
    );
    const ref = { agentId: fact.agentId, id: fact.id, expectedUpdatedAt: saved.updatedAt };
    expect(reviewedBotFact(saved)).toEqual(ref);
    await changeBotFact({ ...client, memory: async () => [saved] }, saved, null);
    expect(forget).toHaveBeenCalledWith(ref);
  });
  it("does not silently retry a conflict between the preflight and the host write", async () => {
    const conflict = new TaskError({ code: "bot_memory_conflict", message: "Memory changed" });
    const remember = vi.fn(async () => {
      throw conflict;
    });
    await expect(
      changeBotFact({ memory: async () => [fact], remember, forget: async () => {} }, fact, "Edit"),
    ).rejects.toBe(conflict);
    expect(remember).toHaveBeenCalledTimes(1);
  });
  it("moves a restored fact into the active list exactly once, preserving its owner when pinned", async () => {
    const page = await loadBotMemory(
      { memory: async () => [], archivedMemory: async () => [fact] },
      nova.agent.id,
    );
    const restored = applyBotMemoryChange(page, fact);
    expect(restored).toEqual({ entries: [fact], archived: [] });
    const pinned = { ...fact, inclusion: "essential" as const };
    expect(applyBotMemoryChange(restored, pinned)).toEqual({ entries: [pinned], archived: [] });
  });
  it("keeps active memories readable without exposing controls on an older computer", async () => {
    const page = await loadBotMemory(
      {
        memory: async () => [fact],
        archivedMemory: async () => {
          throw new Error("Unknown request tag: upcomputer.bots.v1.archivedMemory");
        },
      },
      nova.agent.id,
    );
    expect(page).toEqual({ entries: [fact], archived: null });
  });
});

describe("Bots section", () => {
  it("invites a bot to rename only the temporary name and uses the app language", () => {
    const description = "Review my changes and flag bugs";
    expect(newBotIdentity("   ", description, "de")).toEqual({
      name: "Review my changes and flag",
      welcome: { language: "German", chooseName: true },
    });
    expect(newBotIdentity("Nova", description, "de")).toEqual({
      name: "Nova",
      welcome: { language: "German", chooseName: false },
    });
  });

  it("offers a retry for a failed introduction and stops starters at the first personal send, even offline", () => {
    const welcome = { userMessageId: "bot-welcome:nova", status: "failed" };
    const row = (createdBy: "user" | "agent") => ({
      item: { type: "user_message", createdBy } as ThreadStructureTurnItem,
    });
    const visibleTurnItems = [row("agent")];
    expect(botOpening(shell({}), { visibleTurnItems, runs: [welcome] }, false)).toBe("retry");
    const chat = { visibleTurnItems, runs: [{ ...welcome, status: "completed" }] };
    expect(botOpening(shell({}), chat, false)).toBe("welcomed");
    const running = { visibleTurnItems, runs: [{ ...welcome, status: "running" }] };
    expect(botOpening(shell({}), running, false)).toBeNull();
    expect(botOpening(shell({}), chat, true)).toBeNull();
    expect(
      botOpening(shell({ latestUserAuthoredMessageAt: "2026-12-01T10:00:00Z" }), chat, false),
    ).toBeNull();
    visibleTurnItems.push(row("user"));
    expect(botOpening(shell({}), chat, false)).toBeNull();
  });

  it("shows a computer's list once loaded, and nothing for one without bots", () => {
    expect(botSectionOf(here, "loading", EMPTY_BOT_LIST)).toEqual({
      environmentId: here,
      state: "loading",
    });
    expect(botSectionOf(here, "unavailable", EMPTY_BOT_LIST)).toBeNull();
    expect(botSectionOf(here, "enabled", { ...EMPTY_BOT_LIST, unsupported: true })).toBeNull();
    expect(botSectionOf(here, "enabled", { ...EMPTY_BOT_LIST, failed: true })).toEqual({
      environmentId: here,
      state: "failed",
    });
    // A list that loaded once keeps showing through a later failure.
    expect(
      botSectionOf(here, "enabled", {
        bots: [nova],
        loaded: true,
        failed: true,
        unsupported: false,
      }),
    ).toEqual({ environmentId: here, state: "ready", bots: [nova] });
  });

  it("shows the saved bots until the list loads and while the computer is away", () => {
    // Saved on the phone, shown before Tasks access or the list is known.
    expect(
      botSectionOf(here, "loading", EMPTY_BOT_LIST, { saved: [nova], connected: true }),
    ).toEqual({ environmentId: here, state: "ready", bots: [nova], saved: true });
    // Away: the saved list keeps the bot chats grouped; with none saved there is no section.
    expect(
      botSectionOf(here, "loading", EMPTY_BOT_LIST, { saved: [nova], connected: false }),
    ).toEqual({ environmentId: here, state: "ready", bots: [nova], saved: true });
    expect(
      botSectionOf(here, "loading", EMPTY_BOT_LIST, { saved: null, connected: false }),
    ).toBeNull();
    // A loaded list wins over the saved one, so a removed bot is gone.
    expect(
      botSectionOf(
        here,
        "enabled",
        { bots: [release], loaded: true, failed: false, unsupported: false },
        { saved: [nova, release], connected: true },
      ),
    ).toEqual({ environmentId: here, state: "ready", bots: [release] });
  });

  it("sends New bot to the first connected computer shown", () => {
    const sections: BotSection[] = [
      { environmentId: here, state: "ready", bots: [nova], saved: true },
      { environmentId: there, state: "ready", bots: [] },
    ];
    expect(
      newBotEnvironmentId(
        sections,
        [
          { environmentId: here, connectionState: "disconnected" },
          { environmentId: there, connectionState: "connected" },
        ],
        new Set([here, there]),
      ),
    ).toBe(there);
    // None connected: the first shown, whose form says to reconnect.
    expect(
      newBotEnvironmentId(
        sections,
        [{ environmentId: there, connectionState: "connecting" }],
        new Set(),
      ),
    ).toBe(here);
    expect(newBotEnvironmentId([], [], new Set())).toBeNull();
  });

  it("skips a read-only computer and stops offering New bot when the last grant is lost", () => {
    const sections: BotSection[] = [
      { environmentId: here, state: "ready", bots: [nova] },
      { environmentId: there, state: "ready", bots: [] },
    ];
    const connected = [here, there].map((environmentId) => ({
      environmentId,
      connectionState: "connected",
    }));
    expect(newBotEnvironmentId(sections, connected, new Set([here, there]))).toBe(here);
    expect(newBotEnvironmentId(sections, connected, new Set([there]))).toBe(there);
    expect(newBotEnvironmentId(sections, connected, new Set())).toBeNull();
  });

  it("follows the Chats project filter and search, and leaves out archived bots", () => {
    const archived = bot("Old", {
      agent: { archivedAt: "2026-12-19T00:00:00.000Z" },
    } as Partial<Bot>);
    const sections: BotSection[] = [
      { environmentId: here, state: "ready", bots: [nova, release, archived] },
      { environmentId: there, state: "ready", bots: [bot("Nova", { projectId: site })] },
      { environmentId: EnvironmentId.make("env-loading"), state: "loading" },
    ];
    const names = (input: Parameters<typeof shownBots>[1]) =>
      shownBots(sections, input).map((entry) => `${entry.environmentId}:${entry.bot.agent.name}`);
    expect(names({ projectRefs: null, query: "" })).toEqual([
      "env-here:Nova",
      "env-here:Release helper",
      "env-there:Nova",
    ]);
    expect(names({ projectRefs: [{ environmentId: here, projectId: site }], query: "" })).toEqual([
      "env-here:Release helper",
    ]);
    expect(names({ projectRefs: null, query: " nov " })).toEqual([
      "env-here:Nova",
      "env-there:Nova",
    ]);
  });

  it("keeps archived bots with the same id on different computers distinct", () => {
    const old = { ...nova, agent: { ...nova.agent, archivedAt: "2026-12-01T00:00:00Z" } };
    const recent = { ...nova, agent: { ...nova.agent, archivedAt: "2026-12-02T00:00:00Z" } };
    const sections: BotSection[] = [
      { environmentId: here, state: "ready", bots: [old, release] },
      { environmentId: there, state: "ready", bots: [recent] },
    ];
    expect(archivedBots(sections, "", "newest").map((row) => row.environmentId)).toEqual([
      there,
      here,
    ]);
    expect(archivedBots(sections, "nova", "oldest")[0]?.environmentId).toBe(here);
    expect(archivedBots(sections, "release", "newest")).toEqual([]);
  });
});

describe("bot status", () => {
  const shells = (entries: Record<string, EnvironmentThreadShell>) => (threadId: ThreadId) =>
    entries[threadId] ?? null;

  it("reads Completed until the chat is opened after the reply", () => {
    const replied = shell({
      latestRun: { status: "completed", completedAt: "2026-11-26T10:00:00.000Z" } as never,
    });
    expect(botStatusOf(nova, shells({ [nova.threadId]: replied }))).toEqual({
      kind: "done",
      detail: null,
    });
    const opened = { ...replied, lastVisitedAt: "2026-11-26T10:05:00.000Z" };
    expect(botStatusOf(nova, shells({ [nova.threadId]: opened }))).toBeNull();
  });

  it("asks for the user before showing work, wherever the request comes from", () => {
    const working = shell({ runtime: { status: "running" } as never });
    const asking = shell({ hasPendingApprovals: true });
    const busy = bot("Nova", {
      latestTaskRun: { threadId: ThreadId.make("run-1"), status: "running" },
      activeTaskRunThreadIds: [ThreadId.make("run-2")],
    });
    expect(botStatusOf(busy, shells({ [busy.threadId]: working }))).toEqual({
      kind: "working",
      detail: null,
    });
    expect(botStatusOf(busy, shells({ [busy.threadId]: working, ["run-2"]: asking }))).toEqual({
      kind: "approval",
      detail: "chatTaskApproval",
    });
    // Idle chat, its own background task still running.
    expect(botStatusOf(busy, shells({}))).toEqual({ kind: "waiting", detail: "taskWaiting" });
  });

  it("names a plan waiting for review", () => {
    const plan = shell({ interactionMode: "plan", hasActionableProposedPlan: true });
    expect(botStatusOf(nova, shells({ [nova.threadId]: plan }))).toEqual({
      kind: "input",
      detail: "planReview",
    });
  });
});

describe("bot mentions", () => {
  const thread = ThreadId.make("thread-chat");
  const route = (draft: string, hasAttachments = false, threadId = thread) =>
    botMentionMessage({ draft, hasAttachments, bots: [nova, release], threadId });

  it("keeps group mentions in the room and hides private choices in member sessions", () => {
    const member = ThreadId.make("bot-member:hidden");
    const room = ThreadId.make("bot-group:review");
    expect(matchMentionBots([nova, release], member, "")).toEqual([]);
    expect(matchMentionBots([nova], room, "nov")).toEqual([nova]);
    expect(route("@Nova review this", false, member)).toBeNull();
    expect(route("@Nova review this", true, room)).toBeNull();
    expect(route("@Nova review this", false, room)).toBeNull();
  });

  it("offers every bot but the chat's own", () => {
    expect(matchMentionBots([nova, release], thread, "")).toEqual([nova, release]);
    expect(matchMentionBots([nova, release], nova.threadId, "")).toEqual([release]);
    expect(matchMentionBots([nova, release], thread, "rel")).toEqual([release]);
    const archived = {
      ...release,
      agent: { ...release.agent, archivedAt: "2026-12-19T00:00:00.000Z" },
    };
    expect(matchMentionBots([nova, archived], thread, "")).toEqual([nova]);
    // Typed out, an archived bot's name is ordinary text, sent to this chat.
    expect(
      botMentionMessage({
        draft: '@"Release helper" ship it',
        hasAttachments: false,
        bots: [nova, archived],
        threadId: thread,
      }),
    ).toBeNull();
  });

  it("sends a message that opens with one bot's name to that bot, as text only", () => {
    expect(route("@Nova, check the build")).toEqual({
      kind: "send",
      bot: nova,
      text: "check the build",
    });
    expect(route('@"Release helper" ship it')).toMatchObject({ kind: "send", bot: release });
    expect(route("Ask @Nova later")).toBeNull();
    expect(route("@Nova")).toEqual({ kind: "empty", bot: nova });
    expect(route("@Nova look at this", true)).toEqual({ kind: "attachments", bot: nova });
    // In the bot's own chat its name is ordinary text.
    expect(route("@Nova hello", false, nova.threadId)).toBeNull();
  });

  it("picks a bot that shares its name by id, and refuses the typed name", () => {
    const twin = bot("Nova", {
      agent: { id: TaskAgentId.make("bot-nova-site"), name: "Nova", archivedAt: null },
      threadId: ThreadId.make("chat-nova-site"),
      projectId: site,
    } as Partial<Bot>);
    const bots = [nova, twin, release];
    const draft = `${botMentionText(twin, bots, thread)}deploy the site`;
    expect(draft).toBe("@bot-nova-site deploy the site");
    expect(botMentionMessage({ draft, hasAttachments: false, bots, threadId: thread })).toEqual({
      kind: "send",
      bot: twin,
      text: "deploy the site",
    });
    expect(
      botMentionMessage({ draft: "@Nova deploy", hasAttachments: false, bots, threadId: thread }),
    ).toEqual({ kind: "ambiguous", bot: nova });
    expect(botMentionText(release, bots, thread)).toBe('@"Release helper" ');
    // In the twin's own chat only one Nova is addressable, so the name is enough.
    expect(botMentionText(nova, bots, twin.threadId)).toBe("@Nova ");
  });
});
