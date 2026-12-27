import { EnvironmentId } from "@t3tools/contracts";
import type { Bot, TaskChange } from "@t3tools/tasks-contracts/v1";
import { describe, expect, it, vi } from "vite-plus/test";

import { createBotLists } from "./botList.ts";

const environmentId = EnvironmentId.make("bot-list-test");
const change = (patch: Partial<TaskChange>): TaskChange => ({
  kind: "changed",
  sequence: 1,
  taskIds: [],
  listChanged: false,
  runsChanged: false,
  rootThreadIds: [],
  ...patch,
});

function harness() {
  const answers: Array<PromiseWithResolvers<ReadonlyArray<Bot>>> = [];
  const onLoad = vi.fn();
  let emit: (change: TaskChange) => void = () => {};
  const lists = createBotLists({
    onLoad,
    reuseUnchanged: true,
    client: () => ({
      bots: {
        list: () => {
          const answer = Promise.withResolvers<ReadonlyArray<Bot>>();
          answers.push(answer);
          return answer.promise;
        },
      },
      tasks: {
        subscribe: (listener) => {
          emit = listener;
          return () => {};
        },
      },
    }),
  });
  return { answers, lists, onLoad, emit: (next: TaskChange) => emit(next) };
}

describe("bot lists", () => {
  it("answers a burst of changes during a load with one more request", async () => {
    const { answers, lists, emit } = harness();
    const changed = vi.fn();
    const stop = lists.subscribe(environmentId, changed);
    emit(change({ kind: "sync" }));
    emit(change({ runsChanged: true }));
    emit(change({ agentsChanged: true }));
    expect(answers).toHaveLength(1);
    answers[0]!.resolve([]);
    await answers[0]!.promise;
    await Promise.resolve();
    expect(answers).toHaveLength(2);
    answers[1]!.resolve([]);
    await answers[1]!.promise;
    expect(lists.read(environmentId).loaded).toBe(true);
    expect(changed).toHaveBeenCalledTimes(1);
    // Task edits never change bots.
    emit(change({ taskIds: ["task-1" as never], listChanged: true }));
    expect(answers).toHaveLength(2);
    stop();
  });

  it("discards queued work and late results after removal, even when the computer is re-added", async () => {
    const { answers, lists, onLoad, emit } = harness();
    const stop = lists.subscribe(environmentId, () => {});
    emit(change({ kind: "sync" }));
    answers[0]!.resolve([]);
    await answers[0]!.promise;
    expect(lists.readShown(environmentId)).toEqual([]);
    emit(change({ runsChanged: true }));
    emit(change({ agentsChanged: true }));
    lists.forget(environmentId);
    expect(lists.readShown(environmentId)).toBeNull();
    const stopNew = lists.subscribe(environmentId, () => {});
    stop();
    emit(change({ kind: "sync" }));
    answers[1]!.resolve([]);
    await answers[1]!.promise;
    expect(lists.readShown(environmentId)).toBeNull();
    expect(onLoad).toHaveBeenCalledTimes(1);
    expect(answers).toHaveLength(3);
    answers[2]!.resolve([]);
    await answers[2]!.promise;
    expect(lists.readShown(environmentId)).toEqual([]);
    stopNew();
  });
});
