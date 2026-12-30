import type { SessionGrantInput } from "@t3tools/contracts";
import {
  ARTIFACTS_RPC_METHODS,
  BOT_CONNECTIONS_RPC_METHODS,
  TASK_AGENTS_RPC_METHODS,
  BOTS_RPC_METHODS,
  SHARED_MEMORY_RPC_METHODS,
  PLAN_ORCHESTRATOR_RPC_METHODS,
  TASK_AUTOMATIONS_RPC_METHODS,
  TASKS_RPC_METHODS,
} from "@t3tools/tasks-contracts/v1";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import {
  createArtifactChangeSubscription,
  createSharedMemoryChangeSubscription,
  createPlanOrchestratorChangeSubscription,
  createTaskChangeSubscription,
  type SubscribeArtifactChanges,
  type SubscribeSharedMemoryChanges,
  type SubscribePlanOrchestratorChanges,
  createBotConnectionChangeSubscription,
  type SubscribeBotConnectionChanges,
  type SubscribeTaskChanges,
} from "./taskChanges.ts";

import {
  createBotConnectionCapabilityGate,
  TasksWebCapabilityUnavailableError,
  type TasksWebAccess,
} from "./capabilityGate.ts";
import type { TasksWsRpcProtocolClient } from "./tasksRpcGroup.ts";

type RpcTag = keyof TasksWsRpcProtocolClient & string;
type RpcMethod<Tag extends RpcTag> = TasksWsRpcProtocolClient[Tag];
type RpcInput<Tag extends RpcTag> = Parameters<RpcMethod<Tag>>[0];
type RpcSuccess<Tag extends RpcTag> =
  RpcMethod<Tag> extends (input: any, options?: any) => Effect.Effect<infer Success, any, any>
    ? Success
    : never;
type RpcFailure<Tag extends RpcTag> =
  RpcMethod<Tag> extends (input: any, options?: any) => Effect.Effect<any, infer Failure, any>
    ? Failure
    : never;
type RpcUnaryMethod<Tag extends RpcTag> =
  RpcMethod<Tag> extends (input: any, options?: any) => Effect.Effect<infer Success, any, any>
    ? (input: RpcInput<Tag>) => Promise<Success>
    : never;

type BotConnectionMethods = typeof BOT_CONNECTIONS_RPC_METHODS;
type BotConnectionUnaryKey = Exclude<keyof BotConnectionMethods, "subscribe">;

export type BotConnectionsRpcClient = {
  readonly [Key in BotConnectionUnaryKey]: RpcUnaryMethod<BotConnectionMethods[Key]>;
} & { readonly subscribe: SubscribeBotConnectionChanges };

export interface TasksWebRpcClient {
  readonly botConnections: BotConnectionsRpcClient;
  readonly artifacts: {
    readonly list: RpcUnaryMethod<typeof ARTIFACTS_RPC_METHODS.list>;
    readonly get: RpcUnaryMethod<typeof ARTIFACTS_RPC_METHODS.get>;
    readonly getVersion: RpcUnaryMethod<typeof ARTIFACTS_RPC_METHODS.getVersion>;
    readonly listVersions: RpcUnaryMethod<typeof ARTIFACTS_RPC_METHODS.listVersions>;
    readonly restoreVersion: RpcUnaryMethod<typeof ARTIFACTS_RPC_METHODS.restoreVersion>;
    readonly updateState: RpcUnaryMethod<typeof ARTIFACTS_RPC_METHODS.updateState>;
    readonly setArchived: RpcUnaryMethod<typeof ARTIFACTS_RPC_METHODS.setArchived>;
    readonly thumbnail: RpcUnaryMethod<typeof ARTIFACTS_RPC_METHODS.thumbnail>;
    readonly asset: RpcUnaryMethod<typeof ARTIFACTS_RPC_METHODS.asset>;
    readonly subscribe: SubscribeArtifactChanges;
  };
  readonly bots: {
    readonly extract: RpcUnaryMethod<typeof BOTS_RPC_METHODS.extract>;
    readonly list: RpcUnaryMethod<typeof BOTS_RPC_METHODS.list>;
    readonly save: RpcUnaryMethod<typeof BOTS_RPC_METHODS.save>;
    readonly remove: RpcUnaryMethod<typeof BOTS_RPC_METHODS.remove>;
    readonly setArchived: RpcUnaryMethod<typeof BOTS_RPC_METHODS.setArchived>;
    readonly memory: RpcUnaryMethod<typeof BOTS_RPC_METHODS.memory>;
    readonly remember: RpcUnaryMethod<typeof BOTS_RPC_METHODS.remember>;
    readonly forget: RpcUnaryMethod<typeof BOTS_RPC_METHODS.forget>;
    readonly proposals: RpcUnaryMethod<typeof BOTS_RPC_METHODS.proposals>;
    readonly acceptProposal: RpcUnaryMethod<typeof BOTS_RPC_METHODS.acceptProposal>;
    readonly rejectProposal: RpcUnaryMethod<typeof BOTS_RPC_METHODS.rejectProposal>;
    readonly assign: RpcUnaryMethod<typeof BOTS_RPC_METHODS.assign>;
    readonly mention: RpcUnaryMethod<typeof BOTS_RPC_METHODS.mention>;
    readonly groups: RpcUnaryMethod<typeof BOTS_RPC_METHODS.groups>;
    readonly openGroup: RpcUnaryMethod<typeof BOTS_RPC_METHODS.openGroup>;
    readonly saveGroup: RpcUnaryMethod<typeof BOTS_RPC_METHODS.saveGroup>;
    readonly removeGroup: RpcUnaryMethod<typeof BOTS_RPC_METHODS.removeGroup>;
    readonly sendMessage: RpcUnaryMethod<typeof BOTS_RPC_METHODS.sendMessage>;
    readonly coordinate: RpcUnaryMethod<typeof BOTS_RPC_METHODS.coordinate>;
    readonly introduce: RpcUnaryMethod<typeof BOTS_RPC_METHODS.introduce>;
    readonly groupFeed: RpcUnaryMethod<typeof BOTS_RPC_METHODS.groupFeed>;
    readonly archivedMemory: RpcUnaryMethod<typeof BOTS_RPC_METHODS.archivedMemory>;
    readonly restoreMemory: RpcUnaryMethod<typeof BOTS_RPC_METHODS.restoreMemory>;
    readonly setMemoryInclusion: RpcUnaryMethod<typeof BOTS_RPC_METHODS.setMemoryInclusion>;
  };

  readonly sharedMemory: {
    readonly status: RpcUnaryMethod<typeof SHARED_MEMORY_RPC_METHODS.status>;
    readonly updateSettings: RpcUnaryMethod<typeof SHARED_MEMORY_RPC_METHODS.updateSettings>;
    readonly list: RpcUnaryMethod<typeof SHARED_MEMORY_RPC_METHODS.list>;
    readonly history: RpcUnaryMethod<typeof SHARED_MEMORY_RPC_METHODS.history>;
    readonly save: RpcUnaryMethod<typeof SHARED_MEMORY_RPC_METHODS.save>;
    readonly setLocked: RpcUnaryMethod<typeof SHARED_MEMORY_RPC_METHODS.setLocked>;
    readonly forget: RpcUnaryMethod<typeof SHARED_MEMORY_RPC_METHODS.forget>;
    readonly extractNow: RpcUnaryMethod<typeof SHARED_MEMORY_RPC_METHODS.extractNow>;
    readonly subscribe: SubscribeSharedMemoryChanges;
  };

  readonly orchestrator: {
    readonly getDefaults: RpcUnaryMethod<typeof PLAN_ORCHESTRATOR_RPC_METHODS.getDefaults>;
    readonly updateDefaults: RpcUnaryMethod<typeof PLAN_ORCHESTRATOR_RPC_METHODS.updateDefaults>;
    readonly getThread: RpcUnaryMethod<typeof PLAN_ORCHESTRATOR_RPC_METHODS.getThread>;
    readonly setThread: RpcUnaryMethod<typeof PLAN_ORCHESTRATOR_RPC_METHODS.setThread>;
    readonly approvePlan: RpcUnaryMethod<typeof PLAN_ORCHESTRATOR_RPC_METHODS.approvePlan>;
    readonly dismissPlan: RpcUnaryMethod<typeof PLAN_ORCHESTRATOR_RPC_METHODS.dismissPlan>;
    readonly resetThread: RpcUnaryMethod<typeof PLAN_ORCHESTRATOR_RPC_METHODS.resetThread>;
    readonly subscribe: SubscribePlanOrchestratorChanges;
  };
  readonly tasks: {
    readonly create: RpcUnaryMethod<typeof TASKS_RPC_METHODS.create>;
    readonly search: RpcUnaryMethod<typeof TASKS_RPC_METHODS.search>;
    readonly page: RpcUnaryMethod<typeof TASKS_RPC_METHODS.page>;
    readonly statusCounts: RpcUnaryMethod<typeof TASKS_RPC_METHODS.statusCounts>;
    readonly runCounts: RpcUnaryMethod<typeof TASKS_RPC_METHODS.runCounts>;
    readonly threadRunCounts: RpcUnaryMethod<typeof TASKS_RPC_METHODS.threadRunCounts>;
    readonly markThreadsSeen: RpcUnaryMethod<typeof TASKS_RPC_METHODS.markThreadsSeen>;
    readonly threadTasks: RpcUnaryMethod<typeof TASKS_RPC_METHODS.threadTasks>;
    readonly items: RpcUnaryMethod<typeof TASKS_RPC_METHODS.items>;
    readonly subscribe: SubscribeTaskChanges;
    readonly get: RpcUnaryMethod<typeof TASKS_RPC_METHODS.get>;
    readonly update: RpcUnaryMethod<typeof TASKS_RPC_METHODS.update>;
    readonly reorder: RpcUnaryMethod<typeof TASKS_RPC_METHODS.reorder>;
    readonly reorderMany: RpcUnaryMethod<typeof TASKS_RPC_METHODS.reorderMany>;
    readonly delete: RpcUnaryMethod<typeof TASKS_RPC_METHODS.delete>;
    readonly addTag: RpcUnaryMethod<typeof TASKS_RPC_METHODS.addTag>;
    readonly removeTag: RpcUnaryMethod<typeof TASKS_RPC_METHODS.removeTag>;
    readonly appendEvent: RpcUnaryMethod<typeof TASKS_RPC_METHODS.appendEvent>;
    readonly events: RpcUnaryMethod<typeof TASKS_RPC_METHODS.events>;
    readonly archive: RpcUnaryMethod<typeof TASKS_RPC_METHODS.archive>;
    readonly unarchive: RpcUnaryMethod<typeof TASKS_RPC_METHODS.unarchive>;
    readonly getPromptSettings: RpcUnaryMethod<typeof TASKS_RPC_METHODS.getPromptSettings>;
    readonly updatePromptSettings: RpcUnaryMethod<typeof TASKS_RPC_METHODS.updatePromptSettings>;
    readonly scheduleRange: RpcUnaryMethod<typeof TASKS_RPC_METHODS.scheduleRange>;
    readonly scheduleForTask: RpcUnaryMethod<typeof TASKS_RPC_METHODS.scheduleForTask>;
    readonly scheduleProgress: RpcUnaryMethod<typeof TASKS_RPC_METHODS.scheduleProgress>;
    readonly scheduleAdd: RpcUnaryMethod<typeof TASKS_RPC_METHODS.scheduleAdd>;
    readonly scheduleUpdate: RpcUnaryMethod<typeof TASKS_RPC_METHODS.scheduleUpdate>;
    readonly scheduleMove: RpcUnaryMethod<typeof TASKS_RPC_METHODS.scheduleMove>;
    readonly scheduleCopy: RpcUnaryMethod<typeof TASKS_RPC_METHODS.scheduleCopy>;
    readonly scheduleDelete: RpcUnaryMethod<typeof TASKS_RPC_METHODS.scheduleDelete>;
    readonly scheduleMoveOpen: RpcUnaryMethod<typeof TASKS_RPC_METHODS.scheduleMoveOpen>;
    readonly getScheduleSettings: RpcUnaryMethod<typeof TASKS_RPC_METHODS.getScheduleSettings>;
    readonly updateScheduleSettings: RpcUnaryMethod<
      typeof TASKS_RPC_METHODS.updateScheduleSettings
    >;
    readonly getListSettings: RpcUnaryMethod<typeof TASKS_RPC_METHODS.getListSettings>;
    readonly updateListSettings: RpcUnaryMethod<typeof TASKS_RPC_METHODS.updateListSettings>;
    readonly getInstructionUpdates: RpcUnaryMethod<typeof TASKS_RPC_METHODS.getInstructionUpdates>;
    readonly updateInstructionUpdates: RpcUnaryMethod<
      typeof TASKS_RPC_METHODS.updateInstructionUpdates
    >;
  };
  readonly agents: {
    readonly upsert: RpcUnaryMethod<typeof TASK_AGENTS_RPC_METHODS.upsert>;
    readonly search: RpcUnaryMethod<typeof TASK_AGENTS_RPC_METHODS.search>;
    readonly delete: RpcUnaryMethod<typeof TASK_AGENTS_RPC_METHODS.delete>;
    readonly searchRuns: RpcUnaryMethod<typeof TASK_AGENTS_RPC_METHODS.searchRuns>;
    readonly stopRun: RpcUnaryMethod<typeof TASK_AGENTS_RPC_METHODS.stopRun>;
    readonly messageRun: RpcUnaryMethod<typeof TASK_AGENTS_RPC_METHODS.messageRun>;
  };
  readonly automations: {
    readonly upsert: RpcUnaryMethod<typeof TASK_AUTOMATIONS_RPC_METHODS.upsert>;
    readonly search: RpcUnaryMethod<typeof TASK_AUTOMATIONS_RPC_METHODS.search>;
    readonly setStatus: RpcUnaryMethod<typeof TASK_AUTOMATIONS_RPC_METHODS.setStatus>;
    readonly delete: RpcUnaryMethod<typeof TASK_AUTOMATIONS_RPC_METHODS.delete>;
    readonly searchRuns: RpcUnaryMethod<typeof TASK_AUTOMATIONS_RPC_METHODS.searchRuns>;
    readonly reorder: RpcUnaryMethod<typeof TASK_AUTOMATIONS_RPC_METHODS.reorder>;
  };
}

export interface CreateTasksWebRpcClientOptions {
  readonly getAccess: () => TasksWebAccess;
  readonly getSession?: () => SessionGrantInput;
}

type AccessFlag =
  | "canReadTasks"
  | "canMutateTasks"
  | "canReadAgents"
  | "canMutateAgents"
  | "canReadAutomations"
  | "canMutateAutomations";

/** Runs one call against an environment's current session client. */
export type TasksWebRpcRequest = <A, E>(
  execute: (client: TasksWsRpcProtocolClient) => Effect.Effect<A, E>,
  authorization?: { readonly method: string; readonly input: unknown },
) => Promise<A>;

export function createTasksWebRpcClient(
  requestRpc: TasksWebRpcRequest,
  options: CreateTasksWebRpcClientOptions,
): TasksWebRpcClient {
  const send = <Tag extends RpcTag>(tag: Tag, input: RpcInput<Tag>): Promise<RpcSuccess<Tag>> => {
    return requestRpc(
      (client) => {
        const method = client[tag] as unknown as (
          payload: RpcInput<Tag>,
        ) => Effect.Effect<RpcSuccess<Tag>, RpcFailure<Tag>, never>;
        return method(input);
      },
      {
        method: tag,
        // These scopes depend only on the method. Keep secret writes out of command metadata.
        input:
          tag === BOT_CONNECTIONS_RPC_METHODS.save ||
          tag === BOT_CONNECTIONS_RPC_METHODS.setCredentials
            ? undefined
            : input,
      },
    );
  };

  const request = <Tag extends RpcTag>(
    operation: string,
    required: AccessFlag,
    tag: Tag,
    input: RpcInput<Tag>,
  ): Promise<RpcSuccess<Tag>> => {
    const access = options.getAccess();
    if (!access[required]) {
      return Promise.reject(
        new TasksWebCapabilityUnavailableError({ operation, reason: access.reason }),
      );
    }
    return send(tag, input);
  };

  const connections = createBotConnectionCapabilityGate(
    () => send(BOT_CONNECTIONS_RPC_METHODS.availability, {}),
    options.getSession,
  );
  const connectionMethod =
    <Key extends Exclude<BotConnectionUnaryKey, "availability">>(key: Key) =>
    async (input: RpcInput<BotConnectionMethods[Key]>) => {
      await connections.requireAccess(key);
      return send(BOT_CONNECTIONS_RPC_METHODS[key], input);
    };

  /** Runs a change stream of the environment until `signal` aborts. */
  const listen = async <Event, E>(
    operation:
      | "sharedMemory.subscribe"
      | "orchestrator.subscribe"
      | "tasks.subscribe"
      | "artifacts.subscribe"
      | "botConnections.subscribe",
    signal: AbortSignal,
    open: (client: TasksWsRpcProtocolClient) => Stream.Stream<Event, E>,
    listener: (event: Event) => void,
    required: AccessFlag = "canReadTasks",
  ) => {
    const connectionsStream = operation === "botConnections.subscribe";
    if (connectionsStream) {
      await connections.requireAccess("subscribe");
      if (signal.aborted) return;
    } else {
      const access = options.getAccess();
      if (!access[required])
        throw new TasksWebCapabilityUnavailableError({ operation, reason: access.reason });
    }
    return requestRpc(
      (client) => {
        const aborted = Effect.callback<void>((resume) => {
          const stop = () => resume(Effect.void);
          if (signal.aborted) stop();
          else signal.addEventListener("abort", stop, { once: true });
          return Effect.sync(() => signal.removeEventListener("abort", stop));
        });
        return open(client).pipe(
          Stream.runForEach((event) => Effect.sync(() => listener(event))),
          Effect.raceFirst(aborted),
        );
      },
      connectionsStream ? { method: BOT_CONNECTIONS_RPC_METHODS.subscribe, input: {} } : undefined,
    );
  };
  const subscribe = createTaskChangeSubscription((signal, listener) =>
    listen(
      "tasks.subscribe",
      signal,
      (client) => client[TASKS_RPC_METHODS.subscribe]({}),
      listener,
    ),
  );
  const subscribeArtifacts = createArtifactChangeSubscription((signal, listener) =>
    listen(
      "artifacts.subscribe",
      signal,
      (client) => client[ARTIFACTS_RPC_METHODS.subscribe]({}),
      listener,
    ),
  );
  const subscribeConnections = createBotConnectionChangeSubscription((signal, listener, onReady) =>
    listen(
      "botConnections.subscribe",
      signal,
      (client) =>
        client[BOT_CONNECTIONS_RPC_METHODS.subscribe]({}).pipe(
          Stream.onStart(Effect.sync(onReady)),
        ),
      listener,
    ),
  );

  const subscribeOrchestrator = createPlanOrchestratorChangeSubscription((signal, listener) =>
    listen(
      "orchestrator.subscribe",
      signal,
      (client) => client[PLAN_ORCHESTRATOR_RPC_METHODS.subscribe]({}),
      listener,
    ),
  );

  const subscribeSharedMemory = createSharedMemoryChangeSubscription((signal, listener) =>
    listen(
      "sharedMemory.subscribe",
      signal,
      (client) => client[SHARED_MEMORY_RPC_METHODS.subscribe]({}),
      listener,
      "canReadAgents",
    ),
  );

  return {
    sharedMemory: {
      status: (input) =>
        request("sharedMemory.status", "canReadAgents", SHARED_MEMORY_RPC_METHODS.status, input),
      updateSettings: (input) =>
        request(
          "sharedMemory.updateSettings",
          "canMutateAgents",
          SHARED_MEMORY_RPC_METHODS.updateSettings,
          input,
        ),
      list: (input) =>
        request("sharedMemory.list", "canReadAgents", SHARED_MEMORY_RPC_METHODS.list, input),
      history: (input) =>
        request("sharedMemory.history", "canReadAgents", SHARED_MEMORY_RPC_METHODS.history, input),
      save: (input) =>
        request("sharedMemory.save", "canMutateAgents", SHARED_MEMORY_RPC_METHODS.save, input),
      setLocked: (input) =>
        request(
          "sharedMemory.setLocked",
          "canMutateAgents",
          SHARED_MEMORY_RPC_METHODS.setLocked,
          input,
        ),
      forget: (input) =>
        request("sharedMemory.forget", "canMutateAgents", SHARED_MEMORY_RPC_METHODS.forget, input),
      extractNow: (input) =>
        request(
          "sharedMemory.extractNow",
          "canMutateAgents",
          SHARED_MEMORY_RPC_METHODS.extractNow,
          input,
        ),
      subscribe: subscribeSharedMemory,
    },
    orchestrator: {
      getDefaults: (input) =>
        request(
          "orchestrator.getDefaults",
          "canReadAgents",
          PLAN_ORCHESTRATOR_RPC_METHODS.getDefaults,
          input,
        ),
      updateDefaults: (input) =>
        request(
          "orchestrator.updateDefaults",
          "canMutateAgents",
          PLAN_ORCHESTRATOR_RPC_METHODS.updateDefaults,
          input,
        ),
      getThread: (input) =>
        request(
          "orchestrator.getThread",
          "canReadAgents",
          PLAN_ORCHESTRATOR_RPC_METHODS.getThread,
          input,
        ),
      setThread: (input) =>
        request(
          "orchestrator.setThread",
          "canMutateAgents",
          PLAN_ORCHESTRATOR_RPC_METHODS.setThread,
          input,
        ),
      approvePlan: (input) =>
        request(
          "orchestrator.approvePlan",
          "canMutateAgents",
          PLAN_ORCHESTRATOR_RPC_METHODS.approvePlan,
          input,
        ),
      dismissPlan: (input) =>
        request(
          "orchestrator.dismissPlan",
          "canMutateAgents",
          PLAN_ORCHESTRATOR_RPC_METHODS.dismissPlan,
          input,
        ),
      resetThread: (input) =>
        request(
          "orchestrator.resetThread",
          "canMutateAgents",
          PLAN_ORCHESTRATOR_RPC_METHODS.resetThread,
          input,
        ),
      subscribe: subscribeOrchestrator,
    },
    botConnections: {
      availability: connections.probe,
      catalog: connectionMethod("catalog"),
      list: connectionMethod("list"),
      get: connectionMethod("get"),
      status: connectionMethod("status"),
      activity: connectionMethod("activity"),
      listLinkableServers: connectionMethod("listLinkableServers"),
      setPolicy: connectionMethod("setPolicy"),
      save: connectionMethod("save"),
      remove: connectionMethod("remove"),
      setEnabled: connectionMethod("setEnabled"),
      setCredentials: connectionMethod("setCredentials"),
      clearCredentials: connectionMethod("clearCredentials"),
      test: connectionMethod("test"),
      discoverTools: connectionMethod("discoverTools"),
      startOAuth: connectionMethod("startOAuth"),
      oauthStatus: connectionMethod("oauthStatus"),
      cancelOAuth: connectionMethod("cancelOAuth"),
      disconnectOAuth: connectionMethod("disconnectOAuth"),
      linkServer: connectionMethod("linkServer"),
      unlinkServer: connectionMethod("unlinkServer"),
      saveBinding: connectionMethod("saveBinding"),
      removeBinding: connectionMethod("removeBinding"),
      retryDelivery: connectionMethod("retryDelivery"),
      approveAction: connectionMethod("approveAction"),
      rejectAction: connectionMethod("rejectAction"),
      subscribe: subscribeConnections,
    },
    artifacts: {
      list: (input) => request("artifacts.list", "canReadTasks", ARTIFACTS_RPC_METHODS.list, input),
      get: (input) => request("artifacts.get", "canReadTasks", ARTIFACTS_RPC_METHODS.get, input),
      getVersion: (input) =>
        request("artifacts.getVersion", "canReadTasks", ARTIFACTS_RPC_METHODS.getVersion, input),
      listVersions: (input) =>
        request(
          "artifacts.listVersions",
          "canReadTasks",
          ARTIFACTS_RPC_METHODS.listVersions,
          input,
        ),
      restoreVersion: (input) =>
        request(
          "artifacts.restoreVersion",
          "canMutateTasks",
          ARTIFACTS_RPC_METHODS.restoreVersion,
          input,
        ),
      updateState: (input) =>
        request(
          "artifacts.updateState",
          "canMutateTasks",
          ARTIFACTS_RPC_METHODS.updateState,
          input,
        ),
      setArchived: (input) =>
        request(
          "artifacts.setArchived",
          "canMutateTasks",
          ARTIFACTS_RPC_METHODS.setArchived,
          input,
        ),
      thumbnail: (input) =>
        request("artifacts.thumbnail", "canReadTasks", ARTIFACTS_RPC_METHODS.thumbnail, input),
      asset: (input) =>
        request("artifacts.asset", "canReadTasks", ARTIFACTS_RPC_METHODS.asset, input),
      subscribe: subscribeArtifacts,
    },
    bots: {
      extract: (input) =>
        request("bots.extract", "canMutateAgents", BOTS_RPC_METHODS.extract, input),
      list: (input) => request("bots.list", "canReadAgents", BOTS_RPC_METHODS.list, input),
      save: (input) => request("bots.save", "canMutateAgents", BOTS_RPC_METHODS.save, input),
      remove: (input) => request("bots.remove", "canMutateAgents", BOTS_RPC_METHODS.remove, input),
      setArchived: (input) =>
        request("bots.setArchived", "canMutateAgents", BOTS_RPC_METHODS.setArchived, input),
      memory: (input) => request("bots.memory", "canReadAgents", BOTS_RPC_METHODS.memory, input),
      remember: (input) =>
        request("bots.remember", "canMutateAgents", BOTS_RPC_METHODS.remember, input),
      forget: (input) => request("bots.forget", "canMutateAgents", BOTS_RPC_METHODS.forget, input),
      proposals: (input) =>
        request("bots.proposals", "canReadAgents", BOTS_RPC_METHODS.proposals, input),
      acceptProposal: (input) =>
        request("bots.acceptProposal", "canMutateAgents", BOTS_RPC_METHODS.acceptProposal, input),
      rejectProposal: (input) =>
        request("bots.rejectProposal", "canMutateAgents", BOTS_RPC_METHODS.rejectProposal, input),
      assign: (input) => request("bots.assign", "canMutateAgents", BOTS_RPC_METHODS.assign, input),
      mention: (input) =>
        request("bots.mention", "canMutateAgents", BOTS_RPC_METHODS.mention, input),
      groups: (input) => request("bots.groups", "canReadAgents", BOTS_RPC_METHODS.groups, input),
      openGroup: (input) =>
        request("bots.openGroup", "canMutateAgents", BOTS_RPC_METHODS.openGroup, input),
      saveGroup: (input) =>
        request("bots.saveGroup", "canMutateAgents", BOTS_RPC_METHODS.saveGroup, input),
      removeGroup: (input) =>
        request("bots.removeGroup", "canMutateAgents", BOTS_RPC_METHODS.removeGroup, input),
      sendMessage: (input) =>
        request("bots.sendMessage", "canMutateAgents", BOTS_RPC_METHODS.sendMessage, input),
      coordinate: (input) =>
        request("bots.coordinate", "canMutateAgents", BOTS_RPC_METHODS.coordinate, input),
      introduce: (input) =>
        request("bots.introduce", "canMutateAgents", BOTS_RPC_METHODS.introduce, input),
      groupFeed: (input) =>
        request("bots.groupFeed", "canReadAgents", BOTS_RPC_METHODS.groupFeed, input),
      archivedMemory: (input) =>
        request("bots.archivedMemory", "canReadAgents", BOTS_RPC_METHODS.archivedMemory, input),
      restoreMemory: (input) =>
        request("bots.restoreMemory", "canMutateAgents", BOTS_RPC_METHODS.restoreMemory, input),
      setMemoryInclusion: (input) =>
        request(
          "bots.setMemoryInclusion",
          "canMutateAgents",
          BOTS_RPC_METHODS.setMemoryInclusion,
          input,
        ),
    },
    tasks: {
      create: (input) => request("tasks.create", "canMutateTasks", TASKS_RPC_METHODS.create, input),
      search: (input) => request("tasks.search", "canReadTasks", TASKS_RPC_METHODS.search, input),
      page: (input) => request("tasks.page", "canReadTasks", TASKS_RPC_METHODS.page, input),
      statusCounts: (input) =>
        request("tasks.statusCounts", "canReadTasks", TASKS_RPC_METHODS.statusCounts, input),
      items: (input) => request("tasks.items", "canReadTasks", TASKS_RPC_METHODS.items, input),
      runCounts: (input) =>
        request("tasks.runCounts", "canReadTasks", TASKS_RPC_METHODS.runCounts, input),
      threadRunCounts: (input) =>
        request("tasks.threadRunCounts", "canReadTasks", TASKS_RPC_METHODS.threadRunCounts, input),
      markThreadsSeen: (input) =>
        request("tasks.markThreadsSeen", "canReadTasks", TASKS_RPC_METHODS.markThreadsSeen, input),
      threadTasks: (input) =>
        request("tasks.threadTasks", "canReadTasks", TASKS_RPC_METHODS.threadTasks, input),
      subscribe,
      get: (input) => request("tasks.get", "canReadTasks", TASKS_RPC_METHODS.get, input),
      update: (input) => request("tasks.update", "canMutateTasks", TASKS_RPC_METHODS.update, input),
      reorder: (input) =>
        request("tasks.reorder", "canMutateTasks", TASKS_RPC_METHODS.reorder, input),
      reorderMany: (input) =>
        request("tasks.reorderMany", "canMutateTasks", TASKS_RPC_METHODS.reorderMany, input),
      delete: (input) => request("tasks.delete", "canMutateTasks", TASKS_RPC_METHODS.delete, input),
      addTag: (input) => request("tasks.addTag", "canMutateTasks", TASKS_RPC_METHODS.addTag, input),
      removeTag: (input) =>
        request("tasks.removeTag", "canMutateTasks", TASKS_RPC_METHODS.removeTag, input),
      appendEvent: (input) =>
        request("tasks.appendEvent", "canMutateTasks", TASKS_RPC_METHODS.appendEvent, input),
      events: (input) => request("tasks.events", "canReadTasks", TASKS_RPC_METHODS.events, input),
      archive: (input) =>
        request("tasks.archive", "canMutateTasks", TASKS_RPC_METHODS.archive, input),
      unarchive: (input) =>
        request("tasks.unarchive", "canMutateTasks", TASKS_RPC_METHODS.unarchive, input),
      getPromptSettings: (input) =>
        request(
          "tasks.getPromptSettings",
          "canReadTasks",
          TASKS_RPC_METHODS.getPromptSettings,
          input,
        ),
      updatePromptSettings: (input) =>
        request(
          "tasks.updatePromptSettings",
          "canMutateTasks",
          TASKS_RPC_METHODS.updatePromptSettings,
          input,
        ),
      scheduleRange: (input) =>
        request("tasks.scheduleRange", "canReadTasks", TASKS_RPC_METHODS.scheduleRange, input),
      scheduleForTask: (input) =>
        request("tasks.scheduleForTask", "canReadTasks", TASKS_RPC_METHODS.scheduleForTask, input),
      scheduleProgress: (input) =>
        request(
          "tasks.scheduleProgress",
          "canReadTasks",
          TASKS_RPC_METHODS.scheduleProgress,
          input,
        ),
      scheduleAdd: (input) =>
        request("tasks.scheduleAdd", "canMutateTasks", TASKS_RPC_METHODS.scheduleAdd, input),
      scheduleUpdate: (input) =>
        request("tasks.scheduleUpdate", "canMutateTasks", TASKS_RPC_METHODS.scheduleUpdate, input),
      scheduleMove: (input) =>
        request("tasks.scheduleMove", "canMutateTasks", TASKS_RPC_METHODS.scheduleMove, input),
      scheduleCopy: (input) =>
        request("tasks.scheduleCopy", "canMutateTasks", TASKS_RPC_METHODS.scheduleCopy, input),
      scheduleDelete: (input) =>
        request("tasks.scheduleDelete", "canMutateTasks", TASKS_RPC_METHODS.scheduleDelete, input),
      scheduleMoveOpen: (input) =>
        request(
          "tasks.scheduleMoveOpen",
          "canMutateTasks",
          TASKS_RPC_METHODS.scheduleMoveOpen,
          input,
        ),
      getScheduleSettings: (input) =>
        request(
          "tasks.getScheduleSettings",
          "canReadTasks",
          TASKS_RPC_METHODS.getScheduleSettings,
          input,
        ),
      updateScheduleSettings: (input) =>
        request(
          "tasks.updateScheduleSettings",
          "canMutateTasks",
          TASKS_RPC_METHODS.updateScheduleSettings,
          input,
        ),
      getListSettings: (input) =>
        request("tasks.getListSettings", "canReadTasks", TASKS_RPC_METHODS.getListSettings, input),
      updateListSettings: (input) =>
        request(
          "tasks.updateListSettings",
          "canMutateTasks",
          TASKS_RPC_METHODS.updateListSettings,
          input,
        ),
      getInstructionUpdates: (input) =>
        request(
          "tasks.getInstructionUpdates",
          "canReadTasks",
          TASKS_RPC_METHODS.getInstructionUpdates,
          input,
        ),
      updateInstructionUpdates: (input) =>
        request(
          "tasks.updateInstructionUpdates",
          "canMutateTasks",
          TASKS_RPC_METHODS.updateInstructionUpdates,
          input,
        ),
    },
    agents: {
      upsert: (input) =>
        request("agents.upsert", "canMutateAgents", TASK_AGENTS_RPC_METHODS.upsert, input),
      search: (input) =>
        request("agents.search", "canReadAgents", TASK_AGENTS_RPC_METHODS.search, input),
      delete: (input) =>
        request("agents.delete", "canMutateAgents", TASK_AGENTS_RPC_METHODS.delete, input),
      searchRuns: (input) =>
        request("agents.searchRuns", "canReadAgents", TASK_AGENTS_RPC_METHODS.searchRuns, input),
      stopRun: (input) =>
        request("agents.stopRun", "canMutateTasks", TASK_AGENTS_RPC_METHODS.stopRun, input),
      messageRun: (input) =>
        request("agents.messageRun", "canMutateTasks", TASK_AGENTS_RPC_METHODS.messageRun, input),
    },
    automations: {
      upsert: (input) =>
        request(
          "automations.upsert",
          "canMutateAutomations",
          TASK_AUTOMATIONS_RPC_METHODS.upsert,
          input,
        ),
      search: (input) =>
        request(
          "automations.search",
          "canReadAutomations",
          TASK_AUTOMATIONS_RPC_METHODS.search,
          input,
        ),
      setStatus: (input) =>
        request(
          "automations.setStatus",
          "canMutateAutomations",
          TASK_AUTOMATIONS_RPC_METHODS.setStatus,
          input,
        ),
      delete: (input) =>
        request(
          "automations.delete",
          "canMutateAutomations",
          TASK_AUTOMATIONS_RPC_METHODS.delete,
          input,
        ),
      searchRuns: (input) =>
        request(
          "automations.searchRuns",
          "canReadAutomations",
          TASK_AUTOMATIONS_RPC_METHODS.searchRuns,
          input,
        ),
      reorder: (input) =>
        request(
          "automations.reorder",
          "canMutateAutomations",
          TASK_AUTOMATIONS_RPC_METHODS.reorder,
          input,
        ),
    },
  };
}
