import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  EnvironmentId,
  IsoDateTime,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import type {
  PlanOrchestratorChange,
  PlanOrchestratorDefaults,
  ThreadPlanOrchestratorState,
} from "@t3tools/tasks-contracts/v1";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { assert, test } from "vite-plus/test";

import { gateOnAccess } from "../accessGate.ts";
import { createTasksEnvironmentAccess } from "../environmentAccess.ts";
import { type TasksSession, watchTasksSession } from "../environmentSession.ts";
import type { TasksWebRpcRequest } from "../rpc/index.ts";
import { orchestratorSetInput, orchestratorSettingsView } from "./orchestratorSettings.ts";
import {
  createPlanOrchestratorStore,
  EMPTY_ORCHESTRATOR_DEFAULTS_SNAPSHOT,
  EMPTY_THREAD_ORCHESTRATOR_SNAPSHOT,
  formatOrchestratorModelPair,
} from "./orchestratorStore.ts";

const envId = EnvironmentId.make("env-1");
const threadId = ThreadId.make("thread-1");
const plannerModel = { instanceId: ProviderInstanceId.make("claude"), model: "opus" };
const executorModel = { instanceId: ProviderInstanceId.make("codex"), model: "luna" };

const defaults: PlanOrchestratorDefaults = {
  plannerModel,
  executorModel,
  approvalMode: "auto",
  reviewAfterExecution: true,
  maxCycles: 4,
  defaultEnabled: false,
  updatedAt: IsoDateTime.make("2026-12-27T12:00:00.000Z"),
};

const threadState: ThreadPlanOrchestratorState = {
  threadId,
  enabled: true,
  plannerModel,
  executorModel,
  approvalMode: "auto",
  reviewAfterExecution: true,
  maxCycles: 4,
  phase: "idle",
  cycleCount: 0,
  activeRunId: null,
  pendingApprovalId: null,
  pendingPlan: null,
  pendingPlanSummary: null,
  lastPlan: null,
  lastPlanSummary: null,
  updatedAt: IsoDateTime.make("2026-12-27T12:00:00.000Z"),
};

const flush = async () => {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
};

test("loads defaults and thread state and reacts to live change events", async () => {
  let listener: ((change: PlanOrchestratorChange) => void) | undefined;
  let currentDefaults = defaults;
  let currentThread = threadState;

  const store = createPlanOrchestratorStore({
    client: () => ({
      orchestrator: {
        getDefaults: async () => currentDefaults,
        updateDefaults: async () => currentDefaults,
        getThread: async () => currentThread,
        setThread: async () => currentThread,
        approvePlan: async () => currentThread,
        dismissPlan: async () => currentThread,
        resetThread: async () => currentThread,
        subscribe: (onChange) => {
          listener = onChange;
          return () => {
            listener = undefined;
          };
        },
      },
    }),
  });

  const stopDefaults = store.subscribeDefaults(envId, () => {});
  const stopThread = store.subscribeThread(envId, threadId, () => {});
  await flush();

  assert.deepStrictEqual(store.readDefaults(envId).defaults, defaults);
  assert.deepStrictEqual(store.readThread(envId, threadId).state, threadState);
  assert.equal(formatOrchestratorModelPair(plannerModel, executorModel), "opus -> luna");

  currentDefaults = { ...defaults, defaultEnabled: true };
  currentThread = { ...threadState, phase: "planning" };
  listener?.({ kind: "changed", sequence: 1, defaultsChanged: true, threadIds: [threadId] });
  await flush();

  assert.isTrue(store.readDefaults(envId).defaults?.defaultEnabled);
  assert.equal(store.readThread(envId, threadId).state?.phase, "planning");

  stopDefaults();
  stopThread();
  assert.isUndefined(listener);
});

test("marks environment unsupported when server returns unknown method error", async () => {
  const unknownError = new Error(
    "Unknown request tag: upcomputer.plan-orchestrator.v1.getDefaults",
  );
  const store = createPlanOrchestratorStore({
    client: () => ({
      orchestrator: {
        getDefaults: async () => {
          throw unknownError;
        },
        updateDefaults: async () => defaults,
        getThread: async () => {
          throw unknownError;
        },
        setThread: async () => threadState,
        approvePlan: async () => threadState,
        dismissPlan: async () => threadState,
        resetThread: async () => threadState,
        subscribe: () => () => {},
      },
    }),
  });

  const stop = store.subscribeDefaults(envId, () => {});
  await flush();
  assert.isTrue(store.readDefaults(envId).unsupported);
  stop();
});

test("a chat's state follows access that arrives late and ends", async () => {
  let streams = 0;
  let canReadAgents = false;
  let accessChanged = () => {};
  const store = createPlanOrchestratorStore({
    client: () => ({
      orchestrator: {
        getDefaults: async () => defaults,
        updateDefaults: async () => defaults,
        getThread: async () => threadState,
        setThread: async () => threadState,
        approvePlan: async () => threadState,
        dismissPlan: async () => threadState,
        resetThread: async () => threadState,
        subscribe: () => {
          streams += 1;
          return () => {
            streams -= 1;
          };
        },
      },
    }),
  });
  const gated = gateOnAccess(
    {
      readAccess: () => ({ canReadAgents }),
      subscribe: (listener) => {
        accessChanged = listener;
        return () => {};
      },
    },
    envId,
    {
      subscribe: (computer, listener) => store.subscribeThread(computer, threadId, listener),
      getSnapshot: (computer) => store.readThread(computer, threadId),
    },
    EMPTY_THREAD_ORCHESTRATOR_SNAPSHOT,
  );
  const stop = gated.subscribe(() => {});
  assert.equal(streams, 0);
  canReadAgents = true;
  accessChanged();
  assert.equal(streams, 1);
  await flush();
  assert.deepEqual(gated.getSnapshot().state, threadState);
  canReadAgents = false;
  accessChanged();
  assert.equal(streams, 0);
  assert.equal(gated.getSnapshot(), EMPTY_THREAD_ORCHESTRATOR_SNAPSHOT);
  stop();
});

/** A computer's saved chat states, which a test changes behind the store's back. */
function chats(initial: ThreadPlanOrchestratorState) {
  const saved = new Map([[initial.threadId, initial]]);
  let listener: ((change: PlanOrchestratorChange) => void) | undefined;
  const threadReads: ThreadId[] = [];
  const store = createPlanOrchestratorStore({
    client: () => ({
      orchestrator: {
        getDefaults: async () => defaults,
        updateDefaults: async () => defaults,
        getThread: async (input) => {
          threadReads.push(input.threadId);
          return saved.get(input.threadId) ?? null;
        },
        setThread: async () => threadState,
        approvePlan: async () => threadState,
        dismissPlan: async () => threadState,
        resetThread: async () => threadState,
        subscribe: (onChange) => {
          listener = onChange;
          return () => {
            listener = undefined;
          };
        },
      },
    }),
  });
  return {
    saved,
    store,
    threadReads,
    send: (change: PlanOrchestratorChange) => listener?.(change),
  };
}

const waitingFor = (approvalId: string): ThreadPlanOrchestratorState => ({
  ...threadState,
  phase: "awaiting_approval",
  pendingApprovalId: approvalId,
});
const otherThreadId = ThreadId.make("thread-2");

test("reopening a chat after a reconnect reads the approval that replaced the cached one", async () => {
  const { saved, store, send } = chats(waitingFor("first"));
  const stopOther = store.subscribeThread(envId, otherThreadId, () => {});
  store.subscribeThread(envId, threadId, () => {})();
  await flush();
  assert.equal(store.readThread(envId, threadId).state?.pendingApprovalId, "first");

  // The plan is replaced while disconnected, so only the sync after reconnecting tells.
  saved.set(threadId, waitingFor("second"));
  send({ kind: "sync", sequence: 9, defaultsChanged: true, threadIds: [] });
  assert.isFalse(store.readThread(envId, threadId).loaded);

  const stop = store.subscribeThread(envId, threadId, () => {});
  await flush();
  assert.equal(store.readThread(envId, threadId).state?.pendingApprovalId, "second");
  stop();
  stopOther();
});

test("a chat closed with every other one is read again when the stream reopens", async () => {
  const { saved, store, threadReads } = chats(waitingFor("first"));
  store.subscribeThread(envId, threadId, () => {})();
  await flush();
  saved.set(threadId, waitingFor("second"));

  const stopOther = store.subscribeThread(envId, otherThreadId, () => {});
  const stop = store.subscribeThread(envId, threadId, () => {});
  await flush();
  assert.deepEqual(threadReads, [threadId, otherThreadId, threadId]);
  assert.equal(store.readThread(envId, threadId).state?.pendingApprovalId, "second");
  stop();
  stopOther();
});

test("a denied session ends access at once and drops what the computer had sent", async () => {
  const { store } = chats(waitingFor("first"));
  let changeSession: (session: TasksSession) => void = () => {};
  let answer: () => Promise<unknown> = async () => ({ runCounts: [] });
  let asked = 0;
  const access = createTasksEnvironmentAccess(
    () =>
      (() => {
        asked += 1;
        return answer();
      }) as TasksWebRpcRequest,
    (_, listener) => {
      changeSession = listener;
      return () => {};
    },
  );
  access.onRevoked(store.forgetEnvironment);
  const session = { connection: {}, grant: "reader", denied: false };
  access.readAccess(envId);
  await flush();
  changeSession(session);
  assert.isTrue(access.readAccess(envId).canReadAgents);
  store.subscribeThread(envId, threadId, () => {})();
  await flush();
  assert.isTrue(store.readThread(envId, threadId).loaded);

  // A connection that is only away keeps the answer; its replacement is asked again.
  changeSession({ ...session, connection: null, grant: null });
  assert.equal(asked, 1);
  const reconnected = { ...session, connection: {} };
  changeSession(reconnected);
  assert.equal(asked, 2);
  assert.isTrue(access.readAccess(envId).canReadAgents);
  await flush();
  assert.isTrue(store.readThread(envId, threadId).loaded);

  changeSession({ ...reconnected, grant: null, denied: true });
  assert.equal(access.readAccess(envId).availability, "unavailable");
  assert.equal(store.readThread(envId, threadId), EMPTY_THREAD_ORCHESTRATOR_SNAPSHOT);

  changeSession(reconnected);
  assert.equal(access.readAccess(envId).availability, "loading");
  await flush();
  assert.isTrue(access.readAccess(envId).canReadAgents);

  // Another server behind the same address may not serve Tasks at all.
  answer = async () => {
    throw new Error("Unknown request tag: tasks.runCounts");
  };
  changeSession({ ...reconnected, connection: {} });
  await flush();
  assert.equal(access.readAccess(envId).availability, "unavailable");
});

test("a session's connection, grant and denial are followed from the app's own state", () => {
  const registry = AtomRegistry.make();
  const connection = Atom.make(AsyncResult.success(Option.none<object>()));
  const session = Atom.make<AsyncResult.AsyncResult<object, unknown>>(AsyncResult.initial());
  const seen: TasksSession[] = [];
  const stop = watchTasksSession(registry, {
    transportSessionAtom: () => connection,
    sessionStateAtom: () => session,
  } as never)(envId, (next) => seen.push(next));
  assert.deepEqual(seen.at(-1), { connection: null, grant: null, denied: false });

  const socket = {};
  // Hermes lacks Array.prototype.toSorted. Session scopes are also shared with the host app.
  const scopes = [AuthOrchestrationReadScope, AuthOrchestrationOperateScope];
  Object.defineProperty(scopes, "toSorted", { value: undefined });
  const signedIn = { authenticated: true, sessionId: "me", scopes: Object.freeze(scopes) };
  registry.set(connection, AsyncResult.success(Option.some(socket)));
  registry.set(session, AsyncResult.success(signedIn));
  assert.equal(seen.at(-1)?.connection, socket);
  assert.isFalse(seen.at(-1)?.denied);
  const reader = seen.at(-1)?.grant;
  assert.equal(
    reader,
    JSON.stringify(["me", [AuthOrchestrationOperateScope, AuthOrchestrationReadScope]]),
  );
  registry.set(session, AsyncResult.success({ ...signedIn, scopes: [...scopes].reverse() }));
  assert.equal(seen.at(-1)?.grant, reader);

  registry.set(session, AsyncResult.success({ ...signedIn, scopes: [] }));
  assert.isTrue(seen.at(-1)?.denied);
  assert.notEqual(seen.at(-1)?.grant, reader);
  stop();
});

test("settings are editable only once the computer's own have loaded", () => {
  const thread = { state: threadState, loaded: true, failed: false, unsupported: false };
  const saved = { defaults, loaded: true, failed: false, unsupported: false };
  const noThread = EMPTY_THREAD_ORCHESTRATOR_SNAPSHOT;
  const noDefaults = EMPTY_ORCHESTRATOR_DEFAULTS_SNAPSHOT;
  assert.equal(orchestratorSettingsView(noThread, saved), "loading");
  assert.equal(orchestratorSettingsView({ ...noThread, failed: true }, saved), "failed");
  assert.equal(orchestratorSettingsView({ ...thread, state: null }, noDefaults), "loading");
  assert.equal(
    orchestratorSettingsView({ ...thread, state: null }, { ...noDefaults, failed: true }),
    "failed",
  );
  assert.equal(orchestratorSettingsView({ ...thread, state: null }, saved), "ready");
  assert.equal(orchestratorSettingsView(thread, noDefaults), "ready");
});

test("a change sends only its own field, plus a model the computer has none of", () => {
  const thread = { state: null, loaded: true, failed: false, unsupported: false };
  const saved = { defaults, loaded: true, failed: false, unsupported: false };
  const change = { reviewAfterExecution: false };
  assert.deepEqual(
    orchestratorSetInput(threadId, change, { thread, defaults: saved }, plannerModel),
    {
      threadId,
      reviewAfterExecution: false,
    },
  );
  const noExecutor = { ...saved, defaults: { ...defaults, executorModel: null } };
  assert.deepEqual(
    orchestratorSetInput(threadId, change, { thread, defaults: noExecutor }, plannerModel),
    { threadId, executorModel: plannerModel, reviewAfterExecution: false },
  );
});
