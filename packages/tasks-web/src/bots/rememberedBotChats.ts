import { useLayoutEffect } from "react";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { type EnvironmentId, ThreadId } from "@t3tools/contracts";
import { createBotListCache } from "@t3tools/tasks-client/bots/botList";
import * as Schema from "effect/Schema";

// Nothing here reaches web state, so the feature entry can hold these chats before the Bots
// section's code loads.
import {
  readLocalStorageValue,
  writeLocalStorageValue,
} from "../../../../apps/web/src/hooks/useLocalStorage.ts";
import {
  allSidebarThreadsClaimKey,
  claimSidebarThreads,
} from "../../../../apps/web/src/product/sidebarThreadClaims.ts";

/** Each computer's bot chat thread ids as its last loaded list had them. */
export const BOT_CHATS_STORAGE_KEY = "upcomputer:bot-chats";
export const BotChats = Schema.Record(Schema.String, Schema.Array(Schema.String));

export const readRememberedBotChats = () =>
  readLocalStorageValue(BOT_CHATS_STORAGE_KEY, {}, BotChats);

export const webBotListCache = createBotListCache();

export function forgetEnvironmentBots(environmentId: EnvironmentId) {
  webBotListCache.forget(environmentId);
  if (!Object.hasOwn(readRememberedBotChats(), environmentId)) return;
  writeLocalStorageValue(
    BOT_CHATS_STORAGE_KEY,
    (current) => {
      const { [environmentId]: _removed, ...rest } = current;
      return rest;
    },
    {},
    BotChats,
  );
}

const validThreadId = Schema.is(ThreadId);

// Old or damaged local storage must not stop the rest of the sidebar from loading.
// The external-store snapshot separates chat keys with a newline.
export const botChatKeys = (environmentId: EnvironmentId, threadIds: ReadonlyArray<string>) =>
  threadIds.flatMap((id) =>
    validThreadId(id) && !/[\r\n]/u.test(id)
      ? [scopedThreadKey(scopeThreadRef(environmentId, id))]
      : [],
  );

/**
 * The first click on a thread can land on New bot when the lazy sections appear above it.
 * Hold rows only for the code load, then let each computer's own list decide what to show.
 */
export function HoldThreadsWhileLoadingBots() {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- claim rows before the first paint of the Suspense fallback
  useLayoutEffect(() => claimSidebarThreads("bots:loading", [allSidebarThreadsClaimKey(null)]), []);
  return null;
}
