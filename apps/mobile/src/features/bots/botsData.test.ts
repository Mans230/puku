import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

const requests = vi.hoisted(() => ({ list: 0, ids: [] as string[] }));

vi.mock("../tasks/tasksRpc", () => ({
  readTasksAccess: () => ({ availability: "enabled", canReadAgents: true }),
  subscribeTasksAccess: () => () => {},
  readTasksClient: (id: string) => ({
    bots: {
      list: async () => {
        requests.list += 1;
        requests.ids.push(id);
        return [];
      },
    },
    // A task stream still waiting out its retry delay: it announces nothing.
    tasks: { subscribe: () => () => {} },
  }),
}));
vi.mock("./savedBotLists", () => ({
  savedBotLists: { read: () => null, save: () => {}, subscribe: () => () => {}, version: () => 0 },
}));
vi.mock("../../state/workspace", () => ({ useWorkspaceEnvironments: () => [] }));

const { chatsBotEnvironmentIds, subscribeBotLists } = await import("./botsData");

describe("bot lists across a lost connection", () => {
  it("keeps a saved computer eligible offline but ignores a stale selection after removal", () => {
    const computer = EnvironmentId.make("offline");
    const other = EnvironmentId.make("other");
    const saved = [{ environmentId: computer }, { environmentId: other }];
    expect(chatsBotEnvironmentIds(saved, computer)).toEqual([computer]);
    expect(chatsBotEnvironmentIds(saved, null)).toEqual([computer, other]);
    expect(chatsBotEnvironmentIds([{ environmentId: other }], computer)).toEqual([]);
    expect(chatsBotEnvironmentIds([], computer)).toEqual([]);
  });

  it("reloads a computer's list when it comes back, without waiting for its task stream", () => {
    const listener = () => {};
    const stopOther = subscribeBotLists("env-other", "env-other", listener);
    subscribeBotLists("env-a", "env-a", listener)();
    subscribeBotLists("env-a", "", listener)();
    expect(requests.list).toBe(0);
    const stop = subscribeBotLists("env-a", "env-a", listener);
    expect(requests.list).toBe(1);
    expect(requests.ids).toEqual(["env-a"]);
    stop();
    stopOther();
  });

  it("leaves a computer's first connection to its task stream", () => {
    const listener = () => {};
    const before = requests.list;
    subscribeBotLists("env-b", "", listener)();
    subscribeBotLists("env-b", "env-b", listener)();
    expect(requests.list).toBe(before);
  });
});
