import { TurnItemId } from "@t3tools/contracts";
import { TaskError } from "@t3tools/tasks-contracts/v1";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
// oxlint-disable-next-line t3code/no-raw-mcp-registration -- registers nothing: only hides memory tools and sends tools/list_changed
import { McpSchema, McpServer } from "effect/ai";
import {
  McpInvocationContext,
  McpToolAccess,
  registerThreadSendGate,
  registerToolCallGate,
  registerToolSearchFilter,
  resultToolkitRegistration,
  ThreadManagementService,
} from "../../../../apps/server/src/extensionApi.ts";
import { agentManagedMemory, BotService } from "./BotService.ts";
import { BotMentions } from "./BotMentions.ts";
import { botTurnRefusal, isGroupThread } from "./BotTurnOrigin.ts";
import { BotToolkit } from "./BotToolDefinitions.ts";
import { TaskRepository } from "../persistence/TaskRepository.ts";

const isTaskError = Schema.is(TaskError);

const handlers = McpToolAccess.toLayer(
  BotToolkit,
  Effect.gen(function* () {
    const bots = yield* BotService;
    const mentions = yield* BotMentions;
    const repository = yield* TaskRepository;
    const threads = yield* ThreadManagementService;
    const caller = Effect.fn("BotMcpTools.caller")(function* (write: boolean) {
      const invocation = yield* McpInvocationContext;
      if (!invocation.thread)
        return yield* new TaskError({ message: "This tool needs a bot's calling thread." });
      const { threadId } = invocation.thread;
      const bot = yield* bots.forThread(threadId);
      if (!bot) return yield* new TaskError({ message: "This chat does not belong to a bot." });
      const { thread } = yield* threads.getThreadRecords(threadId, []);
      if (write && thread.interactionMode === "plan")
        return yield* new TaskError({
          message: "Memory and task writes are unavailable in plan mode.",
        });
      if (bot.threadId !== threadId && thread.projectId !== bot.projectId)
        return yield* new TaskError({
          message: `This chat is in a project ${bot.agent.name} isn't set up for, so its memory and tasks are unavailable here. Ask the user to open the bot's settings and choose its working project again.`,
        });
      return { bot, thread };
    });
    // A client can still call a tool it listed before the bot's memory mode changed.
    const memoryCaller = Effect.fn("BotMcpTools.memoryCaller")(function* (write: boolean) {
      const called = yield* caller(write);
      if (called.bot.memoryMode === "agent") return yield* agentManagedMemory(called.bot);
      return called;
    });
    const permanent = Effect.fn("BotMcpTools.permanent")(function* (write: boolean) {
      const { bot, thread } = yield* caller(write);
      const invocation = yield* McpInvocationContext;
      if (
        invocation.client ||
        invocation.thread?.subagent ||
        bot.threadId !== thread.id ||
        thread.projectId !== bot.projectId ||
        bot.agent.archivedAt !== null ||
        !bot.agent.enabled
      )
        return yield* new TaskError({
          message: "Use an active bot's permanent chat for bot messages.",
        });
      return { bot, runtimeModeCeiling: invocation.runtimeModeCeiling };
    });
    const participant = Effect.fn("BotMcpTools.participant")(function* (
      write: boolean,
      requested?: string | null,
    ) {
      const invocation = yield* McpInvocationContext;
      const threadId = invocation.thread?.threadId;
      if (!threadId || !isGroupThread(threadId))
        return { ...(yield* permanent(write)), groupId: requested ?? undefined };
      const shared = yield* mentions.groupForThread(threadId);
      if (
        !shared ||
        invocation.client ||
        invocation.thread?.subagent ||
        (requested != null && requested !== shared.group.id)
      )
        return yield* new TaskError({ message: "Use the group you are speaking in." });
      const { thread } = yield* threads.getThreadRecords(threadId, []);
      if (
        thread.projectId !== shared.group.projectId ||
        thread.archivedAt ||
        thread.deletedAt ||
        (write && thread.interactionMode === "plan")
      )
        return yield* new TaskError({ message: "This group can't send work in its current mode." });
      return {
        bot: { ...shared.bot, threadId },
        groupId: shared.group.id,
        runtimeModeCeiling: invocation.runtimeModeCeiling,
      };
    });
    const result = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.match({
          onFailure: (cause) =>
            new McpSchema.CallToolResult({
              isError: true,
              content: [
                {
                  type: "text",
                  // Agents read the plain sentence first, then the exact reason.
                  text: isTaskError(cause)
                    ? cause.message
                    : `Puku couldn't read or save the bot's data. Try again.${cause instanceof Error ? `\nDetails: ${cause.message}` : ""}`,
                },
              ],
            }),
          onSuccess: (value) =>
            new McpSchema.CallToolResult({
              content: [{ type: "text", text: JSON.stringify(value) }],
            }),
        }),
      );
    return {
      bot_introduce: McpToolAccess.writes((input) =>
        result(
          Effect.gen(function* () {
            const { bot } = yield* permanent(false);
            return yield* bots.saveIntro(bot.threadId, input);
          }),
        ),
      ),
      bot_peers: McpToolAccess.readsAsCaller(({ groupId }) =>
        result(
          Effect.gen(function* () {
            const member = yield* participant(false, groupId);
            return yield* mentions.peers(
              member.bot.agent.id,
              member.bot.projectId,
              member.groupId ?? null,
            );
          }),
        ),
      ),
      bot_message: McpToolAccess.writes(({ groupId, recipientId, requestId, text, followUpTo }) =>
        result(
          Effect.gen(function* () {
            const { bot, runtimeModeCeiling, groupId: group } = yield* participant(true, groupId);
            return yield* mentions.sendMessage(
              {
                senderId: bot.agent.id,
                recipientId,
                requestId,
                text,
                ...(group == null ? {} : { groupId: group }),
              },
              { threadId: bot.threadId, runtimeModeCeiling, ...(followUpTo && { followUpTo }) },
            );
          }),
        ),
      ),
      bot_wait: McpToolAccess.readsAsCaller(({ messageId, messageIds }) =>
        result(
          Effect.gen(function* () {
            const { bot } = yield* participant(false);
            if (messageId !== undefined && messageIds === undefined)
              return yield* mentions.wait(bot, messageId);
            if (!messageIds || messageId !== undefined)
              return yield* new TaskError({
                message: "Supply messageId or messageIds, one at a time.",
              });
            return yield* Effect.forEach(
              [...new Set(messageIds)],
              (id) =>
                mentions.wait(bot, id).pipe(
                  Effect.match({
                    onSuccess: (outcome) => ({ messageId: id, ...outcome }),
                    onFailure: () => ({
                      messageId: id,
                      status: "failed",
                      reason: "No reply is available for this message.",
                    }),
                  }),
                ),
              { concurrency: 8 },
            );
          }),
        ),
      ),
      bot_group_memory: McpToolAccess.readsAsCaller(() =>
        result(
          Effect.gen(function* () {
            const { bot } = yield* participant(false);
            return yield* mentions.groupMemory(bot.threadId);
          }),
        ),
      ),
      bot_group_remember: McpToolAccess.writes(({ text }) =>
        result(
          Effect.gen(function* () {
            const { bot } = yield* participant(true);
            return yield* mentions.groupMemory(bot.threadId, text);
          }),
        ),
      ),
      bot_memory: McpToolAccess.readsAsCaller((input) =>
        result(
          Effect.gen(function* () {
            const { bot } = yield* memoryCaller(false);
            return yield* bots.memoryPage(bot.agent.id, input.offset ?? 0);
          }),
        ),
      ),
      bot_memory_search: McpToolAccess.readsAsCaller((input) =>
        result(
          Effect.gen(function* () {
            const { bot } = yield* memoryCaller(false);
            return yield* bots.searchMemory(bot.agent.id, input.query, input.offset ?? 0);
          }),
        ),
      ),
      bot_remember: McpToolAccess.writes((input) =>
        result(
          Effect.gen(function* () {
            const { bot, thread } = yield* memoryCaller(true);
            // Task runs read untrusted pages and repositories; the bot's chat decides what stays.
            if (
              Option.isSome(yield* repository.findLatestAgentRunByThreadId({ threadId: thread.id }))
            )
              return yield* new TaskError({
                message:
                  "Background task runs cannot save memories. Put what is worth remembering in the run's result; the bot decides in its chat.",
              });
            return yield* bots.remember(
              {
                agentId: bot.agent.id,
                id: input.id,
                text: input.text,
                ...(input.inclusion ? { inclusion: input.inclusion } : {}),
                projectId: null,
                source: `chat:${thread.id}`,
              },
              "bot",
              undefined,
              bot.threadId,
            );
          }),
        ),
      ),
      bot_forget: McpToolAccess.writes((input) =>
        result(
          Effect.gen(function* () {
            const { bot, thread } = yield* memoryCaller(true);
            if (
              Option.isSome(yield* repository.findLatestAgentRunByThreadId({ threadId: thread.id }))
            )
              return yield* new TaskError({
                message:
                  "Background task runs cannot remove memories. Ask the user in the bot's chat.",
              });
            yield* bots.forget(bot.agent.id, input.id, "bot", undefined, bot.threadId);
            return { forgotten: input.id };
          }),
        ),
      ),
      bot_history_search: McpToolAccess.readsAsCaller((input) =>
        result(
          Effect.gen(function* () {
            const { bot } = yield* caller(false);
            const found = yield* threads.searchThread({
              threadId: bot.threadId,
              query: input.query,
              ...(input.index == null ? {} : { index: input.index }),
            });
            return {
              ...found,
              ...(found.match === null
                ? {}
                : {
                    page: yield* threads.getTimelinePage(bot.threadId, {
                      itemId: TurnItemId.make(found.match.entryId),
                      view: "messages",
                      limit: 20,
                    }),
                  }),
            };
          }),
        ),
      ),
      bot_assign: McpToolAccess.writes((input) =>
        result(
          Effect.gen(function* () {
            // An omitted recipient still creates agent work under this turn's permissions.
            const { bot, groupId, runtimeModeCeiling } = yield* participant(true, input.groupId);
            return yield* mentions.assign(
              {
                senderId: bot.agent.id,
                recipientId: input.recipientId ?? bot.agent.id,
                ...(groupId && { groupId }),
                requestId: input.requestId,
                title: input.title,
                description: input.description,
              },
              { threadId: bot.threadId, runtimeModeCeiling },
            );
          }),
        ),
      ),
    };
  }),
);
const memoryTools = new Set(["bot_memory", "bot_memory_search", "bot_remember", "bot_forget"]);

/**
 * Only a bot's chat and task runs get these tools, and a bot whose agent keeps its own memory gets
 * no memory tools there: they are hidden from lists and `tool_search`, and refused when called.
 * Product tools take no local middleware, so the check is global and passes every other tool at once.
 */
const memoryToolShown = (bots: BotService["Service"]) =>
  // Untraced: it runs once per tool on every list request.
  Effect.fnUntraced(function* (target: string) {
    if (target === "bot_group_memory" || target === "bot_group_remember") {
      const thread = Option.getOrUndefined(
        yield* Effect.serviceOption(McpInvocationContext),
      )?.thread;
      return (
        thread !== undefined &&
        !thread.subagent &&
        (target === "bot_group_memory"
          ? isGroupThread(thread.threadId)
          : thread.threadId.startsWith("bot-group:"))
      );
    }
    const memory = memoryTools.has(target);
    if (!memory && target !== "bot_history_search" && target !== "bot_introduce") return true;
    const scope = yield* Effect.serviceOption(McpInvocationContext);
    const thread = Option.getOrUndefined(scope)?.thread;
    if (thread === undefined) return true;
    if (isGroupThread(thread.threadId)) return false;
    return yield* bots.forThread(thread.threadId).pipe(
      Effect.map((bot) => bot !== null && (!memory || bot.memoryMode !== "agent")),
      Effect.orElseSucceed(() => true),
    );
  });

const MemoryToolVisibility = Layer.mergeAll(
  McpServer.visibility(
    Effect.map(BotService, (bots) => {
      const shown = memoryToolShown(bots);
      return ({ target }: McpServer.MiddlewareOptions) => shown(target);
    }),
    { global: true },
  ),
  Layer.effectDiscard(
    Effect.flatMap(BotService, (bots) => registerToolSearchFilter(memoryToolShown(bots))),
  ),
  // A switch applies on the bot's next turn: open sessions list their tools again.
  Layer.effectDiscard(
    Effect.gen(function* () {
      const bots = yield* BotService;
      const server = yield* McpServer.McpServer;
      yield* bots.memoryModeChanges.pipe(
        Stream.runForEach(() =>
          server.notifications["notifications/tools/list_changed"]({}).pipe(Effect.ignore),
        ),
        Effect.forkScoped,
      );
    }),
  ),
);

/**
 * Peer requests are untrusted. Enforce access on each call, including group questions.
 * The session also serves the user's turns and many clients list tools only once.
 */
const PeerTurnGate = Layer.effectDiscard(
  Effect.gen(function* () {
    const threads = yield* ThreadManagementService;
    const bots = yield* BotService;
    yield* registerThreadSendGate({
      refusal: bots.threadSendRefusal,
      isBot: bots.isBotSender,
      recordSpawn: bots.recordSpawn,
      recordSchedule: bots.recordSchedule,
      recordScheduledSpawn: bots.recordScheduledSpawn,
    });
    // Removing a bot does not change the origin of a queued or running turn.
    // bot_message remains a write. Its handler checks the active peer turn's user-rooted
    // group, member ids, permissions, ancestors and shared budget before any send.
    yield* registerToolCallGate(
      ({ threadId }, name) => botTurnRefusal(threads, threadId, name),
      ["bot_message"],
    );
  }),
);

export const BotMcpToolsLive = Layer.mergeAll(
  resultToolkitRegistration(BotToolkit, handlers),
  MemoryToolVisibility,
  PeerTurnGate,
);
