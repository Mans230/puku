import type { ThreadStructure } from "@t3tools/client-runtime/state/shell";
import { englishLanguageName } from "@t3tools/client-runtime/locales";
import { isBotWelcomeRun, personHasWrittenInThread } from "@t3tools/client-runtime/user-message";
import type { MessageId, RunId, ScopedThreadRef } from "@t3tools/contracts";
import { useGT, useLocale } from "gt-react";
import { type ReactNode, useSyncExternalStore } from "react";

import { errorToastDescription } from "../components/errors/ErrorDetails";
import { Button } from "../components/ui/button";
import { toastManager } from "../components/ui/toast";
import { subscribeForEnvironment } from "../composerRecipients/composerRecipients";
import { useStableCallback } from "../hooks/useStableCallback";
import { WEB_PRODUCT } from "./productEntry";
import type { ExperimentalWebChatWelcome } from "./WebFeature";

type Run = ThreadStructure["runs"][number];

export interface ChatWelcomeView {
  /** Replaces "Thinking" while the first message is being written. */
  readonly workingLabel: string | null;
  /** The starters under the agent's latest message, until the person writes. */
  readonly messageFooter: { readonly messageId: MessageId; readonly content: ReactNode } | null;
  /** Asks for the first message again if `run` was to write it; false for any other run. */
  readonly retry: (run: Run | undefined) => boolean;
}

// `key` is not read: it makes the React Compiler ask again once the welcome changed.
const chatWelcomeAt = (
  threadRef: ScopedThreadRef | null,
  _key: string,
): ExperimentalWebChatWelcome | null => {
  if (threadRef === null) return null;
  for (const feature of WEB_PRODUCT.features) {
    const welcome = feature.chatWelcome?.(threadRef);
    if (welcome) return welcome;
  }
  return null;
};

/** A chat whose own agent writes first: its working label, its starters and its retry. */
export function useChatWelcome(input: {
  readonly threadRef: ScopedThreadRef | null;
  readonly items: ThreadStructure["visibleTurnItems"];
  readonly runs: ReadonlyArray<Run> | undefined;
  /** The run that is working now. */
  readonly activeRunId: RunId | null;
  readonly shell: Parameters<typeof personHasWrittenInThread>[0];
  readonly canSend: boolean;
  readonly onSend: (text: string) => void;
}): ChatWelcomeView {
  const gt = useGT();
  const locale = useLocale();
  const { threadRef, items, activeRunId } = input;
  // Stable, so a click handler does not redraw the timeline each time the chat renders.
  const onSend = useStableCallback(input.onSend);
  // Every chat follows its environment's agents, but redraws only when its own welcome changed.
  const readKey = () => JSON.stringify(chatWelcomeAt(threadRef, ""));
  const key = useSyncExternalStore(
    subscribeForEnvironment(threadRef?.environmentId ?? null),
    readKey,
    readKey,
  );
  const welcome = chatWelcomeAt(threadRef, key);

  const ask = (run: Run) => {
    const failed = (error?: unknown) => {
      toastManager.add({
        type: "error",
        title: gt`Couldn't ask the bot to say hello`,
        description:
          error === undefined
            ? gt`Bots have not loaded yet. Try again in a moment.`
            : errorToastDescription(error),
      });
    };
    // Never sent as an ordinary message: that would show the setup prompt as the person's own.
    if (welcome === null) failed();
    // The run names the request, so a second click on its button starts no second turn.
    else
      welcome.introduce(`retry:${run.id}`.slice(0, 128), englishLanguageName(locale)).catch(failed);
  };
  const retry = (run: Run | undefined) => {
    if (run === undefined || !isBotWelcomeRun(run)) return false;
    ask(run);
    return true;
  };

  const activeRun = input.runs?.find((run) => run.id === activeRunId);
  const writing = items.some(
    ({ item }) => item.type === "assistant_message" && item.runId === activeRunId,
  );
  const workingLabel =
    activeRun !== undefined && isBotWelcomeRun(activeRun) && !writing
      ? welcome?.name
        ? gt`${{ name: welcome.name }} is getting ready to say hello`
        : gt`Your bot is getting ready to say hello`
      : null;

  const lastMessage = items.findLast(({ item }) => item.type === "assistant_message")?.item;
  const lastRun = input.runs?.at(-1);
  // The bot said hello without saving what it can do, so there is nothing to start from.
  const silentRun =
    lastRun !== undefined &&
    (lastRun.status === "completed" || lastRun.status === "interrupted") &&
    isBotWelcomeRun(lastRun) &&
    welcome?.starters.length === 0
      ? lastRun
      : null;
  const offersStarters =
    input.canSend &&
    welcome !== null &&
    (welcome.starters.length > 0 || silentRun !== null) &&
    !personHasWrittenInThread(input.shell, items);
  const messageFooter =
    offersStarters && lastMessage?.type === "assistant_message"
      ? {
          messageId: lastMessage.messageId,
          content: (
            <div
              role="group"
              aria-label={gt`Ways to start`}
              data-chat-starters=""
              className="flex flex-wrap gap-2"
            >
              {silentRun ? (
                <Button variant="outline" size="sm" onClick={() => ask(silentRun)}>
                  {gt`Ask it to introduce itself`}
                </Button>
              ) : null}
              {welcome.starters.map((starter) => (
                <Button
                  key={starter.title}
                  variant="outline"
                  size="multiline"
                  title={starter.prompt}
                  data-track="bots.starter"
                  onClick={() => onSend(starter.prompt)}
                >
                  {starter.title}
                </Button>
              ))}
            </div>
          ),
        }
      : null;

  return { workingLabel, messageFooter, retry };
}
