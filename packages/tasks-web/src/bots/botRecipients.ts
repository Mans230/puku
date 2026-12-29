import type { EnvironmentId } from "@t3tools/contracts";
import { BOTS_RPC_METHODS } from "@t3tools/tasks-contracts/v1";
import { addressableBots } from "@t3tools/tasks-client/bots/bots";
import { sameComposerRecipientName } from "@t3tools/tasks-client/composerRecipients";
import { placeholderBotName } from "@t3tools/tasks-client/bots/botForm";
import { msg } from "gt-react";
import { BotIcon, UsersIcon } from "lucide-react";
import { newMessageId } from "../../../../apps/web/src/lib/utils.ts";
import {
  readExperimentalFeatureRpcPermission,
  subscribeExperimentalFeatureRpcPermission,
} from "../../../../apps/web/src/extensionApi.ts";
import type {
  ExperimentalWebChatWelcome,
  ExperimentalWebComposerRecipient,
  ExperimentalWebComposerRecipientContext,
  ExperimentalWebThreadAccessoryProps,
} from "../../../../apps/web/src/product/WebFeature.ts";
import {
  readTasksWebAccess,
  readTasksWebClient,
  subscribeTasksWebAccess,
} from "../environmentApi.ts";
import { readShownBots, subscribeBots } from "./botData.tsx";
import { groupLists } from "./groupData.ts";

export { addressableBots };

/**
 * Follows the environment's bot list and mention permission while a composer is open, so `@`
 * offers the bots with the sidebar closed or showing other computers, and reacts when session
 * scopes settle. The list is the one the Bots section shares.
 */
export function subscribeBotRecipients(environmentId: EnvironmentId, onChange: () => void) {
  let stopBots: (() => void) | undefined;
  const sync = (notify: boolean) => {
    const canRead = readTasksWebAccess(environmentId).canReadAgents;
    if (canRead && stopBots === undefined) {
      const stopDirectory = subscribeBots(environmentId, onChange);
      const stopGroups = groupLists.subscribe(environmentId, onChange);
      stopBots = () => {
        stopDirectory();
        stopGroups();
      };
    }
    if (!canRead && stopBots !== undefined) {
      stopBots();
      stopBots = undefined;
    }
    if (notify) onChange();
  };
  const stopAccess = subscribeTasksWebAccess(() => sync(true));
  const stopPermission = subscribeExperimentalFeatureRpcPermission(
    environmentId,
    BOTS_RPC_METHODS.mention,
    onChange,
  );
  sync(false);
  return () => {
    stopAccess();
    stopPermission();
    stopBots?.();
  };
}

/**
 * Reads the shared bot list, so typing `@` needs no request. The message
 * goes to the bot's chat, queued behind a busy turn, and the server posts the bot's reply back
 * in the chat it was sent from.
 */
export function botComposerRecipients({
  environmentId,
  threadId,
}: ExperimentalWebComposerRecipientContext): ReadonlyArray<ExperimentalWebComposerRecipient> {
  if (!readTasksWebAccess(environmentId).canReadAgents || threadId?.startsWith("bot-member:"))
    return [];
  if (threadId?.startsWith("bot-group:")) {
    // Keep multi-address drafts and attachments together in the group. Never
    // offer a private message as a fallback while the group directory loads.
    const group = groupLists.read(environmentId).groups?.find((item) => item.threadId === threadId);
    if (!group) return [];
    const members = addressableBots(readShownBots(environmentId) ?? [], threadId).filter(
      (bot) =>
        bot.agent.enabled &&
        bot.projectId === group.projectId &&
        group.memberIds.includes(bot.agent.id),
    );
    return [
      {
        inline: true,
        id: "everyone",
        name: "everyone",
        description: msg("Ask the whole group"),
        icon: UsersIcon,
      },
      ...members.map((bot) => {
        // Keep ordinary group messages readable on both devices. A duplicate,
        // a reserved name or a name matching a different id needs the exact id.
        const { id, name } = bot.agent;
        const ambiguous =
          sameComposerRecipientName(name, "everyone") ||
          members.some(
            ({ agent }) =>
              agent.id !== id && (sameComposerRecipientName(agent.name, name) || agent.id === name),
          );
        return {
          inline: true as const,
          id: ambiguous ? id : name,
          name,
          description: msg("Ask this bot here"),
          icon: BotIcon,
          chatThreadId: bot.threadId,
        };
      }),
    ];
  }
  if (!readExperimentalFeatureRpcPermission(environmentId, BOTS_RPC_METHODS.mention)) return [];
  return addressableBots(readShownBots(environmentId) ?? [], threadId).map((bot) => ({
    id: bot.agent.id,
    name: bot.agent.name,
    description: msg("Ask this bot here"),
    icon: BotIcon,
    chatThreadId: bot.threadId,
    send: (text) =>
      readTasksWebClient(environmentId).bots.mention({
        agentId: bot.agent.id,
        threadId: threadId ?? bot.threadId,
        messageId: newMessageId(),
        text,
      }),
    open: ({ navigate }) =>
      void navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId, threadId: bot.threadId },
      }),
  }));
}

/** The welcome of a bot's own chat; null for any other chat. */
export function botChatWelcome({
  environmentId,
  threadId,
}: ExperimentalWebThreadAccessoryProps): ExperimentalWebChatWelcome | null {
  if (!readTasksWebAccess(environmentId).canReadAgents) return null;
  const bot = readShownBots(environmentId)?.find((entry) => entry.threadId === threadId);
  if (bot === undefined) return null;
  const { id, name, config } = bot.agent;
  return {
    name: name === placeholderBotName(config.instructions) ? null : name,
    introduce: (requestId, language) =>
      readTasksWebClient(environmentId).bots.introduce({ agentId: id, requestId, language }),
    starters: bot.intro?.starters ?? [],
  };
}
