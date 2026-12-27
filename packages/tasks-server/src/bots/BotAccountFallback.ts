import {
  CommandId,
  isProviderReady,
  MessageId,
  type ModelSelection,
  type OrchestrationV2Run,
  type ServerProvider,
} from "@t3tools/contracts";
import { draftModelPickMatchesThread } from "@t3tools/shared/model";
import { usageLimitBlockedRun } from "@t3tools/shared/orchestrationV2ThreadError";
import type { Bot } from "@t3tools/tasks-contracts/v1";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type {
  ProviderRegistry,
  ThreadManagementService,
} from "../../../../apps/server/src/extensionApi.ts";
import type { BotService } from "./BotService.ts";
import { continuedRunId } from "./BotTurnOrigin.ts";

/** What a bot moves to when no other account offers its own model. */
const FALLBACK_MODEL = "claude-opus-5-6";
const FALLBACK_DRIVER = "claudeAgent";

const canContinue = (bot: Bot | null, run: OrchestrationV2Run): bot is Bot =>
  bot !== null &&
  bot.threadId === run.threadId &&
  bot.agent.enabled &&
  bot.agent.archivedAt === null;

const usedPercent = (provider: ServerProvider, model: string, nowMs: number) =>
  Math.max(
    0,
    ...(provider.usageLimits?.windows ?? [])
      .filter(
        (window) =>
          (window.modelIds === undefined || window.modelIds.includes(model)) &&
          (window.resetsAt === undefined || Date.parse(window.resetsAt) > nowMs),
      )
      .map((window) => window.usedPercent),
  );

/**
 * The accounts that can take over from a limited one, best first: the same model on another
 * account of the same agent, the least used first, then Claude Opus 5.6.
 */
export function fallbackSelections(input: {
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly selection: ModelSelection;
  readonly runtimeMode: string;
  /** Accounts this message already ran on. */
  readonly tried: ReadonlySet<string>;
  readonly nowMs: number;
}): ReadonlyArray<{ readonly selection: ModelSelection; readonly label: string }> {
  const { providers, selection, tried, nowMs } = input;
  const spent = providers.filter((provider) => tried.has(provider.instanceId));
  const driver = providers.find((item) => item.instanceId === selection.instanceId)?.driver;
  // Two instances signed in to one account share its limits.
  const sharesSpentAccount = (provider: ServerProvider) =>
    provider.auth.email !== undefined &&
    spent.some(
      (other) =>
        other.driver === provider.driver &&
        other.auth.email === provider.auth.email &&
        other.auth.workspaceId === provider.auth.workspaceId,
    );
  const offering = (wantedDriver: string | undefined, model: string) =>
    providers
      .flatMap((provider) => {
        const modes = provider.supportedRuntimeModes ?? [];
        const offered = provider.models.find((item) => item.slug === model);
        const used = usedPercent(provider, model, nowMs);
        return provider.driver === wantedDriver &&
          offered !== undefined &&
          !tried.has(provider.instanceId) &&
          !sharesSpentAccount(provider) &&
          isProviderReady(provider) &&
          (modes.length === 0 || modes.some((mode) => mode === input.runtimeMode)) &&
          used < 100
          ? [{ provider, offered, used }]
          : [];
      })
      .toSorted((a, b) => a.used - b.used)
      .map(({ provider, offered }) => ({
        selection:
          model === selection.model
            ? { ...selection, instanceId: provider.instanceId }
            : { instanceId: provider.instanceId, model },
        label: `${offered.name} on ${provider.displayName ?? provider.instanceId}`,
      }));
  return [
    ...offering(driver, selection.model),
    ...(driver === FALLBACK_DRIVER && selection.model === FALLBACK_MODEL
      ? []
      : offering(FALLBACK_DRIVER, FALLBACK_MODEL)),
  ];
}

/**
 * Continues a bot's turn that stopped on a usage limit on another signed-in account, and keeps
 * the bot there. Succeeds with whether the turn goes on; the caller then waits for that turn.
 */
export const makeBotAccountFallback = (
  bots: BotService["Service"],
  threads: ThreadManagementService["Service"],
  registry: ProviderRegistry["Service"],
) =>
  Effect.fn("BotAccountFallback.continueElsewhere")(
    function* (run: OrchestrationV2Run) {
      if (run.status !== "failed") return false;
      const bot = yield* bots.forThread(run.threadId);
      if (!canContinue(bot, run)) return false;
      const { thread, runs, turnItems } = yield* threads.getThreadRecords(
        run.threadId,
        ["runs", "turnItems"],
        { turnItemRunIds: [run.id], turnItemTypes: ["error"] },
      );
      if (runs.some((other) => continuedRunId(other) === run.id)) return true;
      if (usageLimitBlockedRun(runs, turnItems, null)?.id !== run.id) return false;

      const tried = new Set<string>();
      const visited = new Set<string>();
      let source: OrchestrationV2Run | undefined = run;
      while (source !== undefined && !visited.has(source.id)) {
        visited.add(source.id);
        tried.add(source.providerInstanceId);
        const from = continuedRunId(source);
        source = runs.find((other) => other.id === from);
      }
      const candidates = fallbackSelections({
        providers: yield* registry.getProviders,
        selection: run.modelSelection,
        runtimeMode: thread.runtimeMode,
        tried,
        nowMs: DateTime.toEpochMillis(yield* DateTime.now),
      });
      const [next] = yield* Effect.filter(candidates, (candidate) =>
        threads.isProviderInstanceEnabledForProject({
          projectId: thread.projectId,
          instanceId: candidate.selection.instanceId,
        }),
      );
      if (next === undefined) return false;

      // The owner may have disabled, archived, removed or moved this bot while we looked up accounts.
      const current = yield* bots.forThread(run.threadId);
      if (
        !canContinue(current, run) ||
        current.agent.id !== bot.agent.id ||
        current.projectId !== bot.projectId
      )
        return false;

      const id = `bot-fallback:${run.id}`;
      yield* threads.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(id),
        messageId: MessageId.make(id),
        threadId: run.threadId,
        manualContinuationOfRunId: run.id,
        modelSelection: next.selection,
        text: "Continue where you left off.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "agent",
        creationSource: "server",
      });

      // The turn goes on from here, so a failed follow-up step must not report it as lost.
      const followUp = <A, E>(effect: Effect.Effect<A, E>, failure: string) =>
        effect.pipe(
          Effect.catchCause((cause) => Effect.logWarning(failure, { threadId: thread.id, cause })),
        );
      yield* followUp(
        threads.dispatch({
          type: "thread.notification.record",
          commandId: CommandId.make(`${id}:notice`),
          threadId: run.threadId,
          notification: {
            source: { kind: "system" },
            outcome: "updated",
            summary: `Usage limit reached. Now using ${next.label}`,
            detail:
              "The same message continues there. You can choose another model in the bot's settings.",
          },
        }),
        "Could not show that a bot changed accounts",
      );
      // A model picked only in the chat's composer leaves the bot's own setting alone.
      if (draftModelPickMatchesThread(bot.agent.config.modelSelection, run.modelSelection))
        yield* followUp(
          bots.saveFallback(bot, next.selection),
          "Could not save a bot's new account",
        );
      // Limits can apply to one model. Keep other queued models and each message's own effort.
      const waiting = runs.filter(
        (other) =>
          other.status === "queued" &&
          other.providerInstanceId === run.providerInstanceId &&
          other.modelSelection.model === run.modelSelection.model,
      );
      if (waiting.length === 0) return true;
      yield* followUp(
        Effect.gen(function* () {
          const messages = yield* threads.getMessagesById(
            run.threadId,
            waiting.map((other) => other.userMessageId),
          );
          for (const other of waiting) {
            const message = messages.get(other.userMessageId);
            if (message === undefined) continue;
            yield* threads.dispatch({
              type: "queued-run.edit",
              commandId: CommandId.make(`${id}:queued:${other.id}`),
              threadId: run.threadId,
              runId: other.id,
              text: message.text,
              modelSelection:
                other.modelSelection.model === next.selection.model
                  ? { ...other.modelSelection, instanceId: next.selection.instanceId }
                  : next.selection,
            });
          }
        }),
        "Could not move a bot's waiting messages to its new account",
      );
      return true;
    },
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not continue a limited bot on another account", { cause }).pipe(
        Effect.as(false),
      ),
    ),
  );
