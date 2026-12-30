import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts";
import {
  SHARED_MEMORY_RPC_METHODS as M,
  SHARED_MEMORY_RPC_NAMESPACE,
  SharedMemoryRpcGroup,
} from "@t3tools/tasks-contracts/v1";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import {
  defineNamespacedRpcContribution,
  forkParked,
  registerTurnContextResolver,
  ThreadManagementService,
} from "../../../../apps/server/src/extensionApi.ts";
import { SharedMemoryExtractor } from "./SharedMemoryExtractor.ts";
import { SharedMemoryService } from "./SharedMemoryService.ts";

export const SharedMemoryContextLive = Layer.effectDiscard(
  Effect.gen(function* () {
    const sharedMemory = yield* SharedMemoryService;
    const extractor = yield* SharedMemoryExtractor;
    yield* registerTurnContextResolver(sharedMemory.turnContext, undefined, "shared-memory");
    yield* forkParked(extractor.run((yield* ThreadManagementService).streamDomainEvents));
  }),
);

export const SHARED_MEMORY_RPC_CONTRIBUTION = defineNamespacedRpcContribution({
  id: "shared-memory-rpc-v1",
  ownerId: "upcomputer.tasks",
  version: 1,
  namespace: SHARED_MEMORY_RPC_NAMESPACE,
  group: SharedMemoryRpcGroup,
  requiredScopes: {
    [M.status]: AuthOrchestrationReadScope,
    [M.updateSettings]: AuthOrchestrationOperateScope,
    [M.list]: AuthOrchestrationReadScope,
    [M.history]: AuthOrchestrationReadScope,
    [M.save]: AuthOrchestrationOperateScope,
    [M.setLocked]: AuthOrchestrationOperateScope,
    [M.forget]: AuthOrchestrationOperateScope,
    [M.extractNow]: AuthOrchestrationOperateScope,
    [M.subscribe]: AuthOrchestrationReadScope,
  },
  handlers: () =>
    SharedMemoryRpcGroup.toLayer(
      SharedMemoryRpcGroup.of({
        [M.status]: () => Effect.flatMap(SharedMemoryService, (service) => service.status),
        [M.updateSettings]: (input) =>
          Effect.flatMap(SharedMemoryService, (service) => service.updateSettings(input)),
        [M.list]: (input) => Effect.flatMap(SharedMemoryService, (service) => service.list(input)),
        [M.history]: (input) =>
          Effect.flatMap(SharedMemoryService, (service) => service.history(input)),
        [M.save]: (input) =>
          Effect.flatMap(SharedMemoryService, (service) =>
            service.save(input, { owner: "user" }).pipe(Effect.map((result) => result.item)),
          ),
        [M.setLocked]: (input) =>
          Effect.flatMap(SharedMemoryService, (service) => service.setLocked(input)),
        [M.forget]: (input) =>
          Effect.flatMap(SharedMemoryService, (service) => service.forget(input)),
        [M.extractNow]: (input) =>
          Effect.flatMap(SharedMemoryExtractor, (extractor) => extractor.extractNow(input)),
        [M.subscribe]: () =>
          Stream.unwrap(Effect.map(SharedMemoryService, (service) => service.changes)),
      }),
    ),
});
