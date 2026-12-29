import {
  OrchestratorMcpFailure,
  type ProviderInstanceId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import type {
  BotConnectionKind,
  BotConnectionReplyPolicy,
  BotConnectionScope,
} from "@t3tools/tasks-contracts/v1";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
// oxlint-disable-next-line t3code/no-raw-mcp-registration -- only adds a visibility check to tools/list
import { McpSchema, McpServer, type Tool } from "effect/ai";

import {
  isActiveRun,
  McpInvocationContext,
  McpToolAccess,
  registerToolCallGate,
  registerToolSearchFilter,
  resultToolkitRegistration,
  ThreadManagementService,
} from "../../../../apps/server/src/extensionApi.ts";
import {
  botTurnRefusal,
  isMemberThread,
  isPeerRequest,
  isWelcome,
  turnOrigin,
} from "../bots/BotTurnOrigin.ts";
import { BotConnectionBrokerError } from "./BotConnectionBroker.ts";
import { BOT_APP_TOOL_NAMES, BotConnectionToolkit } from "./BotConnectionToolDefinitions.ts";

type ToolName = (typeof BOT_APP_TOOL_NAMES)[number];
type Input<Name extends ToolName> = Tool.Parameters<(typeof BotConnectionToolkit.tools)[Name]>;

export interface BotConnectionToolContext {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly providerInstanceId: ProviderInstanceId;
  readonly clientKind: "thread";
}

type Operation<Params> = (
  caller: BotConnectionToolContext,
  input: Params,
) => Effect.Effect<unknown, Error>;

export class BotConnectionToolBroker extends Context.Service<
  BotConnectionToolBroker,
  {
    /** Resolve the active bot and eligible connections afresh. Each operation enforces its own grants. */
    readonly authorize: (caller: BotConnectionToolContext) => Effect.Effect<
      {
        readonly scope: BotConnectionScope;
        readonly hasEligibleConnections: boolean;
        readonly replyPolicy?: BotConnectionReplyPolicy | null;
      } | null,
      Error
    >;
    readonly listConnections: (
      caller: BotConnectionToolContext,
    ) => Effect.Effect<ReadonlyArray<{ readonly kind: BotConnectionKind }>, Error>;
    readonly searchOperations: Operation<Input<"bot_app_search">>;
    readonly describeOperation: Operation<Input<"bot_app_describe">>;
    readonly invokeOperation: Operation<
      Input<"bot_app_call"> & { readonly arguments: Readonly<Record<string, unknown>> }
    >;
    readonly replyInbound: Operation<Input<"bot_app_reply">>;
  }
>()("@t3tools/tasks-server/botConnections/BotConnectionMcpTools/BotConnectionToolBroker") {}

const toolNames: ReadonlySet<string> = new Set(BOT_APP_TOOL_NAMES);
const denied = "This bot connection tool is unavailable in the current turn.";
const encode = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const isBrokerError = Schema.is(BotConnectionBrokerError);

function failureMessage(error: unknown) {
  if (isBrokerError(error)) {
    if (error.code === "WRITE_AMBIGUOUS")
      return "The write may have succeeded. Check the destination and connection activity before taking further action. Do not resend with a new requestId.";
    if (error.code === "WRITE_IN_PROGRESS")
      return "This write is already pending. Check connection activity for its outcome. Do not submit it again.";
  }
  return "Puku couldn't complete the bot connection request. Check its activity before retrying.";
}

export const BotConnectionMcpToolsLive = Layer.unwrap(
  Effect.gen(function* () {
    const broker = yield* BotConnectionToolBroker;
    const threads = yield* ThreadManagementService;

    const authorize = Effect.fn("BotConnectionMcpTools.authorize")(
      function* (invocation: McpInvocationContext["Service"]) {
        const { thread: source, client } = invocation;
        if (!source || client || source.subagent || isMemberThread(source.threadId)) return null;
        const { threadId, providerInstanceId } = source;
        // The MCP credential spans turns. Bind it to exactly one active run of the same provider.
        const { thread, runs } = yield* threads.getThreadRecords(threadId, ["runs"], {
          runStatuses: ["preparing", "starting", "running", "waiting"],
        });
        const active = runs.filter(isActiveRun);
        const [run] = active;
        if (
          !run ||
          active.length !== 1 ||
          run.threadId !== threadId ||
          run.providerInstanceId !== providerInstanceId ||
          thread.id !== threadId ||
          thread.providerInstanceId !== providerInstanceId ||
          thread.archivedAt !== null ||
          thread.deletedAt !== null ||
          thread.linkOrigin ||
          thread.interactionMode === "plan"
        )
          return null;
        const caller: BotConnectionToolContext = {
          threadId,
          runId: run.id,
          providerInstanceId,
          clientKind: "thread",
        };
        const access = yield* broker.authorize(caller);
        if (!access?.hasEligibleConnections) return null;
        const origin = yield* turnOrigin(threads, run);
        if (isPeerRequest(origin) || isWelcome(origin)) return null;
        return {
          caller,
          canReply: access.scope === "inbound" && access.replyPolicy === "auto-reply",
        };
      },
      Effect.orElseSucceed(() => null),
    );

    const allowed = (name: string, access: Effect.Success<ReturnType<typeof authorize>>) =>
      access !== null && (name !== "bot_app_reply" || access.canReply);

    // Only discovery shares the lookup across the five entries of a single MCP request.
    const listings = new WeakMap<
      McpSchema.McpRequestContext["Service"],
      ReturnType<typeof authorize>
    >();
    const shown = Effect.fnUntraced(function* (name: string) {
      if (!toolNames.has(name)) return true;
      const invocation = Option.getOrUndefined(yield* Effect.serviceOption(McpInvocationContext));
      if (!invocation) return false;
      const request = Option.getOrUndefined(
        yield* Effect.serviceOption(McpSchema.McpRequestContext),
      );
      if (!request) return allowed(name, yield* authorize(invocation));
      let access = listings.get(request);
      if (!access) {
        access = yield* Effect.cached(authorize(invocation));
        listings.set(request, access);
      }
      return allowed(name, yield* access);
    });

    // Read-only tools bypass the global write gate. Never use a discovery result for a call.
    const invoke = Effect.fn("BotConnectionMcpTools.invoke")(function* (
      name: ToolName,
      run: (caller: BotConnectionToolContext) => Effect.Effect<unknown, Error>,
    ) {
      const access = yield* authorize(yield* McpInvocationContext);
      if (!access || !allowed(name, access))
        return yield* new OrchestratorMcpFailure({ code: "capability_denied", message: denied });
      return yield* run(access.caller).pipe(
        Effect.flatMap(encode),
        Effect.match({
          onFailure: (error) =>
            new McpSchema.CallToolResult({
              isError: true,
              content: [{ type: "text", text: failureMessage(error) }],
            }),
          onSuccess: (text) => new McpSchema.CallToolResult({ content: [{ type: "text", text }] }),
        }),
      );
    });

    const handlers = McpToolAccess.toLayer(BotConnectionToolkit, {
      bot_app_list: McpToolAccess.readsAsCaller(({ kind }) =>
        invoke("bot_app_list", (caller) =>
          broker
            .listConnections(caller)
            .pipe(
              Effect.map((items) =>
                kind === undefined ? items : items.filter((item) => item.kind === kind),
              ),
            ),
        ),
      ),
      bot_app_search: McpToolAccess.readsAsCaller((input) =>
        invoke("bot_app_search", (caller) => broker.searchOperations(caller, input)),
      ),
      bot_app_describe: McpToolAccess.readsAsCaller((input) =>
        invoke("bot_app_describe", (caller) => broker.describeOperation(caller, input)),
      ),
      bot_app_call: McpToolAccess.actsAsCaller((input) =>
        invoke("bot_app_call", (caller) =>
          broker.invokeOperation(caller, { ...input, arguments: input.arguments ?? {} }),
        ),
      ),
      bot_app_reply: McpToolAccess.actsAsCaller((input) =>
        invoke("bot_app_reply", (caller) => broker.replyInbound(caller, input)),
      ),
    });

    return Layer.mergeAll(
      resultToolkitRegistration(BotConnectionToolkit, handlers),
      McpServer.visibility(
        ({ method, target }) => (method === "tools/list" ? shown(target) : Effect.succeed(true)),
        { global: true },
      ),
      Layer.effectDiscard(registerToolSearchFilter(shown)),
      // The server keeps only the last gate. Load after BotMcpToolsLive and preserve
      // its peer policy and sandbox exception for the other tools.
      Layer.effectDiscard(
        registerToolCallGate(
          ({ threadId }, name) => {
            if (name !== "bot_app_call" && name !== "bot_app_reply")
              return botTurnRefusal(threads, threadId, name);
            return Effect.gen(function* () {
              const invocation = Option.getOrUndefined(
                yield* Effect.serviceOption(McpInvocationContext),
              );
              if (invocation?.thread?.threadId !== threadId) return denied;
              return allowed(name, yield* authorize(invocation)) ? null : denied;
            });
          },
          ["bot_message"],
        ),
      ),
    );
  }),
);
