import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { createBotLists } from "@t3tools/tasks-client/bots/botList";
import type { Bot } from "@t3tools/tasks-contracts/v1";
import { useCallback, useMemo, useSyncExternalStore } from "react";

import { scopedThreadKey } from "../../lib/scopedEntities";
import { useWorkspaceEnvironments } from "../../state/workspace";
import { readTasksAccess, readTasksClient, subscribeTasksAccess } from "../tasks/tasksRpc";
import { botChatKeys, botSectionOf, isBotGroupThread, type BotSection } from "./botState";
import { savedBotLists } from "./savedBotLists";

/** Each computer's bot list, shared by the Bots section and the composer's `@` menu. */
export const botLists = createBotLists({
  client: readTasksClient,
  cache: savedBotLists.live,
  reuseUnchanged: true,
  onLoad: savedBotLists.save,
});

/** A computer's bots as last loaded, or as saved on the phone before they load; null if neither. */
export const readShownBots = (environmentId: EnvironmentId) =>
  botLists.readShown(environmentId) ?? savedBotLists.read(environmentId);

const ids = (key: string) => (key ? (key.split("\n") as Array<EnvironmentId>) : []);

/** The computers whose bots Chats shows: the chosen one, or every one, connected or away. */
export const chatsBotEnvironmentIds = (
  environments: ReadonlyArray<{ readonly environmentId: EnvironmentId }>,
  selectedEnvironmentId: EnvironmentId | null,
) =>
  selectedEnvironmentId === null
    ? environments.map((environment) => environment.environmentId)
    : environments.some((environment) => environment.environmentId === selectedEnvironmentId)
      ? [selectedEnvironmentId]
      : [];

const seenConnected = new Set<EnvironmentId>();
/** Computers that went away after they had connected; their list reloads when they return. */
const awayAfterConnected = new Set<EnvironmentId>();

/**
 * Follows the connected computers' Tasks access and, where it allows, their bot lists; `key` and
 * `connectedKey` list the computers shown and the connected ones among them.
 */
export function subscribeBotLists(key: string, connectedKey: string, listener: () => void) {
  const connected = ids(connectedKey);
  const shown = ids(key);
  for (const environmentId of shown) {
    if (connected.includes(environmentId)) seenConnected.add(environmentId);
    else if (seenConnected.has(environmentId)) awayAfterConnected.add(environmentId);
  }
  const stops = new Map<EnvironmentId, () => void>();
  const follow = () => {
    for (const environmentId of connected) {
      const readable = readTasksAccess(environmentId).canReadAgents;
      const stop = stops.get(environmentId);
      if (readable && !stop) {
        stops.set(environmentId, botLists.subscribe(environmentId, listener));
        // The task stream that announces bot changes may still wait out its retry delay.
        if (awayAfterConnected.delete(environmentId)) botLists.refreshEnvironment(environmentId);
      }
      if (!readable && stop) {
        stop();
        stops.delete(environmentId);
      }
    }
  };
  follow();
  const stopAccess = subscribeTasksAccess(() => {
    follow();
    listener();
  });
  const stopSaved = savedBotLists.subscribe(shown, listener);
  return () => {
    stopAccess();
    stopSaved();
    for (const stop of stops.values()) stop();
  };
}

/**
 * The given computers' parts of the Bots section, in their order. A computer that is away shows
 * the bots saved on the phone, so its bot chats stay out of Threads.
 */
export function useBotSections(
  environmentIds: ReadonlyArray<EnvironmentId>,
): ReadonlyArray<BotSection> {
  const environments = useWorkspaceEnvironments();
  const key = environmentIds.join("\n");
  const connectedIds = new Set(
    environments
      .filter((entry) => entry.connectionState === "connected")
      .map((entry) => entry.environmentId),
  );
  const connectedKey = environmentIds.filter((id) => connectedIds.has(id)).join("\n");
  const subscribe = useCallback(
    (listener: () => void) => subscribeBotLists(key, connectedKey, listener),
    [key, connectedKey],
  );
  const read = () =>
    environmentIds
      .map((environmentId) => {
        const connected = connectedIds.has(environmentId);
        // Tasks access is asked only once connected, so its retries do not delay the first answer.
        const availability = connected ? readTasksAccess(environmentId).availability : "loading";
        const saved = botLists.read(environmentId).loaded
          ? 0
          : savedBotLists.version(environmentId);
        return `${availability}\t${botLists.version(environmentId)}\t${connected}\t${saved}`;
      })
      .join("\n");
  const snapshot = useSyncExternalStore(subscribe, read, read);
  return useMemo(() => {
    const lines = snapshot.split("\n");
    return ids(key).flatMap((environmentId, index) => {
      const [availability, , connected] = lines[index]?.split("\t") ?? [];
      const section = botSectionOf(
        environmentId,
        availability as "loading" | "unavailable" | "enabled",
        botLists.read(environmentId),
        { saved: savedBotLists.read(environmentId), connected: connected === "true" },
      );
      return section === null ? [] : [section];
    });
  }, [key, snapshot]);
}

/** Chats without the bot chats, which the Bots section lists, as on the desktop. */
export function useWithoutBotChats(
  threads: ReadonlyArray<EnvironmentThreadShell>,
  sections: ReadonlyArray<BotSection>,
): ReadonlyArray<EnvironmentThreadShell> {
  const chats = useMemo(() => botChatKeys(sections), [sections]);
  return useMemo(
    () =>
      threads.filter(
        (thread) =>
          !isBotGroupThread(thread.id) &&
          !chats.has(scopedThreadKey(thread.environmentId, thread.id)),
      ),
    [chats, threads],
  );
}

const NO_BOTS: ReadonlyArray<Bot> = [];

/** One computer's bots for the composer, kept loaded while it is open. */
export function useComposerBots(environmentId: EnvironmentId | null): ReadonlyArray<Bot> {
  const sections = useBotSections(environmentId === null ? [] : [environmentId]);
  const section = sections[0];
  return section?.state === "ready" ? section.bots : NO_BOTS;
}

/** The bot whose chat this thread is, once its computer's bot list has loaded. */
export function useThreadBot(
  environmentId: EnvironmentId | null,
  threadId: ThreadId | null,
): Bot | null {
  const bots = useComposerBots(threadId === null ? null : environmentId);
  return threadId === null ? null : (bots.find((bot) => bot.threadId === threadId) ?? null);
}
