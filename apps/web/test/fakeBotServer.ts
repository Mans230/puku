import {
  BOTS_RPC_METHODS,
  TASKS_RPC_METHODS,
  TaskError,
  type Bot,
  type BotCoordinateInput,
  type BotGroup,
  type BotGroupWriteInput,
  type BotMessageInput,
} from "@t3tools/tasks-contracts/v1";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { __setTasksServerForTests } from "../../../packages/tasks-web/src/environmentApi";

/** The browser test uses the real Tasks client. Only the RPC transport is in memory. */
export function installBotServer(
  bots: readonly Bot[],
  options?: { readonly interruptFirstMessage?: boolean },
) {
  const data = {
    bots,
    groups: [] as BotGroup[],
    sent: [] as BotMessageInput[],
    brief: null as BotCoordinateInput | null,
  };
  const handlers = {
    [TASKS_RPC_METHODS.runCounts]: () => Effect.succeed({}),
    [TASKS_RPC_METHODS.subscribe]: () =>
      Stream.concat(Stream.make({ kind: "sync", sequence: 0 }), Stream.never),
    [BOTS_RPC_METHODS.list]: () => Effect.succeed(bots),
    [BOTS_RPC_METHODS.groups]: () => Effect.succeed(data.groups),
    [BOTS_RPC_METHODS.saveGroup]: (input: BotGroupWriteInput) =>
      Effect.sync(() => {
        const now = "2026-01-01T00:00:00.000Z";
        const group = { ...input, createdAt: now, updatedAt: now };
        data.groups = [group];
        return group;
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
  };
  const server = __setTasksServerForTests((execute) =>
    Effect.runPromise(execute(handlers as never)),
  );
  return Object.assign(data, server);
}
