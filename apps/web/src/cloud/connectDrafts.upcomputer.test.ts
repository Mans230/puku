import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { clearComposerDraftsEnvironment, useComposerDraftStore } from "../composerDraftStore";

import { archiveConnectDrafts, restoreConnectDrafts } from "./connectDrafts";

it("restores unsent text only to its Connect owner without rolling back a direct draft", () => {
  const records = new Map<string, string>();
  const storage = {
    getItem: (key: string) => records.get(key) ?? null,
    setItem: (key: string, value: string) => records.set(key, value),
    removeItem: (key: string) => records.delete(key),
  };
  const remote = scopeThreadRef(EnvironmentId.make("remote"), ThreadId.make("thread"));
  const direct = scopeThreadRef(EnvironmentId.make("direct"), ThreadId.make("thread"));
  const damaged = EnvironmentId.make("damaged");
  const damagedKey = "upcomputer:connect-drafts:v1:owner:damaged";
  records.set(damagedKey, "{");
  const prompt = () => useComposerDraftStore.getState().draftsByThreadKey;
  const store = useComposerDraftStore.getState();
  store.setPrompt(remote, "unsent");
  store.setPrompt(direct, "local");
  archiveConnectDrafts(storage, "owner", [remote.environmentId]);
  clearComposerDraftsEnvironment(remote.environmentId);
  restoreConnectDrafts(storage, "other", [remote.environmentId]);
  restoreConnectDrafts(storage, "owner", [direct.environmentId]);
  expect(prompt()[scopedThreadKey(remote)]).toBeUndefined();
  store.setPrompt(direct, "changed");
  // One unreadable archive must not interrupt the sign-in subscription for all computers.
  restoreConnectDrafts(storage, "owner", [damaged, remote.environmentId]);
  expect(records.get(damagedKey)).toBe("{");
  expect(prompt()[scopedThreadKey(remote)]?.prompt).toBe("unsent");
  expect(prompt()[scopedThreadKey(direct)]?.prompt).toBe("changed");
  clearComposerDraftsEnvironment(remote.environmentId);
  clearComposerDraftsEnvironment(direct.environmentId);
});
