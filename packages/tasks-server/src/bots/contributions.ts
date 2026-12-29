import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts";
import {
  BOTS_RPC_METHODS as M,
  BOTS_RPC_NAMESPACE,
  BotsRpcGroup,
  TaskError,
} from "@t3tools/tasks-contracts/v1";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import {
  defineNamespacedRpcContribution,
  forkParked,
  registerThreadProjectMoveGate,
  registerTurnContextResolver,
} from "../../../../apps/server/src/extensionApi.ts";
import { retryOperational } from "../retryOperational.ts";
import { BotMentions, withMentionNote } from "./BotMentions.ts";
import { isMemberThread, isPeerRequest } from "./BotTurnOrigin.ts";
import { BotService } from "./BotService.ts";
import * as BotMemoryReview from "./BotMemoryReview.ts";

export const BotContextLive = Layer.effectDiscard(
  Effect.gen(function* () {
    const bots = yield* BotService;
    const mentions = yield* BotMentions;
    yield* registerTurnContextResolver(
      (input) =>
        input.threadId.startsWith("bot-group:")
          ? mentions.groupContext(input)
          : Effect.zipWith(
              isMemberThread(input.threadId) ? mentions.memberContext(input) : bots.context(input),
              mentions.note(input),
              withMentionNote,
            ),
      isPeerRequest,
      "bots",
    );
    yield* registerThreadProjectMoveGate(bots.projectMoveRefusal);
    yield* forkParked((yield* BotMemoryReview.BotMemoryReview).run);
    yield* forkParked(
      bots.recover.pipe(
        Effect.catch((cause) => Effect.logError("Bot chat recovery failed", { cause })),
        Effect.andThen(retryOperational(bots.followChatRenames, { operation: "bot-chat-renames" })),
      ),
    );
    // A reply's command id names the mention and run, so both posting one records it once.
    yield* forkParked(retryOperational(mentions.relay, { operation: "bot-mention-replies" }));
    yield* forkParked(
      mentions.recover.pipe(
        Effect.catch((cause) => Effect.logError("Bot mention recovery failed", { cause })),
      ),
    );
  }),
);

export const BOTS_RPC_CONTRIBUTION = defineNamespacedRpcContribution({
  id: "bots-rpc-v1",
  ownerId: "upcomputer.tasks",
  version: 1,
  namespace: BOTS_RPC_NAMESPACE,
  group: BotsRpcGroup,
  requiredScopes: {
    [M.list]: AuthOrchestrationReadScope,
    [M.memory]: AuthOrchestrationReadScope,
    [M.archivedMemory]: AuthOrchestrationReadScope,
    [M.restoreMemory]: AuthOrchestrationOperateScope,
    [M.setMemoryInclusion]: AuthOrchestrationOperateScope,
    [M.save]: AuthOrchestrationOperateScope,
    [M.remove]: AuthOrchestrationOperateScope,
    [M.setArchived]: AuthOrchestrationOperateScope,
    [M.remember]: AuthOrchestrationOperateScope,
    [M.forget]: AuthOrchestrationOperateScope,
    [M.proposals]: AuthOrchestrationReadScope,
    [M.acceptProposal]: AuthOrchestrationOperateScope,
    [M.rejectProposal]: AuthOrchestrationOperateScope,
    [M.assign]: AuthOrchestrationOperateScope,
    [M.extract]: AuthOrchestrationOperateScope,
    [M.mention]: AuthOrchestrationOperateScope,
    [M.groups]: AuthOrchestrationReadScope,
    [M.openGroup]: AuthOrchestrationOperateScope,
    [M.saveGroup]: AuthOrchestrationOperateScope,
    [M.removeGroup]: AuthOrchestrationOperateScope,
    [M.sendMessage]: AuthOrchestrationOperateScope,
    [M.coordinate]: AuthOrchestrationOperateScope,
    [M.introduce]: AuthOrchestrationOperateScope,
    [M.groupFeed]: AuthOrchestrationReadScope,
  },
  handlers: () =>
    BotsRpcGroup.toLayer(
      BotsRpcGroup.of({
        [M.list]: () => Effect.flatMap(BotService, (bots) => bots.list),
        [M.save]: (input) => Effect.flatMap(BotService, (bots) => bots.save(input)),
        [M.remove]: (input) => Effect.flatMap(BotService, (bots) => bots.remove(input.agentId)),
        [M.setArchived]: (input) =>
          Effect.flatMap(BotService, (bots) => bots.setArchived(input.agentId, input.archived)),
        [M.memory]: (input) => Effect.flatMap(BotService, (bots) => bots.memory(input.agentId)),
        [M.archivedMemory]: ({ agentId }) =>
          Effect.flatMap(BotService, (bots) => bots.archivedMemory(agentId)),
        [M.restoreMemory]: ({ agentId, id }) =>
          Effect.flatMap(BotService, (bots) => bots.restoreMemory(agentId, id)),
        [M.setMemoryInclusion]: ({ agentId, id, inclusion, expectedUpdatedAt }) =>
          Effect.flatMap(BotService, (bots) =>
            bots.setMemoryInclusion(agentId, id, inclusion, expectedUpdatedAt),
          ),
        [M.remember]: (input) =>
          Effect.flatMap(BotService, (bots) =>
            bots.remember(input, "user").pipe(
              Effect.filterOrFail(
                (entry) => entry !== null,
                () => new TaskError({ message: "This entry was deleted. Create a new memory." }),
              ),
            ),
          ),
        [M.forget]: (input) =>
          Effect.flatMap(BotService, (bots) =>
            bots.forget(input.agentId, input.id, "user", input.expectedUpdatedAt),
          ),
        [M.proposals]: (input) =>
          Effect.flatMap(BotService, (bots) => bots.proposals(input.agentId)),
        [M.acceptProposal]: (input) =>
          Effect.flatMap(BotService, (bots) => bots.acceptProposal(input.agentId, input.id)),
        [M.rejectProposal]: (input) =>
          Effect.flatMap(BotService, (bots) => bots.rejectProposal(input.agentId, input.id)),
        [M.assign]: (input) => Effect.flatMap(BotService, (bots) => bots.assign(input)),
        [M.extract]: (input) =>
          Effect.flatMap(BotService, (bots) => bots.extract(input.agentId, input.requestId)),
        [M.mention]: (input) => Effect.flatMap(BotMentions, (mentions) => mentions.mention(input)),
        [M.groups]: () => Effect.flatMap(BotMentions, (bots) => bots.groups),
        [M.openGroup]: ({ id, action }) =>
          Effect.flatMap(BotMentions, (bots) => bots.openGroup(id, action)),
        [M.saveGroup]: (input) => Effect.flatMap(BotMentions, (bots) => bots.saveGroup(input)),
        [M.removeGroup]: ({ id }) => Effect.flatMap(BotMentions, (bots) => bots.removeGroup(id)),
        [M.sendMessage]: (input) => Effect.flatMap(BotMentions, (bots) => bots.sendMessage(input)),
        [M.coordinate]: (input) => Effect.flatMap(BotMentions, (bots) => bots.coordinate(input)),
        [M.introduce]: (input) => Effect.flatMap(BotService, (bots) => bots.introduce(input)),
        [M.groupFeed]: ({ id, earlier }) =>
          Effect.flatMap(BotMentions, (bots) => bots.groupFeed(id, earlier)),
      }),
    ),
});
