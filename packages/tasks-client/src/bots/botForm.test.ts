import { ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { TaskAgentId } from "@t3tools/tasks-contracts/v1";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { createAutosave } from "./botAutosave.ts";
import {
  botEditsToWrite,
  endBotEditSave,
  reconcileBotEdits,
  botProjectSaveEnded,
  botProjectSent,
  botProjectSynced,
  botSettingsEdit,
  botWriteInput,
  pendingBotEdits,
  type BotProjectSync,
  DEFAULT_BOT_INSTRUCTIONS,
  randomBotAppearance,
  shownBotText,
  type BotForm,
} from "./botForm.ts";

const form: BotForm = {
  id: TaskAgentId.make("bot:1"),
  name: "Iris",
  appearance: { shape: "capsule", color: "teal", accessory: "none" },
  instructions: DEFAULT_BOT_INSTRUCTIONS,
  projectId: ProjectId.make("project-1"),
  selection: { instanceId: ProviderInstanceId.make("claudeAgent"), model: "claude-opus-5-5" },
  runtimeMode: "full-access",
  memoryMode: "upcomputer",
};

describe("botWriteInput", () => {
  it("omits a completed rename from a queued write before the editor renders again", () => {
    const writing = { name: "Nova" };
    const changes = { ...writing, instructions: "Review files." };
    const state = { saved: form, writing, changes, sent: {} };
    const receipt = { writing, updatedAt: "2026-03-01T10:00:00.000Z" };
    expect(botEditsToWrite(state, receipt)).toEqual({ instructions: changes.instructions });
    const stillTyping = { ...state, changes: { ...changes, name: "Nova editor" } };
    expect(botEditsToWrite(stillTyping, receipt)).toEqual(stillTyping.changes);
    // A later save may contain the same name but has its own identity.
    const newer = { ...state, writing: { ...writing } };
    expect(botEditsToWrite(newer, receipt)).toEqual(changes);
  });

  it.each([true, false])(
    "follows a newer rename even if the response is delayed (list first %s)",
    (listFirst) => {
      const writing = { name: "Nova" };
      const state = {
        saved: form,
        writing,
        changes: { ...writing, instructions: "Keep typing." },
        sent: {},
      };
      const refresh = (current: Parameters<typeof reconcileBotEdits>[0]) =>
        reconcileBotEdits(current, { ...form, name: "Zed" }, "2026-03-01T10:01:00.000Z");
      const received = endBotEditSave(
        listFirst ? refresh(state) : state,
        writing,
        true,
        "2026-03-01T10:00:00.000Z",
      );
      const shown = refresh(received);
      expect(shown.changes).toEqual({ instructions: "Keep typing." });
      expect(shown.saved?.name).toBe("Zed");
      expect(shown.sent).toEqual({});
    },
  );

  it("keeps local typing when an older list arrives after saving", () => {
    const writing = { name: "Nova" };
    const current = { saved: form, writing, changes: { name: "Nova editor" }, sent: {} };
    const finished = endBotEditSave(current, writing, true, "2026-03-01T10:01:00.000Z");
    const older = reconcileBotEdits(finished, form, "2026-03-01T10:00:00.000Z");
    expect(older.sent).toEqual(writing);
    const latest = reconcileBotEdits(older, { ...form, name: "Zed" }, "2026-03-01T10:02:00.000Z");
    expect(botEditsToWrite(latest)).toEqual({ name: "Nova editor" });
  });

  it("releases acknowledged edits so another device can change a setting while this form stays open", () => {
    const edits = pendingBotEdits(
      { name: "Still typing", selection: { ...form.selection! }, runtimeMode: form.runtimeMode },
      form,
    );
    expect(edits).toEqual({ name: "Still typing" });
    const fromPhone = { ...form, runtimeMode: "approval-required" as const };
    const updated = botWriteInput({ ...fromPhone, ...edits });
    expect(updated?.config.runtimeMode).toBe("approval-required");
    expect(updated?.settingsEdit).toBeUndefined();
    const threadId = ThreadId.make("thread-1");
    expect(botSettingsEdit(updated!, threadId, edits).settingsEdit).toEqual({
      threadId,
      fields: ["name"],
    });
    expect(pendingBotEdits(edits, { ...form, name: "Still typing" })).toEqual({});
  });

  it("keeps a space-only name edit out of the next instructions save", () => {
    const writing = { instructions: "Review." };
    const changes = { name: form.name + " ", instructions: "Review again." };
    const typed = reconcileBotEdits({ changes, saved: form, writing, sent: {} });
    const next = endBotEditSave(typed, writing, true);
    const draft = botWriteInput({ ...form, ...changes })!;
    const request = botSettingsEdit(draft, ThreadId.make("chat"), botEditsToWrite(next));
    expect(request.settingsEdit?.fields).toEqual(["instructions"]);
    const remote = reconcileBotEdits(next, { ...form, ...writing, name: "Renamed" });
    expect(remote.changes).toEqual({ instructions: "Review again." });
    // A legacy cache might contain an unnormalized id. Only text fields use trimmed equality.
    expect(pendingBotEdits({ projectId: "project-1 " as ProjectId }, form)).toHaveProperty(
      "projectId",
    );
  });

  it("holds no edit for spaces around the name or instructions, which the server drops", () => {
    const typed = { name: " Iris ", instructions: `${form.instructions}\n` };
    expect(pendingBotEdits(typed, form)).toEqual({});
    expect(
      pendingBotEdits({ instructions: "List  tasks." }, { instructions: "List tasks." }),
    ).toEqual({ instructions: "List  tasks." });
    // The same request as the saved bot's, so the autosave has nothing to send.
    expect(botWriteInput({ ...form, ...typed })).toEqual(botWriteInput(form));

    const renamed = { name: "Iris Two " };
    expect(pendingBotEdits(renamed, form)).toEqual(renamed);
    expect(botWriteInput({ ...form, ...renamed })?.name).toBe("Iris Two");
    expect(pendingBotEdits(renamed, { ...form, name: "Iris Two" })).toEqual({});
  });

  it("keeps a space in the field while a longer name is typed, until the name changes elsewhere", () => {
    expect(shownBotText("Iris ", "Iris")).toBe("Iris ");
    expect(shownBotText("Iris ", "Nova")).toBe("Nova");
  });

  it("waits for a name, instructions, a model and a project", () => {
    expect(botWriteInput({ ...form, name: "  " })).toBeNull();
    expect(botWriteInput({ ...form, instructions: "" })).toBeNull();
    expect(botWriteInput({ ...form, selection: undefined })).toBeNull();
    expect(botWriteInput({ ...form, projectId: null })).toBeNull();
  });

  it("keeps the bot in its one project and the saved agent's other settings", () => {
    const input = botWriteInput(
      { ...form, threadId: ThreadId.make("thread-1") },
      {
        config: {
          role: "Researcher",
          instructions: "old",
          interactionMode: "plan",
          modelSelection: form.selection!,
        },
      },
    );
    expect(input).toMatchObject({
      threadId: "thread-1",
      projectId: "project-1",
      allowedProjectIds: ["project-1"],
      config: {
        role: "Researcher",
        instructions: DEFAULT_BOT_INSTRUCTIONS,
        interactionMode: "plan",
        runtimeMode: "full-access",
      },
    });
    expect(botWriteInput(form)?.config.role).toBe("Personal assistant");
  });
});

describe("randomBotAppearance", () => {
  it("draws from the whole catalog, ends included", () => {
    expect(randomBotAppearance(() => 0)).toEqual({
      shape: "drop",
      color: "gray",
      accessory: "none",
    });
    expect(randomBotAppearance(() => 0.999999)).toEqual({
      shape: "blob",
      color: "navy",
      accessory: "bunny",
    });
  });
});

describe("bot project sync", () => {
  const a = ProjectId.make("project-a");
  const b = ProjectId.make("project-b");
  const c = ProjectId.make("project-c");

  afterEach(() => {
    vi.useRealTimers();
  });

  // The settings form around the real autosave. Each save takes `saveMs`; the bot list loads
  // one fetch at a time, like `createBotLists`, each showing the bot as it was when the fetch
  // started and arriving `fetchMs` later. The server refuses a move to `refused`.
  const setup = (saveMs: number, fetchMs: number, refused?: ProjectId) => {
    let server = a;
    let sync: BotProjectSync = { saved: a, sent: [], saving: false };
    let picked: ProjectId | null = a;
    let fetching = false;
    let again = false;
    const saves: ProjectId[] = [];
    const write = async (projectId: ProjectId) => {
      sync = botProjectSent(sync, projectId);
      saves.push(projectId);
      const saved = Promise.withResolvers<void>();
      setTimeout(() => {
        if (projectId === refused) {
          sync = botProjectSaveEnded(sync, projectId, false);
          saved.reject(new Error("refused"));
          return;
        }
        server = projectId;
        sync = botProjectSaveEnded(sync, projectId, true);
        refresh();
        saved.resolve();
      }, saveMs);
      await saved.promise;
    };
    const autosave = createAutosave<ProjectId>(a, write);
    const pick = (projectId: ProjectId) => {
      picked = projectId;
      autosave.update(picked, write);
      autosave.schedule(0);
    };
    const refresh = () => {
      if (fetching) {
        again = true;
        return;
      }
      fetching = true;
      const shown = server;
      setTimeout(() => {
        fetching = false;
        const next = botProjectSynced(sync, shown, picked);
        sync = next.sync;
        if (next.picked !== picked && next.picked !== null) pick(next.picked);
        if (again) {
          again = false;
          refresh();
        }
      }, fetchMs);
    };
    return {
      saves,
      pick,
      refresh,
      moveElsewhere: (projectId: ProjectId) => {
        server = projectId;
        refresh();
      },
      state: () => ({ server, picked, sent: sync.sent }),
    };
  };

  it("ends on the last pick when the user switches back during a slow save", async () => {
    vi.useFakeTimers();
    const form = setup(100, 20);
    form.pick(b);
    await vi.advanceTimersByTimeAsync(50);
    form.pick(a);
    await vi.advanceTimersByTimeAsync(3000);
    expect(form.saves).toEqual([b, a]);
    expect(form.state()).toEqual({ server: a, picked: a, sent: [] });
  });

  it("ends on the last pick when the user switches back and forth during slow saves", async () => {
    vi.useFakeTimers();
    const form = setup(100, 20);
    form.pick(b);
    await vi.advanceTimersByTimeAsync(50);
    form.pick(a);
    // The save of A is running, and the list still shows B's save.
    await vi.advanceTimersByTimeAsync(100);
    form.pick(b);
    await vi.advanceTimersByTimeAsync(3000);
    expect(form.saves).toEqual([b, a, b]);
    expect(form.state()).toEqual({ server: b, picked: b, sent: [] });
  });

  it("keeps the last pick when a list fetched before the last save arrives after it", async () => {
    vi.useFakeTimers();
    const form = setup(190, 280);
    form.pick(b);
    await vi.advanceTimersByTimeAsync(240);
    form.pick(a);
    await vi.advanceTimersByTimeAsync(310);
    form.pick(b);
    await vi.advanceTimersByTimeAsync(3000);
    expect(form.state()).toEqual({ server: b, picked: b, sent: [] });
  });

  it("follows a move made elsewhere", async () => {
    vi.useFakeTimers();
    const form = setup(100, 20);
    form.moveElsewhere(c);
    await vi.advanceTimersByTimeAsync(3000);
    expect(form.state()).toEqual({ server: c, picked: c, sent: [] });
    expect(form.saves.every((projectId) => projectId === c)).toBe(true);
  });

  it("follows a move elsewhere to a project the list never showed the form's save of", async () => {
    vi.useFakeTimers();
    const form = setup(100, 150);
    form.pick(b);
    await vi.advanceTimersByTimeAsync(50);
    form.pick(a);
    // A fetch started now shows A and arrives after both saves, so B never shows.
    await vi.advanceTimersByTimeAsync(40);
    form.refresh();
    await vi.advanceTimersByTimeAsync(3000);
    expect(form.saves).toEqual([b, a]);
    expect(form.state()).toEqual({ server: a, picked: a, sent: [] });
    form.moveElsewhere(b);
    await vi.advanceTimersByTimeAsync(3000);
    expect(form.state()).toEqual({ server: b, picked: b, sent: [] });
  });

  it("follows a move elsewhere to a project the server refused to the form", async () => {
    vi.useFakeTimers();
    const form = setup(100, 20, b);
    form.pick(b);
    await vi.advanceTimersByTimeAsync(150);
    form.pick(a);
    await vi.advanceTimersByTimeAsync(3000);
    form.moveElsewhere(b);
    await vi.advanceTimersByTimeAsync(3000);
    expect(form.state()).toEqual({ server: b, picked: b, sent: [] });
  });

  it("keeps a pick not saved yet over a move made elsewhere", () => {
    const next = botProjectSynced({ saved: a, sent: [], saving: false }, c, b);
    expect(next).toEqual({ sync: { saved: c, sent: [], saving: false }, picked: b });
  });
});
