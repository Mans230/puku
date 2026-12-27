import type { EnvironmentId } from "@t3tools/contracts";
import {
  draftKeyBelongsToEnvironment,
  flushComposerDrafts,
  normalizeCurrentPersistedComposerDraftStoreState,
  partializeComposerDraftStoreState,
  toHydratedDraftThreadState,
  toHydratedThreadDraft,
  useComposerDraftStore,
} from "../composerDraftStore";

type DraftStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;
const archiveKey = (accountId: string, environmentId: EnvironmentId) =>
  `upcomputer:connect-drafts:v1:${accountId}:${environmentId}`;

// The registry clears local data when it removes the last route. Save only
// those environments, never the owner's directly paired or local drafts.
export function archiveConnectDrafts(
  storage: DraftStorage,
  accountId: string,
  environmentIds: readonly EnvironmentId[],
) {
  if (environmentIds.length === 0) return;
  const snapshot = partializeComposerDraftStoreState(useComposerDraftStore.getState());
  for (const environmentId of environmentIds) {
    const draftThreadsByThreadKey = Object.fromEntries(
      Object.entries(snapshot.draftThreadsByThreadKey).filter(
        ([, thread]) => thread.environmentId === environmentId,
      ),
    );
    const draftsByThreadKey = Object.fromEntries(
      Object.entries(snapshot.draftsByThreadKey).filter(
        ([key]) =>
          Object.hasOwn(draftThreadsByThreadKey, key) ||
          draftKeyBelongsToEnvironment(key, environmentId),
      ),
    );
    if (!Object.keys(draftsByThreadKey).length && !Object.keys(draftThreadsByThreadKey).length)
      continue;
    const logicalProjectDraftThreadKeyByLogicalProjectKey = Object.fromEntries(
      Object.entries(snapshot.logicalProjectDraftThreadKeyByLogicalProjectKey).filter(([, key]) =>
        Object.hasOwn(draftThreadsByThreadKey, key),
      ),
    );
    storage.setItem(
      archiveKey(accountId, environmentId),
      JSON.stringify({
        draftsByThreadKey,
        draftThreadsByThreadKey,
        logicalProjectDraftThreadKeyByLogicalProjectKey,
      }),
    );
  }
}

function readConnectDrafts(storage: DraftStorage, key: string) {
  try {
    const raw = storage.getItem(key);
    return raw ? normalizeCurrentPersistedComposerDraftStoreState(JSON.parse(raw)) : null;
  } catch {
    // Keep an unreadable archive intact. This runs inside the sign-in subscription,
    // so one computer's damaged data must not prevent the others from reconnecting.
    return null;
  }
}

// A returning account may have lost access to a computer while signed out.
// Restore only after the relay makes that computer available again.
export function restoreConnectDrafts(
  storage: DraftStorage,
  accountId: string,
  environmentIds: readonly EnvironmentId[],
) {
  for (const environmentId of environmentIds) {
    const key = archiveKey(accountId, environmentId);
    const saved = readConnectDrafts(storage, key);
    if (!saved) continue;
    useComposerDraftStore.setState((state) => ({
      draftsByThreadKey: {
        ...Object.fromEntries(
          Object.entries(saved.draftsByThreadKey).map(([id, draft]) => [
            id,
            toHydratedThreadDraft(draft),
          ]),
        ),
        ...state.draftsByThreadKey,
      },
      draftThreadsByThreadKey: {
        ...Object.fromEntries(
          Object.entries(saved.draftThreadsByThreadKey).map(([id, thread]) => [
            id,
            toHydratedDraftThreadState(thread),
          ]),
        ),
        ...state.draftThreadsByThreadKey,
      },
      logicalProjectDraftThreadKeyByLogicalProjectKey: {
        ...saved.logicalProjectDraftThreadKeyByLogicalProjectKey,
        ...state.logicalProjectDraftThreadKeyByLogicalProjectKey,
      },
    }));
    if (flushComposerDrafts()) storage.removeItem(key);
  }
}
