import { EnvironmentId } from "@t3tools/contracts";
import { Bot } from "@t3tools/tasks-contracts/v1";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { createSavedBotLists } from "./savedBotLists";

const here = EnvironmentId.make("env-here");
const decodeBot = Schema.decodeSync(Bot);
const encodeList = Schema.encodeSync(
  Schema.fromJsonString(Schema.Struct({ environmentId: Schema.String, bots: Schema.Array(Bot) })),
);

const bot = (name: string) =>
  decodeBot({
    agent: {
      id: `bot-${name.toLowerCase()}`,
      projectId: "project-app",
      name,
      enabled: true,
      startStatuses: [],
      startTags: [],
      startRunStatuses: [],
      config: {
        role: name,
        instructions: "Help.",
        modelSelection: { instanceId: "claudeAgent", model: "claude-opus-5-5" },
      },
      createdAt: "2026-12-01T09:00:00.000Z",
      updatedAt: "2026-12-01T09:00:00.000Z",
    },
    threadId: `chat-${name.toLowerCase()}`,
    projectId: "project-app",
    allowedProjectIds: [],
  });

const nova = bot("Nova");
const researcher = bot("Researcher");

function harness(stored: Record<string, string> = {}) {
  const loaded = Promise.withResolvers<ReadonlyArray<string>>();
  const writes: Array<[EnvironmentId, string]> = [];
  const lists = createSavedBotLists({
    loadAll: () => loaded.promise,
    save: async (environmentId, payload) => {
      writes.push([environmentId, payload]);
      stored[environmentId] = payload;
    },
  });
  let changes = 0;
  lists.subscribe([here], () => {
    changes += 1;
  });
  /** Ends the launch read with what was stored before it. */
  const finishLoad = async () => {
    loaded.resolve(Object.values(stored));
    await loaded.promise;
    await Promise.resolve();
  };
  return { lists, writes, stored, finishLoad, changes: () => changes };
}

const storedList = (bots: ReadonlyArray<Bot>) => encodeList({ environmentId: here, bots });

describe("saved bot lists", () => {
  it("shows the list saved at the last launch before the computer answers", async () => {
    const first = harness();
    first.lists.save(here, [nova, researcher]);
    expect(first.writes).toHaveLength(1);

    const next = harness({ ...first.stored });
    expect(next.lists.read(here)).toBeNull();
    await next.finishLoad();
    expect(next.lists.read(here)?.map((entry) => entry.agent.name)).toEqual(["Nova", "Researcher"]);
    expect(next.changes()).toBe(1);
  });

  it("replaces the saved list with a refreshed one, so a removed bot disappears", async () => {
    const { lists, writes, changes } = harness();
    lists.save(here, [nova, researcher]);
    lists.save(here, [nova]);
    expect(lists.read(here)).toEqual([nova]);
    // An unchanged list is not written again.
    lists.save(here, [nova]);
    expect(changes()).toBe(2);
    await lists.forget(here);
    expect(writes).toHaveLength(2);
  });

  it("keeps other computers out of a focused bot page and drains writes before removal", async () => {
    const elsewhere = EnvironmentId.make("elsewhere");
    const first = Promise.withResolvers<void>();
    const written: string[] = [];
    const lists = createSavedBotLists({
      loadAll: async () => [],
      save: async (id, payload) => {
        if (id !== here) return;
        if (payload === storedList([nova])) await first.promise;
        written.push(payload);
      },
    });
    let changes = 0;
    const stop = lists.subscribe([here], () => changes++);
    lists.save(elsewhere, [nova]);
    expect(changes).toBe(0);
    expect(lists.version(here)).toBe(0);
    lists.save(here, [nova]);
    lists.save(here, [researcher]);
    const clearing = lists.forget(here).then(() => written.push("removed"));
    expect(lists.read(here)).toBeNull();
    expect(written).toEqual([]);
    expect(changes).toBe(3);
    stop();
    first.resolve();
    await clearing;
    expect(written).toEqual([storedList([nova]), storedList([researcher]), "removed"]);
    lists.save(here, []);
    expect(changes).toBe(3);
    await lists.forget(here);
  });

  it("keeps a list that loads after a fresher one from replacing it", async () => {
    const { lists, finishLoad } = harness({ [here]: storedList([nova, researcher]) });
    lists.save(here, [nova]);
    await finishLoad();
    expect(lists.read(here)).toEqual([nova]);
  });

  it("forgets a removed computer's list", async () => {
    const { lists, finishLoad } = harness({ [here]: storedList([nova]) });
    await lists.forget(here);
    await finishLoad();
    expect(lists.read(here)).toBeNull();
    lists.save(here, [researcher]);
    await lists.forget(here);
    expect(lists.read(here)).toBeNull();
  });

  it("ignores a saved list it cannot read", async () => {
    const { lists, finishLoad } = harness({ [here]: "not json" });
    await finishLoad();
    expect(lists.read(here)).toBeNull();
  });
});
