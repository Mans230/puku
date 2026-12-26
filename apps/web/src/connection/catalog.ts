import { EnvironmentRegistry, removedWithRelay } from "@t3tools/client-runtime/connection";
import { createRuntimeCommand } from "@t3tools/client-runtime/state/runtime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { archiveConnectDrafts } from "../cloud/connectDrafts";
import { createEnvironmentCatalogAtoms } from "@t3tools/client-runtime/state/connections";

import { connectionAtomRuntime } from "./runtime";

export const environmentCatalog = createEnvironmentCatalogAtoms(connectionAtomRuntime);

class ConnectDraftArchiveError extends Schema.TaggedError<ConnectDraftArchiveError>()(
  "ConnectDraftArchiveError",
  { cause: Schema.Defect() },
) {}

export const removeCloudEnvironments = createRuntimeCommand(connectionAtomRuntime, {
  label: "cloud:preserve-drafts-and-remove-environments",
  execute: Effect.fn("removeCloudEnvironments")(function* (owner: string | null) {
    const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
    if (owner) {
      const entries = yield* SubscriptionRef.get(registry.entries);
      const ids = [...entries.values()]
        .filter(removedWithRelay)
        .map((entry) => entry.target.environmentId);
      yield* Effect.try({
        try: () => archiveConnectDrafts(localStorage, owner, ids),
        catch: (cause) => new ConnectDraftArchiveError({ cause }),
      }).pipe(
        // Full browser storage must not keep a signed-out account's computers connected.
        Effect.catch((cause) => Effect.logWarning("Could not keep unsent drafts", { cause })),
      );
    }
    yield* registry.removeRelayEnvironments();
  }),
});
