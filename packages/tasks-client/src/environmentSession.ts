import {
  type createEnvironmentSessionAtoms,
  sessionDeniesScope,
} from "@t3tools/client-runtime/state/session";
import { AuthOrchestrationReadScope, type EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";

/** What decides a client's access to an environment; null while it is not known. */
export interface TasksSession {
  readonly connection: object | null;
  /** The session and what it may do, as text to compare. */
  readonly grant: string | null;
  /** The environment said this client may not read, rather than not having answered yet. */
  readonly denied: boolean;
}

export type WatchTasksSession = (
  environmentId: EnvironmentId,
  listener: (session: TasksSession) => void,
) => () => void;

type SessionAtoms = Pick<
  ReturnType<typeof createEnvironmentSessionAtoms>,
  "sessionStateAtom" | "transportSessionAtom"
>;

/** Follows an app's own connection and session state for `createTasksEnvironmentAccess`. */
export const watchTasksSession =
  (registry: AtomRegistry.AtomRegistry, atoms: SessionAtoms): WatchTasksSession =>
  (environmentId, listener) =>
    registry.subscribe(
      Atom.make((get): TasksSession => {
        const result = get(atoms.sessionStateAtom(environmentId));
        const session = AsyncResult.getOrElse(result, () => null);
        return {
          connection: Option.getOrNull(
            AsyncResult.getOrElse(get(atoms.transportSessionAtom(environmentId)), () =>
              Option.none(),
            ),
          ),
          grant:
            session &&
            JSON.stringify([session.sessionId, session.scopes && [...session.scopes].sort()]),
          denied: sessionDeniesScope(result, AuthOrchestrationReadScope),
        };
      }),
      listener,
      { immediate: true },
    );
