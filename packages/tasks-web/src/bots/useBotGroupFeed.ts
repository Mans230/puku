import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { ThreadId, type EnvironmentId } from "@t3tools/contracts";
import { isUnknownMethodError } from "@t3tools/tasks-client/rpc";
import type { BotGroupMessage } from "@t3tools/tasks-contracts/v1";
import { useCallback, useEffect, useRef, useState } from "react";

import { appAtomRegistry } from "../../../../apps/web/src/rpc/atomRegistry.ts";
import { environmentThreadShells } from "../../../../apps/web/src/state/threads.ts";
import { readTasksWebClient } from "../environmentApi.ts";

const POLL_MS = 3_000;

const isUnfinished = ({ kind, status }: BotGroupMessage) =>
  kind !== "reply" && status !== "done" && status !== "failed";

interface BotGroupFeed {
  /** Null until the first read returns. */
  readonly messages: ReadonlyArray<BotGroupMessage> | null;
  readonly error: unknown;
  /** The computer's server predates group conversations. */
  readonly unsupported: boolean;
}

const EMPTY_FEED: BotGroupFeed = { messages: null, error: null, unsupported: false };

/**
 * A group's conversation. It is read again when a member's chat starts or ends a turn, and every
 * few seconds while a message waits for its answer, but never while the page is hidden.
 */
export function useBotGroupFeed(
  environmentId: EnvironmentId,
  groupId: string | null,
  chatThreadIds: ReadonlyArray<ThreadId>,
) {
  const [feed, setFeed] = useState(EMPTY_FEED);
  const load = useRef(() => {});
  const refresh = useCallback(() => load.current(), []);
  const chatKey = chatThreadIds.join("\n");

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls the server and follows the members' chats and the page's visibility while mounted
  useEffect(() => {
    if (groupId === null) return;
    let stopped = false;
    let loading = false;
    let stale = false;
    let polling = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const settled = () => {
      loading = false;
      if (stopped) return;
      if (stale) read();
      else if (polling) timer = setTimeout(read, POLL_MS);
    };
    const read = () => {
      clearTimeout(timer);
      if (stopped) return;
      stale = loading || document.visibilityState !== "visible";
      if (stale) return;
      loading = true;
      readTasksWebClient(environmentId)
        .bots.groupFeed({ id: groupId, earlier: true })
        .then(
          (messages) => {
            if (stopped) return;
            polling = messages.some(isUnfinished);
            setFeed((current) =>
              current.error === null &&
              JSON.stringify(current.messages) === JSON.stringify(messages)
                ? current
                : { messages, error: null, unsupported: false },
            );
          },
          (error: unknown) => {
            if (stopped) return;
            const unsupported = isUnknownMethodError(error);
            polling = !unsupported;
            setFeed((current) => ({ ...current, error, unsupported }));
          },
        )
        .finally(settled);
    };
    const onVisible = () => {
      if (stale || polling) read();
    };

    const chats = (chatKey ? chatKey.split("\n") : []).map((threadId) =>
      environmentThreadShells.threadShellAtom(
        scopeThreadRef(environmentId, ThreadId.make(threadId)),
      ),
    );
    const chatStates = () =>
      JSON.stringify(
        chats.map((atom) => {
          const shell = appAtomRegistry.get(atom);
          return [shell?.latestRun?.runId, shell?.latestRun?.status, shell?.hasPendingUserInput];
        }),
      );
    let shown = chatStates();
    const stops = chats.map((atom) =>
      appAtomRegistry.subscribe(atom, () => {
        const next = chatStates();
        if (next === shown) return;
        shown = next;
        read();
      }),
    );
    document.addEventListener("visibilitychange", onVisible);
    load.current = read;
    read();
    return () => {
      stopped = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
      for (const stop of stops) stop();
    };
  }, [chatKey, environmentId, groupId]);

  return { ...feed, refresh };
}
