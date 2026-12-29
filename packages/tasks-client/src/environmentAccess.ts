import { TASKS_RPC_METHODS } from "@t3tools/tasks-contracts/v1";
import { EnvironmentAuthorizationError, type EnvironmentId } from "@t3tools/contracts";
import { EnvironmentRpcUnavailableError } from "@t3tools/client-runtime/rpc";
import * as Schema from "effect/Schema";

import type { TasksSession, WatchTasksSession } from "./environmentSession.ts";
import {
  createTasksWebRpcClient,
  resolveTasksWebAccess,
  type TasksWebAccess,
  type TasksWebAvailability,
  type TasksWebRpcClient,
  type TasksWebRpcRequest,
} from "./rpc/index.ts";
import { isUnknownMethodError } from "./rpc/unknownMethod.ts";

// The first check often runs while the connection is still coming up, and the sidebar holds
// Threads for a computer's first bot list until it answers, so the first retries come soon.
const FIRST_RETRY_WHILE_DISCONNECTED_MS = 250;
const RETRY_WHILE_DISCONNECTED_MS = 2_000;
const isEnvironmentRpcUnavailable = Schema.is(EnvironmentRpcUnavailableError);
const isAuthorizationError = Schema.is(EnvironmentAuthorizationError);

export interface TasksEnvironmentAccess {
  /** What the Tasks UI may do in an environment; starts the check on first read. */
  readonly readAccess: (environmentId: EnvironmentId) => TasksWebAccess;
  /** The environment's Tasks client; every call checks the current access first. */
  readonly readClient: (environmentId: EnvironmentId) => TasksWebRpcClient;
  /**
   * Whether the server has the planner's schedule methods (tasks RPC version
   * 13), asked once like the group probe. Older servers get the table only.
   */
  readonly readPlannerAvailability: (environmentId: EnvironmentId) => TasksWebAvailability;
  /** Calls the listener whenever an environment's Tasks access, or the planner's, is decided. */
  readonly subscribe: (listener: () => void) => () => void;
  /** Calls the listener after an environment took Tasks access away, to drop what it had sent. */
  readonly onRevoked: (listener: (environmentId: EnvironmentId) => void) => () => void;
  /** Changes whenever an environment's Tasks access is decided. */
  readonly revision: () => number;
}

/**
 * One question to each environment's server, asked on first read. A disconnected server is asked
 * again soon; `revalidate` asks again behind an answer that stands until it changes.
 */
function createProbes(
  ask: (environmentId: EnvironmentId) => Promise<unknown>,
  changed: (environmentId: EnvironmentId, before: TasksWebAvailability | undefined) => void,
) {
  const answers = new Map<EnvironmentId, TasksWebAvailability>();
  /** The latest question per environment; an answer to an earlier one no longer counts. */
  const questions = new Map<EnvironmentId, symbol>();
  /** Checks in a row that found the computer disconnected. */
  const disconnectedChecks = new Map<EnvironmentId, number>();

  const settle = (environmentId: EnvironmentId, answer: TasksWebAvailability | undefined) => {
    const before = answers.get(environmentId);
    if (before === answer) return;
    if (answer === undefined) answers.delete(environmentId);
    else answers.set(environmentId, answer);
    changed(environmentId, before);
  };

  const start = (environmentId: EnvironmentId) => {
    const question = Symbol();
    questions.set(environmentId, question);
    const isLatest = () => questions.get(environmentId) === question;
    ask(environmentId).then(
      () => {
        if (!isLatest()) return;
        disconnectedChecks.delete(environmentId);
        settle(environmentId, "enabled");
      },
      (error: unknown) => {
        if (!isLatest()) return;
        const waiting = answers.get(environmentId) === "loading";
        if (isEnvironmentRpcUnavailable(error)) {
          // A decided answer stands while the computer is away; its return asks again.
          if (!waiting) return;
          const checks = disconnectedChecks.get(environmentId) ?? 0;
          disconnectedChecks.set(environmentId, checks + 1);
          const delay = Math.min(
            FIRST_RETRY_WHILE_DISCONNECTED_MS * 2 ** checks,
            RETRY_WHILE_DISCONNECTED_MS,
          );
          setTimeout(() => {
            if (isLatest()) settle(environmentId, undefined);
          }, delay);
          return;
        }
        // A connection that broke off mid-question takes nothing away.
        if (!waiting && !isUnknownMethodError(error) && !isAuthorizationError(error)) return;
        disconnectedChecks.delete(environmentId);
        settle(environmentId, "unavailable");
      },
    );
  };

  return {
    read: (environmentId: EnvironmentId): TasksWebAvailability => {
      const known = answers.get(environmentId);
      if (known !== undefined) return known;
      answers.set(environmentId, "loading");
      start(environmentId);
      return "loading";
    },
    revalidate: (environmentId: EnvironmentId) => {
      if (answers.has(environmentId)) start(environmentId);
    },
    decide: (environmentId: EnvironmentId, answer: "unavailable" | undefined) => {
      questions.delete(environmentId);
      settle(environmentId, answer);
    },
  };
}

/**
 * Asks each environment's server whether it serves the Tasks RPC group, the v2 replacement for
 * V1's product-manifest gate, and keeps one Tasks client per environment. `requestFor` is the
 * app's transport: an environment's current session. `watchSession` follows that session: a new
 * connection or grant asks again, and a denied one ends access at once.
 */
export function createTasksEnvironmentAccess(
  requestFor: (environmentId: EnvironmentId) => TasksWebRpcRequest,
  watchSession?: WatchTasksSession,
): TasksEnvironmentAccess {
  const sessions = new Map<EnvironmentId, TasksSession>();
  const clients = new Map<EnvironmentId, TasksWebRpcClient>();
  const listeners = new Set<() => void>();
  const revokedListeners = new Set<(environmentId: EnvironmentId) => void>();
  let revision = 0;

  const notify = () => {
    revision += 1;
    for (const listener of listeners) listener();
  };

  const groupProbes = createProbes(
    (environmentId) =>
      requestFor(environmentId)((client) => client[TASKS_RPC_METHODS.runCounts]({})),
    (environmentId, before) => {
      notify();
      if (before === "enabled") for (const listener of revokedListeners) listener(environmentId);
    },
  );
  const plannerProbes = createProbes((environmentId) => {
    const today = new Date().toLocaleDateString("en-CA");
    return requestFor(environmentId)((client) =>
      client[TASKS_RPC_METHODS.scheduleRange]({ from: today, to: today }),
    );
  }, notify);
  const probes = [groupProbes, plannerProbes];

  const onSession = (environmentId: EnvironmentId, next: TasksSession) => {
    const last = sessions.get(environmentId)!;
    // A connection or session that is away for a moment is the same one until another comes.
    const connection = next.connection ?? last.connection;
    const grant = next.grant ?? last.grant;
    sessions.set(environmentId, { connection, grant, denied: next.denied });
    if (next.denied !== last.denied) {
      for (const probe of probes)
        probe.decide(environmentId, next.denied ? "unavailable" : undefined);
    } else if (
      !next.denied &&
      ((last.connection !== null && connection !== last.connection) ||
        (last.grant !== null && grant !== last.grant))
    ) {
      for (const probe of probes) probe.revalidate(environmentId);
    }
  };

  const followSession = (environmentId: EnvironmentId) => {
    if (watchSession === undefined || sessions.has(environmentId)) return;
    sessions.set(environmentId, { connection: null, grant: null, denied: false });
    // Access is first read while rendering, when nothing may be notified.
    queueMicrotask(() => watchSession(environmentId, (next) => onSession(environmentId, next)));
  };

  const readAccess = (environmentId: EnvironmentId) => {
    followSession(environmentId);
    const availability = groupProbes.read(environmentId);
    return resolveTasksWebAccess({
      availability,
      ...(availability === "unavailable"
        ? { reason: "The connected server does not serve Tasks." }
        : {}),
    });
  };

  return {
    readAccess,
    readClient: (environmentId) => {
      let client = clients.get(environmentId);
      if (client === undefined) {
        client = createTasksWebRpcClient(requestFor(environmentId), {
          getAccess: () => readAccess(environmentId),
        });
        clients.set(environmentId, client);
      }
      return client;
    },
    readPlannerAvailability: (environmentId) => {
      followSession(environmentId);
      return plannerProbes.read(environmentId);
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    onRevoked: (listener) => {
      revokedListeners.add(listener);
      return () => {
        revokedListeners.delete(listener);
      };
    },
    revision: () => revision,
  };
}
