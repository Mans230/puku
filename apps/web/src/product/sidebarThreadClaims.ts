import { useSyncExternalStore } from "react";

/**
 * Mounted sections keep their chats out of Threads, including while they load.
 * Search, direct links and the command palette can still open them.
 */
const claims = new Map<string, ReadonlySet<string>>();
const listeners = new Set<() => void>();
let claimed: ReadonlySet<string> = new Set();

function publish() {
  const next = new Set([...claims.values()].flatMap((keys) => [...keys]));
  if (next.size === claimed.size && [...next].every((key) => claimed.has(key))) return;
  claimed = next;
  for (const listener of listeners) listener();
}

/** Replaces `owner`'s claim; the returned release drops it unless a newer claim replaced it. */
export function claimSidebarThreads(owner: string, threadKeys: Iterable<string>): () => void {
  const keys = new Set(threadKeys);
  claims.set(owner, keys);
  publish();
  return () => {
    if (claims.get(owner) !== keys) return;
    claims.delete(owner);
    publish();
  };
}

/** A null computer covers the brief interval before the sidebar's section code loads. */
export const allSidebarThreadsClaimKey = (environmentId: string | null) =>
  `${environmentId ?? ""}\u0000*`;

/** Whether a computer's threads are all held back, so an empty Threads list says nothing yet. */
export const holdsAllSidebarThreads = (claimed: ReadonlySet<string>) =>
  [...claimed].some((key) => key.endsWith("\u0000*"));

export function isSidebarThreadClaimed(
  claimed: ReadonlySet<string>,
  environmentId: string,
  threadKey: string,
): boolean {
  return (
    claimed.has(threadKey) ||
    // Group rooms and their private member sessions never become ordinary chats, even
    // while a disconnected computer cannot supply the Groups section's current list.
    threadKey.startsWith(`${environmentId}:bot-group:`) ||
    threadKey.startsWith(`${environmentId}:bot-member:`) ||
    claimed.has(allSidebarThreadsClaimKey(environmentId)) ||
    claimed.has(allSidebarThreadsClaimKey(null))
  );
}

export function claimedSidebarThreadKeys(): ReadonlySet<string> {
  return claimed;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useClaimedSidebarThreadKeys(): ReadonlySet<string> {
  return useSyncExternalStore(subscribe, claimedSidebarThreadKeys, claimedSidebarThreadKeys);
}
