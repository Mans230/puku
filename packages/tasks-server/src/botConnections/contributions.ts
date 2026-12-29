import { AuthOrchestrationReadScope, AuthProvidersManageScope } from "@t3tools/contracts";
import {
  BOT_CONNECTIONS_RPC_METHODS as M,
  BOT_CONNECTIONS_RPC_NAMESPACE,
  BotConnectionsRpcGroup,
  type BotConnectionId,
} from "@t3tools/tasks-contracts/v1";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import {
  AgentToolPolicyRegistry,
  defineNamespacedRpcContribution,
  forkParked,
  ThreadManagementService,
} from "../../../../apps/server/src/extensionApi.ts";
import { BotService } from "../bots/BotService.ts";
import { BotConnectionBroker, makeBotConnectionBroker } from "./BotConnectionBroker.ts";
import { BotConnectionDelivery, makeBotConnectionDelivery } from "./BotConnectionDelivery.ts";
import * as Health from "./BotConnectionHealth.ts";
import { BotConnectionIngress, makeBotConnectionIngress } from "./BotConnectionIngress.ts";
import { BotConnectionToolBroker } from "./BotConnectionMcpTools.ts";
import { BotSafeHttpClient, BotSafeHttpClientLive } from "./BotConnectionNetwork.ts";
import { BotConnectionOAuthLive } from "./BotConnectionOAuth.ts";
import { BotConnectionOutbox, makeBotConnectionOutbox } from "./BotConnectionOutbox.ts";
import * as Owner from "./BotConnectionOwner.ts";
import { authorizeConnectionAccess } from "./BotConnectionPolicy.ts";
import { BotConnectionRecovery, makeBotConnectionRecovery } from "./BotConnectionRecovery.ts";
import { BotConnectionRepository, BotConnectionRepositoryLive } from "./BotConnectionRepository.ts";
import * as Secrets from "./BotConnectionSecrets.ts";
import * as Connections from "./BotConnectionService.ts";
import { customHttpDriver } from "./drivers/customHttp.ts";
import { makeCustomMcpDriver } from "./drivers/customMcp.ts";
import { discordDriver } from "./drivers/discord.ts";
import { githubDriver } from "./drivers/github.ts";
import { googleDriver } from "./drivers/google.ts";
import { jiraDriver } from "./drivers/jira.ts";
import { linearDriver } from "./drivers/linear.ts";
import { notionDriver } from "./drivers/notion.ts";
import { BotDriverRegistry, makeBotDriverRegistry } from "./drivers/registry.ts";
import { slackDriver } from "./drivers/slack.ts";
import { telegramDriver } from "./drivers/telegram.ts";
import { BotOAuthCallbackHttpHandler } from "./httpRoutes.ts";
import { BotMcpClientPool, BotMcpClientPoolLive } from "./mcp/BotMcpClientPool.ts";

export { BOT_CONNECTIONS_HTTP_ROUTES } from "./httpRoutes.ts";

const driversLive = Layer.effect(
  BotDriverRegistry,
  Effect.gen(function* () {
    const pool = yield* BotMcpClientPool;
    return makeBotDriverRegistry([
      slackDriver,
      discordDriver,
      telegramDriver,
      githubDriver,
      linearDriver,
      jiraDriver,
      notionDriver,
      googleDriver,
      customHttpDriver,
      makeCustomMcpDriver(pool),
    ]);
  }),
);

// Webhooks, recovery workers and MCP calls mutate activity outside the RPC service.
const repositoryLive = Layer.effect(
  BotConnectionRepository,
  Effect.gen(function* () {
    const repository = yield* BotConnectionRepository;
    const changes = yield* Connections.BotConnectionChanges;
    const notify = Effect.fn("BotConnectionChanges.activity")(
      function* (kind: "delivery" | "outbox", connectionId: BotConnectionId) {
        const row = yield* repository.getConnection(connectionId);
        if (row) yield* changes.publish(kind, row.agentId, connectionId);
      },
      Effect.catch(() => Effect.logWarning("Couldn't publish a bot activity change.")),
    );
    return BotConnectionRepository.of({
      ...repository,
      insertDeliveryIfNew: Effect.fnUntraced(function* (input) {
        const result = yield* repository.insertDeliveryIfNew(input);
        if (result.inserted) yield* notify("delivery", input.connectionId);
        return result;
      }),
      updateDeliveryState: Effect.fnUntraced(function* (id, patch) {
        const row = yield* repository.updateDeliveryState(id, patch);
        yield* notify("delivery", row.connectionId);
        return row;
      }),
      insertOutboxIfNew: Effect.fnUntraced(function* (input) {
        const result = yield* repository.insertOutboxIfNew(input);
        if (result.inserted) yield* notify("outbox", input.connectionId);
        return result;
      }),
      transitionOutbox: Effect.fnUntraced(function* (input) {
        const row = yield* repository.transitionOutbox(input);
        if (row) yield* notify("outbox", row.connectionId);
        return row;
      }),
      updateOutboxStatus: Effect.fnUntraced(function* (id, patch) {
        const row = yield* repository.updateOutboxStatus(id, patch);
        yield* notify("outbox", row.connectionId);
        return row;
      }),
    });
  }),
).pipe(Layer.provide(BotConnectionRepositoryLive));

const brokerLive = Layer.effect(
  BotConnectionBroker,
  Effect.gen(function* () {
    const owners = yield* Owner.BotConnectionOwnerResolver;
    return makeBotConnectionBroker({
      repository: yield* BotConnectionRepository,
      resolveOwner: owners.resolve,
      authorizeConnectionAccess,
      drivers: yield* BotDriverRegistry,
      secrets: yield* Secrets.BotConnectionSecrets,
      http: yield* BotSafeHttpClient,
    });
  }),
);

const deliveryLive = Layer.effect(
  BotConnectionDelivery,
  Effect.gen(function* () {
    return makeBotConnectionDelivery({
      repository: yield* BotConnectionRepository,
      getBot: (yield* BotService).get,
      threads: yield* ThreadManagementService,
    });
  }),
);

const ingressLive = Layer.effect(
  BotConnectionIngress,
  Effect.gen(function* () {
    return yield* makeBotConnectionIngress({
      repository: yield* BotConnectionRepository,
      drivers: yield* BotDriverRegistry,
      getBot: (yield* BotService).get,
      secrets: yield* Secrets.BotConnectionSecrets,
      dispatch: (yield* BotConnectionDelivery).drain,
    });
  }),
);

const outboxLive = Layer.effect(
  BotConnectionOutbox,
  Effect.gen(function* () {
    const broker = yield* BotConnectionBroker;
    return makeBotConnectionOutbox({
      repository: yield* BotConnectionRepository,
      // Claiming changes the database state to sending. Authorization needs the state we claimed from.
      prepare: (write) => broker.prepareOutbox({ ...write, status: write.claimedFrom }),
    });
  }),
);

const recoveryLive = Layer.effect(
  BotConnectionRecovery,
  Effect.gen(function* () {
    return yield* makeBotConnectionRecovery({
      repository: yield* BotConnectionRepository,
      secrets: yield* Secrets.BotConnectionSecrets,
      delivery: yield* BotConnectionDelivery,
      outbox: yield* BotConnectionOutbox,
    });
  }),
);

export const BotConnectionsCoreLive = Layer.mergeAll(
  Layer.effect(
    BotOAuthCallbackHttpHandler,
    Effect.map(Connections.BotConnectionService, ({ handleCallback }) => ({ handleCallback })),
  ),
  Layer.effect(BotConnectionToolBroker, BotConnectionBroker),
  ingressLive,
  recoveryLive,
).pipe(
  Layer.provideMerge(Layer.merge(Connections.layer, outboxLive)),
  Layer.provideMerge(Layer.mergeAll(brokerLive, deliveryLive, Health.layer)),
  Layer.provideMerge(Connections.BotConnectionDriverSecretsLive.pipe(Layer.provide(Secrets.layer))),
  Layer.provideMerge(Layer.mergeAll(driversLive, repositoryLive, BotConnectionOAuthLive)),
  Layer.provideMerge(Connections.BotConnectionChangesLive),
);

export const BotConnectionsServicesLive = BotConnectionsCoreLive.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      Owner.layer,
      Secrets.BotSecretBackendFromServerLive,
      BotSafeHttpClientLive,
      BotMcpClientPoolLive,
    ),
  ),
);

export const BotConnectionsActivationLive = Layer.effectDiscard(
  Effect.gen(function* () {
    const registry = yield* AgentToolPolicyRegistry;
    const service = yield* Connections.BotConnectionService;
    const recovery = yield* BotConnectionRecovery;
    yield* Effect.acquireRelease(
      registry.register(BOT_CONNECTIONS_RPC_NAMESPACE, service.resolveToolPolicy),
      () => registry.unregister(BOT_CONNECTIONS_RPC_NAMESPACE),
    );
    yield* recovery.startup;
    yield* forkParked(recovery.run);
  }),
);

export const BOT_CONNECTIONS_RPC_CONTRIBUTION = defineNamespacedRpcContribution({
  id: "bot-connections-rpc-v1",
  ownerId: "upcomputer.tasks",
  version: 1,
  namespace: BOT_CONNECTIONS_RPC_NAMESPACE,
  group: BotConnectionsRpcGroup,
  requiredScopes: {
    [M.availability]: AuthOrchestrationReadScope,
    [M.catalog]: AuthProvidersManageScope,
    [M.list]: AuthOrchestrationReadScope,
    [M.get]: AuthProvidersManageScope,
    [M.status]: AuthOrchestrationReadScope,
    [M.activity]: AuthOrchestrationReadScope,
    [M.listLinkableServers]: AuthProvidersManageScope,
    [M.setPolicy]: AuthProvidersManageScope,
    [M.save]: AuthProvidersManageScope,
    [M.remove]: AuthProvidersManageScope,
    [M.setEnabled]: AuthProvidersManageScope,
    [M.setCredentials]: AuthProvidersManageScope,
    [M.clearCredentials]: AuthProvidersManageScope,
    [M.test]: AuthProvidersManageScope,
    [M.discoverTools]: AuthProvidersManageScope,
    [M.startOAuth]: AuthProvidersManageScope,
    [M.oauthStatus]: AuthProvidersManageScope,
    [M.cancelOAuth]: AuthProvidersManageScope,
    [M.disconnectOAuth]: AuthProvidersManageScope,
    [M.linkServer]: AuthProvidersManageScope,
    [M.unlinkServer]: AuthProvidersManageScope,
    [M.saveBinding]: AuthProvidersManageScope,
    [M.removeBinding]: AuthProvidersManageScope,
    [M.retryDelivery]: AuthProvidersManageScope,
    [M.approveAction]: AuthProvidersManageScope,
    [M.rejectAction]: AuthProvidersManageScope,
    [M.subscribe]: AuthOrchestrationReadScope,
  },
  handlers: ({ currentSessionId }) =>
    BotConnectionsRpcGroup.toLayer(
      Effect.gen(function* () {
        const service = yield* Connections.BotConnectionService;
        return BotConnectionsRpcGroup.of({
          [M.availability]: () => service.availability(currentSessionId),
          [M.catalog]: () => service.catalog,
          [M.list]: service.list,
          [M.get]: service.get,
          [M.status]: service.status,
          [M.activity]: service.activity,
          [M.listLinkableServers]: service.listLinkableServers,
          [M.setPolicy]: service.setPolicy,
          [M.save]: service.save,
          [M.remove]: service.remove,
          [M.setEnabled]: service.setEnabled,
          [M.setCredentials]: service.setCredentials,
          [M.clearCredentials]: service.clearCredentials,
          [M.test]: service.test,
          [M.discoverTools]: service.discoverTools,
          [M.startOAuth]: (input) => service.startOAuth(input, currentSessionId),
          [M.oauthStatus]: service.oauthStatus,
          [M.cancelOAuth]: service.cancelOAuth,
          [M.disconnectOAuth]: service.disconnectOAuth,
          [M.linkServer]: service.linkServer,
          [M.unlinkServer]: service.unlinkServer,
          [M.saveBinding]: service.saveBinding,
          [M.removeBinding]: service.removeBinding,
          [M.retryDelivery]: service.retryDelivery,
          [M.approveAction]: service.approveAction,
          [M.rejectAction]: service.rejectAction,
          [M.subscribe]: service.subscribe,
        });
      }),
    ),
});
