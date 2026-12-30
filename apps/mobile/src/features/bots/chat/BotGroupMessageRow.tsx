import { useAtomValue } from "@effect/atom-react";
import type { ThreadFeedEntry } from "@t3tools/client-runtime/work-log/thread-feed";
import type {
  EnvironmentId,
  OrchestrationV2TurnItem,
  ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import { groupReplyState } from "@t3tools/tasks-client/bots/groupTurn";
import { botMentionTarget } from "@t3tools/tasks-client/bots/mentionTarget";
import { defaultBotAppearance, TaskAgentId } from "@t3tools/tasks-contracts/v1";
import { Atom } from "effect/reactivity";
import { useGT } from "gt-react-native";
import type { ReactNode } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../../components/ui/AppText";
import { environmentThreadDetails } from "../../../state/threads";
import { useQuietThreadStructure } from "../../../state/use-thread-detail";
import { startOpeningDetail } from "../../layout/workspace/useSelectWorkspaceDetail";
import { useAppearancePreferences } from "../../settings/appearance/AppearancePreferencesProvider";
import { TaskMarkdown } from "../../tasks/TaskMarkdown";
import { useOpenLinkedThread } from "../../threads/useOpenLinkedThread";
import { botColor, botNameColor } from "../botPresentation";
import { useBotSections } from "../botsData";
import { BotCharacter } from "../character/BotCharacter";
import { useBotGroups } from "../useBotGroups";

const NO_LIVE_TEXT_ATOM = Atom.make<string | null>(null);

type BotMentionItem = Extract<OrchestrationV2TurnItem, { type: "notification" }>;

/**
 * Renders a `bot_mention` notification on mobile:
 * - Inside a group chat (`bot-group:*`): centered `Assigned to [avatar] Name` dividers
 *   and per-bot colored reply bubbles matching each bot's avatar color.
 * - Outside a group chat: clean compact bot-to-bot DM / mention card.
 */
export function MobileBotMentionRow(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly item: BotMentionItem;
  readonly createdAt: string;
  readonly workspaceRoot: string | null;
  readonly formatTime: (iso: string) => string;
}) {
  const gt = useGT();
  const openLinkedThread = useOpenLinkedThread();
  const isGroupRoom = props.threadId.startsWith("bot-group:");
  const section = useBotSections([props.environmentId])[0];
  const bots = section?.state === "ready" ? section.bots : [];
  const { themeAppearance } = useAppearancePreferences();
  if (props.item.source.kind !== "bot_mention") return null;

  const { source } = props.item;
  const bot = bots.find((candidate) => candidate.agent.id === source.agentId);
  const appearance = bot?.appearance ?? defaultBotAppearance(TaskAgentId.make(source.agentId));
  const accent = bot ? botColor(bot) : "#8e8e93";
  const targetThreadId = botMentionTarget(source, props.item.outcome, bot?.threadId);
  const replied = source.step === "reply" && props.item.outcome === "completed";
  const time = props.formatTime(props.createdAt);

  const openBotChat = () => {
    const params = { environmentId: props.environmentId, threadId: targetThreadId };
    startOpeningDetail({ name: "Thread", params });
    openLinkedThread(params);
  };

  if (isGroupRoom) {
    if (source.step === "sent") {
      const detail = props.item.detail?.trim();
      return (
        <View className="my-2 items-center gap-1 px-2">
          <View className="flex-row items-center gap-1.5">
            <Text className="text-xs text-foreground-muted">{props.item.summary}</Text>
            <BotCharacter id={source.agentId} appearance={appearance} state="idle" size={18} />
            <Text className="text-xs tabular-nums text-foreground-muted">{time}</Text>
          </View>
          {detail ? (
            <View className="max-w-[90%] rounded-xl bg-grouped-card px-3 py-1.5">
              <Text className="text-xs text-foreground-muted">{detail}</Text>
            </View>
          ) : null}
        </View>
      );
    }

    if (replied) {
      return (
        <View className="my-1.5 flex-row items-start gap-2.5">
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Open ${{ name: source.name }}'s chat`}
            onPress={openBotChat}
            className="mt-5"
          >
            <BotCharacter id={source.agentId} appearance={appearance} state="idle" size={28} />
          </Pressable>
          <View className="min-w-0 max-w-[85%] flex-1 items-start gap-1">
            <View className="flex-row items-center gap-1.5 px-1">
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={gt`Open chat with ${{ name: source.name }}`}
                onPress={openBotChat}
              >
                <Text
                  className="text-xs font-semibold"
                  style={{ color: botNameColor(accent, themeAppearance) }}
                >
                  {source.name}
                </Text>
              </Pressable>
              <Text className="text-xs tabular-nums text-foreground-muted">{time}</Text>
            </View>
            <View
              className="min-w-0 rounded-[20px] rounded-tl-[6px] bg-grouped-card px-3.5 py-2.5"
              style={{ borderLeftColor: accent, borderLeftWidth: 2 }}
            >
              {props.item.detail ? (
                <TaskMarkdown
                  markdown={props.item.detail}
                  environmentId={props.environmentId}
                  cwd={props.workspaceRoot}
                />
              ) : null}
            </View>
          </View>
        </View>
      );
    }
  }

  return (
    <View className="my-1.5 gap-1.5 rounded-2xl bg-grouped-card px-3.5 py-2.5">
      <View className="flex-row items-center justify-between gap-2">
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Open chat with ${{ name: source.name }}`}
          onPress={openBotChat}
          className="min-w-0 flex-1 flex-row items-center gap-2"
        >
          <BotCharacter id={source.agentId} appearance={appearance} state="idle" size={20} />
          <Text numberOfLines={1} className="text-xs font-medium text-foreground">
            {replied ? source.name : props.item.summary}
          </Text>
        </Pressable>
        <Text className="text-xs tabular-nums text-foreground-muted">{time}</Text>
      </View>
      {props.item.detail ? (
        replied ? (
          <TaskMarkdown
            markdown={props.item.detail}
            environmentId={props.environmentId}
            cwd={props.workspaceRoot}
          />
        ) : (
          <Text className="text-xs text-foreground-muted">{props.item.detail}</Text>
        )
      ) : null}
    </View>
  );
}

/**
 * Wraps the chief bot's assistant replies in `bot-group:*` threads with the same
 * per-bot colored avatar, colored name, Chief label, and chat bubble as members. A silent
 * reply is left out.
 */
export function MobileBotGroupChiefBubble(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly detailRef: ScopedThreadRef | null;
  readonly message: Extract<ThreadFeedEntry, { type: "message" }>["message"];
  readonly hasAttachments: boolean;
  readonly timestamp: string;
  readonly children: (embedded: boolean) => ReactNode;
}) {
  const gt = useGT();
  const openLinkedThread = useOpenLinkedThread();
  const isGroupRoom = props.threadId.startsWith("bot-group:");
  const section = useBotSections([props.environmentId])[0];
  const bots = section?.state === "ready" ? section.bots : [];
  const { groups } = useBotGroups(props.environmentId, isGroupRoom);
  const { themeAppearance } = useAppearancePreferences();
  const structure = useQuietThreadStructure(isGroupRoom ? props.detailRef : null);
  const { detailRef, message } = props;
  const itemId = message.projectedItem?.item.id;
  // The feed holds a streaming message's row while only its text grows.
  const liveText = useAtomValue(
    isGroupRoom && message.streaming && detailRef !== null && itemId !== undefined
      ? environmentThreadDetails.assistantMessageTextAtom(detailRef, itemId)
      : NO_LIVE_TEXT_ATOM,
  );

  if (!isGroupRoom) return <>{props.children(false)}</>;

  const group = groups?.find((g) => g.threadId === props.threadId);
  const { chiefId, hidden } = groupReplyState(
    {
      runId: message.runId,
      text: liveText ?? message.text,
      streaming: message.streaming,
      hasAttachments: props.hasAttachments,
    },
    structure?.projection,
    group,
  );
  if (hidden) return null;
  const chief = bots.find((candidate) => candidate.agent.id === chiefId);
  if (!chief) return <>{props.children(false)}</>;

  const appearance = chief.appearance ?? defaultBotAppearance(chief.agent.id);
  const accent = botColor(chief);
  const openChiefChat = () => {
    const params = { environmentId: props.environmentId, threadId: chief.threadId };
    startOpeningDetail({ name: "Thread", params });
    openLinkedThread(params);
  };

  return (
    <View className="my-1.5 flex-row items-start gap-2.5">
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`Open ${{ name: chief.agent.name }}'s chat`}
        onPress={openChiefChat}
        className="mt-5"
      >
        <BotCharacter id={chief.agent.id} appearance={appearance} state="idle" size={28} />
      </Pressable>
      <View className="min-w-0 max-w-[85%] flex-1 items-start gap-1">
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Open chat with ${{ name: chief.agent.name }}`}
          onPress={openChiefChat}
          className="flex-row items-center gap-1.5 px-1"
        >
          <Text
            numberOfLines={1}
            className="shrink text-xs font-semibold"
            style={{ color: botNameColor(accent, themeAppearance) }}
          >
            {chief.agent.name}
          </Text>
          <Text className="text-2xs font-medium text-foreground-muted">{gt`Chief`}</Text>
          <Text className="text-2xs tabular-nums text-foreground-muted">{props.timestamp}</Text>
        </Pressable>
        <View
          className="min-w-0 rounded-[20px] rounded-tl-[6px] bg-grouped-card px-3.5 py-2"
          style={{ borderLeftColor: accent, borderLeftWidth: 2 }}
        >
          {props.children(true)}
        </View>
      </View>
    </View>
  );
}
