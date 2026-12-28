import { ProjectId, ProviderInstanceId } from "@t3tools/contracts";
import { Bot } from "@t3tools/tasks-contracts/v1";
import * as Schema from "effect/Schema";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  changeBotForm,
  forgetBotForm,
  saveBotForm,
  syncBotForm,
  useBotFormChanges,
  useBotFormValues,
} from "./botFormStore";

const sheet = "bot-settings-sheet";
const teal = { shape: "capsule", color: "teal", accessory: "none" } as const;
const red = { ...teal, color: "red" } as const;
const opus = { instanceId: ProviderInstanceId.make("claudeAgent"), model: "claude-opus-5-5" };

const iris = Schema.decodeSync(Bot)({
  agent: {
    id: "bot-iris",
    projectId: null,
    name: "Iris",
    enabled: true,
    startStatuses: [],
    startTags: [],
    startRunStatuses: [],
    config: { role: "Helper", instructions: "Help me.", modelSelection: opus },
    createdAt: "2026-12-01T09:00:00.000Z",
    updatedAt: "2026-12-01T09:00:00.000Z",
  },
  appearance: teal,
  threadId: "iris-chat",
  projectId: "project-app",
  allowedProjectIds: ["project-app"],
});
const renamed = (name: string): Bot => ({ ...iris, agent: { ...iris.agent, name } });

function read<T>(useValue: (key: string) => T): T {
  let value: T | undefined;
  function Sheet() {
    value = useValue(sheet);
    return null;
  }
  renderToStaticMarkup(createElement(Sheet));
  return value!;
}
const changes = () => read(useBotFormChanges);

afterEach(() => forgetBotForm(sheet));

describe("the bot settings sheet's changes", () => {
  it("does not hide a second rename seen before the phone receives the first response", async () => {
    syncBotForm(sheet, iris);
    changeBotForm(sheet, { name: "Nova " });
    const request = Promise.withResolvers<Bot>();
    const saving = saveBotForm(sheet, changes(), () => request.promise);
    changeBotForm(sheet, { instructions: "Keep this change." });
    const queued = changes();
    // The snapshots can share a timestamp. Seeing our value acknowledges that field.
    syncBotForm(sheet, renamed("Nova"));
    syncBotForm(sheet, renamed("Zed"));
    request.resolve(renamed("Nova"));
    await saving;
    syncBotForm(sheet, renamed("Zed"));
    expect(read(useBotFormValues)).toMatchObject({
      name: "Zed",
      instructions: "Keep this change.",
    });
    const writes: unknown[] = [];
    await saveBotForm(sheet, queued, async (fields) => {
      writes.push(fields);
    });
    expect(writes).toEqual([{ instructions: "Keep this change." }]);
  });

  it("holds nothing for a field put back, so an edit made elsewhere shows and is not saved over", () => {
    syncBotForm(sheet, iris);
    changeBotForm(sheet, { name: "Iris T" });
    changeBotForm(sheet, { appearance: red });
    changeBotForm(sheet, { selection: { ...opus, model: "claude-haiku-5-5" } });
    changeBotForm(sheet, { projectId: ProjectId.make("project-site") });
    changeBotForm(sheet, { name: "Iris " });
    changeBotForm(sheet, { appearance: { ...teal } });
    changeBotForm(sheet, { selection: { ...opus } });
    expect(changes()).toEqual({ projectId: "project-site" });
    changeBotForm(sheet, { projectId: iris.projectId });
    expect(changes()).toEqual({});

    syncBotForm(sheet, { ...renamed("Nova"), appearance: red });
    changeBotForm(sheet, { runtimeMode: "approval-required" });
    expect(changes()).toEqual({ runtimeMode: "approval-required" });
    // What the model picker shows once a choice of its own is released.
    expect(read(useBotFormValues)).toMatchObject({ name: "Nova", selection: opus });
  });

  it("keeps a choice taken back while its save is on its way, until the computer shows it", async () => {
    syncBotForm(sheet, iris);
    changeBotForm(sheet, { appearance: red });
    const sent = Promise.withResolvers<void>();
    const saving = saveBotForm(sheet, changes(), () => sent.promise);
    changeBotForm(sheet, { appearance: teal });
    expect(changes()).toEqual({ appearance: teal });
    sent.resolve();
    await saving;
    // An edit made elsewhere arrives in a list loaded before the save.
    syncBotForm(sheet, renamed("Nova"));
    expect(changes()).toEqual({ appearance: teal });
    syncBotForm(sheet, { ...renamed("Nova"), appearance: red });
    expect(changes()).toEqual({ appearance: teal });

    await saveBotForm(sheet, changes(), async () => {});
    expect(changes()).toEqual({ appearance: teal });
    syncBotForm(sheet, renamed("Nova"));
    expect(changes()).toEqual({});
  });

  it("retries a reverted name after an older save arrives and the reversal fails", async () => {
    const original = {
      ...iris,
      agent: {
        ...iris.agent,
        config: { ...iris.agent.config, runtimeMode: "full-access" as const },
      },
    };
    syncBotForm(sheet, original);
    changeBotForm(sheet, { name: "Nova" });
    const first = Promise.withResolvers<void>();
    const sending = saveBotForm(sheet, changes(), () => first.promise);
    changeBotForm(sheet, { name: "Iris" });
    first.resolve();
    await sending;
    const revert = Promise.withResolvers<void>();
    const reverting = saveBotForm(sheet, changes(), () => revert.promise);
    changeBotForm(sheet, { runtimeMode: "approval-required" });
    syncBotForm(sheet, { ...original, agent: { ...original.agent, name: "Nova" } });
    revert.reject(new Error("Busy"));
    await expect(reverting).rejects.toThrow("Busy");
    const wanted = { name: "Iris", runtimeMode: "approval-required" };
    expect(changes()).toEqual(wanted);
    const writes: unknown[] = [];
    await saveBotForm(sheet, changes(), async (fields) => {
      writes.push(fields);
    });
    expect(writes).toEqual([wanted]);
    syncBotForm(sheet, {
      ...iris,
      agent: { ...iris.agent, config: { ...iris.agent.config, runtimeMode: "approval-required" } },
    });
    expect(changes()).toEqual({});
  });

  it("releases a choice taken back while the computer refuses its save", async () => {
    syncBotForm(sheet, iris);
    changeBotForm(sheet, { appearance: red, name: "Iris Two" });
    const refused = Promise.withResolvers<void>();
    const saving = saveBotForm(sheet, changes(), () => refused.promise);
    changeBotForm(sheet, { appearance: teal });
    refused.reject(new Error("Wait until the bot is idle."));
    await expect(saving).rejects.toThrow("idle");
    expect(changes()).toEqual({ name: "Iris Two" });
  });

  it("keeps every choice of a new bot, and nothing once the sheet closes during a save", async () => {
    changeBotForm(sheet, { name: "Iris", appearance: teal });
    changeBotForm(sheet, { name: "" });
    expect(changes()).toEqual({ name: "", appearance: teal });

    const sent = Promise.withResolvers<void>();
    const saving = saveBotForm(sheet, changes(), () => sent.promise);
    forgetBotForm(sheet);
    sent.resolve();
    await saving;
    expect(changes()).toEqual({});
    expect(read(useBotFormValues)).toEqual({});
  });
});
