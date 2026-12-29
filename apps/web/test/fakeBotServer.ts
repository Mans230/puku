import { ThreadId } from "@t3tools/contracts";
import {
  BOTS_RPC_METHODS,
  TASKS_RPC_METHODS,
  TaskError,
  type Bot,
  type BotCoordinateInput,
  type BotGroup,
  type BotGroupAction,
  type BotGroupMessage,
  type BotGroupWriteInput,
  type BotIntroduceInput,
  type BotMemory,
  type BotMemoryWriteInput,
  type BotMessageInput,
  type BotWriteInput,
} from "@t3tools/tasks-contracts/v1";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { __setTasksServerForTests } from "../../../packages/tasks-web/src/environmentApi";

/** The browser test uses the real Tasks client. Only the RPC transport is in memory. */
export function installBotServer(
  bots: readonly Bot[],
  options?: {
    readonly interruptFirstMessage?: boolean;
    /** The bot a save returns and the list then holds; without it, saving is refused. */
    readonly created?: Bot;
    /** The server predates archived facts and switching a fact's inclusion. */
    readonly withoutMemoryReview?: boolean;
    /** Answers for methods this server does not fake itself. */
    readonly methods?: Readonly<Record<string, (input: never) => unknown>>;
  },
) {
  const listeners = new Set<() => void>();
  const data = {
    bots,
    groups: [] as BotGroup[],
    opened: [] as Array<{ id: string; action?: BotGroupAction }>,
    sent: [] as BotMessageInput[],
    brief: null as BotCoordinateInput | null,
    feed: [] as BotGroupMessage[],
    saved: [] as BotWriteInput[],
    introduced: [] as BotIntroduceInput[],
    memory: [] as BotMemory[],
    remembered: [] as BotMemoryWriteInput[],
    /** A phone can change a fact between the desktop's read and its write. */
    memoryOnNextWrite: null as BotMemory[] | null,
    archived: [] as BotMemory[],
    /** Tells connected pages that a bot or a group changed. */
    publishAgentsChanged: () => {
      sequence++;
      for (const listener of listeners) listener();
    },
  };
  let saves = 0;
  let sequence = 0;
  const handlers = {
    [TASKS_RPC_METHODS.runCounts]: () => Effect.succeed({ runCounts: [] }),
    [TASKS_RPC_METHODS.subscribe]: () =>
      Stream.concat(
        Stream.make({ kind: "sync", sequence: 0 }),
        Stream.callback((queue) =>
          Effect.acquireRelease(
            Effect.sync(() => {
              const listener = () => {
                Queue.offerUnsafe(queue, { kind: "changed", sequence, agentsChanged: true });
              };
              listeners.add(listener);
              return listener;
            }),
            (listener) => Effect.sync(() => listeners.delete(listener)),
          ),
        ),
      ),
    [BOTS_RPC_METHODS.list]: () => Effect.succeed(data.bots),
    [BOTS_RPC_METHODS.memory]: () => Effect.sync(() => data.memory),
    [BOTS_RPC_METHODS.remember]: (input: BotMemoryWriteInput) =>
      Effect.suspend(() => {
        data.remembered.push(input);
        if (data.memoryOnNextWrite) {
          data.memory = data.memoryOnNextWrite;
          data.memoryOnNextWrite = null;
        }
        const previous = data.memory.find((entry) => entry.id === input.id);
        if (!previous || previous.updatedAt !== input.expectedUpdatedAt)
          return Effect.fail(
            new TaskError({ code: "bot_memory_conflict", message: "Memory changed" }),
          );
        const saved = { ...previous, text: input.text, updatedAt: "2026-03-01T00:00:00.000Z" };
        data.memory = data.memory.map((entry) => (entry === previous ? saved : entry));
        return Effect.succeed(saved);
      }),
    ...(options?.withoutMemoryReview
      ? {}
      : {
          [BOTS_RPC_METHODS.archivedMemory]: () => Effect.sync(() => data.archived),
          [BOTS_RPC_METHODS.restoreMemory]: ({ id }: { id: string }) =>
            Effect.sync(() => {
              const entry = data.archived.find((fact) => fact.id === id)!;
              data.archived = data.archived.filter((fact) => fact !== entry);
              data.memory = [...data.memory, entry];
              return entry;
            }),
          [BOTS_RPC_METHODS.setMemoryInclusion]: ({
            id,
            inclusion,
          }: Pick<BotMemory, "id" | "inclusion">) =>
            Effect.sync(() => {
              data.memory = data.memory.map((fact) =>
                fact.id === id ? { ...fact, inclusion } : fact,
              );
              return data.memory.find((fact) => fact.id === id);
            }),
        }),
    [BOTS_RPC_METHODS.save]: (input: BotWriteInput) => {
      const created = options?.created;
      if (created === undefined) return Effect.fail(new TaskError({ message: "Saving is off" }));
      data.saved.push(input);
      data.bots = [created];
      return Effect.succeed(created);
    },
    [BOTS_RPC_METHODS.introduce]: (input: BotIntroduceInput) =>
      Effect.sync(() => {
        data.introduced.push(input);
      }),
    [BOTS_RPC_METHODS.groupFeed]: () => Effect.sync(() => data.feed),
    [BOTS_RPC_METHODS.groups]: () => Effect.succeed(data.groups),
    [BOTS_RPC_METHODS.openGroup]: ({ id, action }: { id: string; action?: BotGroupAction }) =>
      Effect.sync(() => {
        data.opened.push(action ? { id, action } : { id });
        const current = data.groups.find((item) => item.id === id);
        if (!current) throw new Error("Missing group");
        const threadId =
          action && action.type !== "compact"
            ? ThreadId.make(`bot-group:${id}:${++saves}`)
            : (current.threadId ?? ThreadId.make("bot-group:" + id));
        data.groups = data.groups.map((group) =>
          group === current ? { ...group, threadId } : group,
        );
        return threadId;
      }),
    [BOTS_RPC_METHODS.saveGroup]: ({ expectedUpdatedAt, ...input }: BotGroupWriteInput) =>
      Effect.suspend(() => {
        const current = data.groups.find((group) => group.id === input.id);
        if (expectedUpdatedAt !== undefined && expectedUpdatedAt !== (current?.updatedAt ?? null))
          return Effect.fail(new TaskError({ message: "This group changed" }));
        const updatedAt = `2026-02-01T00:00:0${++saves}.000Z`;
        const group = {
          ...current,
          ...input,
          createdAt: current?.createdAt ?? updatedAt,
          updatedAt,
        };
        data.groups = [group];
        return Effect.succeed(group);
      }),
    [BOTS_RPC_METHODS.removeGroup]: ({ id }: { id: string }) =>
      Effect.sync(() => {
        data.groups = data.groups.filter((group) => group.id !== id);
      }),
    [BOTS_RPC_METHODS.sendMessage]: (input: BotMessageInput) => {
      data.sent.push(input);
      return options?.interruptFirstMessage && data.sent.length === 1
        ? Effect.fail(new TaskError({ message: "Connection interrupted" }))
        : Effect.succeed({ threadId: "reply-chat", messageId: "message" });
    },
    [BOTS_RPC_METHODS.coordinate]: (input: BotCoordinateInput) =>
      Effect.sync(() => {
        data.brief = input;
        return { threadId: "president-chat", messageId: "brief" };
      }),
    ...options?.methods,
  };
  // Any other method answers as a server that predates it.
  const methods = new Proxy(handlers as Record<string, unknown>, {
    get: (target, method: string) =>
      target[method] ?? (() => Effect.die(`Unknown request tag: ${method}`)),
  });
  const server = __setTasksServerForTests((execute) =>
    Effect.runPromise(execute(methods as never)),
  );
  return Object.assign(data, server);
}
