import { useClerk } from "@clerk/react";
import {
  createCloudAccountService,
  ManagedRelay,
  setManagedRelaySession,
} from "@t3tools/client-runtime/relay";
import {
  reportAtomCommandResult,
  runAtomCommand,
  settleAsyncResult,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import * as Effect from "effect/Effect";
import { useEffect, type ReactNode } from "react";

import { getMessages, msg } from "gt-react";
import { toastManager } from "../components/ui/toast";
import { resolveClerkSignInProps } from "../components/clerk/authRedirect";
import { isElectron } from "../env";
import { removedWithRelay } from "@t3tools/client-runtime/connection";
import { environmentCatalog, removeCloudEnvironments } from "../connection/catalog";
import { restoreConnectDrafts } from "./connectDrafts";
import { runtime } from "../lib/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { resolveRelayClerkTokenOptions } from "./publicConfig";
import { forgetWebPushDevice } from "./webPush";

let stopDraftRestore: (() => void) | undefined;

export function deactivateManagedRelayAuthentication(): void {
  stopDraftRestore?.();
  stopDraftRestore = undefined;
  setManagedRelaySession(appAtomRegistry, null);
}

export function activateManagedRelayAuthentication(
  accountId: string,
  readClerkToken: () => Promise<string | null>,
): void {
  setManagedRelaySession(appAtomRegistry, {
    accountId,
    readClerkToken,
  });
}

type ClerkInstance = ReturnType<typeof useClerk>;

function clerkTokenReader(clerk: ClerkInstance): () => Promise<string | null> {
  return async () =>
    clerk.session ? await clerk.session.getToken(resolveRelayClerkTokenOptions()) : null;
}

const ownerKey = "upcomputer:connect-owner:v1";
let signInNotice: string | undefined;

// A failed route removal fails the switch, so the next account never activates over the old routes.
async function cleanUpManagedRelayAccount(owner: string | null): Promise<void> {
  const [removal, pushForget, tokenReset] = await Promise.all([
    runAtomCommand(appAtomRegistry, removeCloudEnvironments, owner, {
      reportFailure: false,
      reportDefect: false,
    }),
    // The previous account's alerts must stop on this device.
    settlePromise(forgetWebPushDevice),
    settleAsyncResult(() =>
      runtime.runPromiseExit(
        ManagedRelay.ManagedRelayClient.pipe(Effect.flatMap((client) => client.resetTokenCache)),
      ),
    ),
  ]);
  reportAtomCommandResult(pushForget, { label: "cloud account cleanup" });
  reportAtomCommandResult(tokenReset, { label: "cloud account cleanup" });
  if (removal._tag !== "Success") throw squashAtomCommandFailure(removal);
}

const managedRelayAccountService = createCloudAccountService<ClerkInstance>({
  deactivate: deactivateManagedRelayAuthentication,
  detach: deactivateManagedRelayAuthentication,
  cleanUp: async ({ source, accountId }) => {
    const owner = accountId ?? localStorage.getItem(ownerKey);
    await cleanUpManagedRelayAccount(owner);
    if (!owner) return;
    localStorage.removeItem(ownerKey);
    const m = await getMessages();
    if (source.user) return;
    signInNotice = toastManager.add({
      type: "info",
      timeout: 0,
      title: m(msg("Your UpComputer Connect session ended. Sign in again.")),
      actionProps: {
        children: m(msg("Sign in")),
        onClick: () => source.openSignIn(resolveClerkSignInProps(window.location.href, isElectron)),
      },
    });
  },
  prepare: async ({ accountId, isCurrent }) => {
    const stored = localStorage.getItem(ownerKey);
    if (stored && stored !== accountId) await cleanUpManagedRelayAccount(stored);
    if (!isCurrent()) return;
    if (signInNotice) toastManager.close(signInNotice);
    signInNotice = undefined;
    localStorage.setItem(ownerKey, accountId);
  },
  activate: ({ source, accountId }) => {
    activateManagedRelayAuthentication(accountId, clerkTokenReader(source));
    stopDraftRestore = appAtomRegistry.subscribe(
      environmentCatalog.catalogValueAtom,
      ({ entries }) => {
        const ids = [...entries.values()]
          .filter(removedWithRelay)
          .map((entry) => entry.target.environmentId);
        restoreConnectDrafts(localStorage, accountId, ids);
      },
      { immediate: true },
    );
  },
});

export function ManagedRelayAuthProvider({ children }: { readonly children: ReactNode }) {
  // ClerkProvider creates the Clerk instance and owns its lifetime, so the
  // account service observes it for as long as this provider is mounted.
  const clerk = useClerk();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- attaches the Clerk instance to the managed relay account service for the provider's lifetime
  useEffect(() => managedRelayAccountService.attach(clerk), [clerk]);
  return children;
}
