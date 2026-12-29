import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts";
import {
  PLAN_ORCHESTRATOR_RPC_METHODS as M,
  PLAN_ORCHESTRATOR_RPC_NAMESPACE,
  PlanOrchestratorRpcGroup,
} from "@t3tools/tasks-contracts/v1";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import {
  defineNamespacedRpcContribution,
  forkParked,
  registerDispatchModelResolver,
  registerTurnContextResolver,
} from "../../../../apps/server/src/extensionApi.ts";
import { retryOperational } from "../retryOperational.ts";
import { isPlanOrchestratorMessage } from "./PlanOrchestratorPrompts.ts";
import { PlanOrchestratorService } from "./PlanOrchestratorService.ts";

export const PlanOrchestratorContextLive = Layer.effectDiscard(
  Effect.gen(function* () {
    const orchestrator = yield* PlanOrchestratorService;
    yield* registerTurnContextResolver(
      orchestrator.turnContext,
      isPlanOrchestratorMessage,
      "plan-orchestrator",
    );
    yield* registerDispatchModelResolver(
      orchestrator.resolveDispatchModel,
      orchestrator.mayJoinTurn,
    );
    yield* forkParked(
      retryOperational(orchestrator.run, { operation: "plan-orchestrator-events" }),
    );
  }),
);

export const PLAN_ORCHESTRATOR_RPC_CONTRIBUTION = defineNamespacedRpcContribution({
  id: "plan-orchestrator-rpc-v1",
  ownerId: "upcomputer.tasks",
  version: 1,
  namespace: PLAN_ORCHESTRATOR_RPC_NAMESPACE,
  group: PlanOrchestratorRpcGroup,
  requiredScopes: {
    [M.getDefaults]: AuthOrchestrationReadScope,
    [M.updateDefaults]: AuthOrchestrationOperateScope,
    [M.getThread]: AuthOrchestrationReadScope,
    [M.setThread]: AuthOrchestrationOperateScope,
    [M.approvePlan]: AuthOrchestrationOperateScope,
    [M.dismissPlan]: AuthOrchestrationOperateScope,
    [M.resetThread]: AuthOrchestrationOperateScope,
    [M.subscribe]: AuthOrchestrationReadScope,
  },
  handlers: () =>
    PlanOrchestratorRpcGroup.toLayer(
      PlanOrchestratorRpcGroup.of({
        [M.getDefaults]: () =>
          Effect.flatMap(PlanOrchestratorService, (service) => service.getDefaults),
        [M.updateDefaults]: (input) =>
          Effect.flatMap(PlanOrchestratorService, (service) => service.updateDefaults(input)),
        [M.getThread]: ({ threadId }) =>
          Effect.flatMap(PlanOrchestratorService, (service) => service.getThread(threadId)),
        [M.setThread]: (input) =>
          Effect.flatMap(PlanOrchestratorService, (service) => service.setThread(input)),
        [M.approvePlan]: (input) =>
          Effect.flatMap(PlanOrchestratorService, (service) => service.approvePlan(input)),
        [M.dismissPlan]: (input) =>
          Effect.flatMap(PlanOrchestratorService, (service) => service.dismissPlan(input)),
        [M.resetThread]: ({ threadId }) =>
          Effect.flatMap(PlanOrchestratorService, (service) => service.resetThread(threadId)),
        [M.subscribe]: () =>
          Stream.unwrap(Effect.map(PlanOrchestratorService, (service) => service.changes)),
      }),
    ),
});
