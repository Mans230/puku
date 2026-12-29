import type { EnvironmentId } from "@t3tools/contracts";

import type { TasksEnvironmentAccess } from "./environmentAccess.ts";
import type { TasksWebAccess } from "./rpc/index.ts";

interface Access extends Pick<TasksEnvironmentAccess, "subscribe"> {
  readonly readAccess: (environmentId: EnvironmentId) => Pick<TasksWebAccess, "canReadAgents">;
}

interface Source<Snapshot> {
  readonly subscribe: (environmentId: EnvironmentId, listener: () => void) => () => void;
  readonly getSnapshot: (environmentId: EnvironmentId) => Snapshot;
}

/**
 * An environment's store as `useSyncExternalStore` reads it: connected while the environment
 * lets this client read agents, and empty before that is granted and after it is taken away.
 */
export function gateOnAccess<Snapshot>(
  access: Access,
  environmentId: EnvironmentId | null,
  source: Source<Snapshot>,
  empty: Snapshot,
) {
  const canRead = () => environmentId !== null && access.readAccess(environmentId).canReadAgents;
  return {
    subscribe: (listener: () => void) => {
      if (environmentId === null) return () => {};
      let disconnect: (() => void) | undefined;
      const follow = () => {
        if (canRead()) disconnect ??= source.subscribe(environmentId, listener);
        else {
          disconnect?.();
          disconnect = undefined;
        }
      };
      const stopAccess = access.subscribe(() => {
        follow();
        listener();
      });
      follow();
      return () => {
        stopAccess();
        disconnect?.();
      };
    },
    getSnapshot: () =>
      environmentId !== null && canRead() ? source.getSnapshot(environmentId) : empty,
  };
}
