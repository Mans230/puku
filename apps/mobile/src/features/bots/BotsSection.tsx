import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type ScopedProjectRef,
} from "@t3tools/contracts";
import type { Bot } from "@t3tools/tasks-contracts/v1";
import { useGT, useMessages } from "gt-react-native";
import { useMemo } from "react";
import { Pressable, useWindowDimensions, View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import { Menu } from "../../components/ui/Menu";
import { useControlTheme } from "../../components/ui/useControlTheme";
import { cn } from "../../lib/cn";
import { useEnvironmentsWithScope } from "../../state/session";
import { environmentThreadShells } from "../../state/threads";
import { useWorkspaceEnvironments } from "../../state/workspace";
import { SidebarGroupHeader } from "../home/sidebar/SidebarGroupHeader";
import { toggleSidebarGroup, useSidebarGroupsOpen } from "../home/sidebar/sidebarGroupsOpen";
import { ThreadSwipeable } from "../home/thread-swipe-actions";
import { useSelectedRowColor, useSidebarSurface } from "../home/sidebar/sidebarSurface";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { useSelectWorkspaceTab } from "../layout/workspace/useSelectWorkspaceTab";
import { ThreadRunCountNumbers, useThreadRunCounts } from "../tasks/ThreadRunCounts";
import { BotCharacter } from "./character/BotCharacter";
import { useBotArchive } from "./useBotArchive";
import { botLists } from "./botsData";
import { BOT_CHARACTER_STATES, BOT_STATUS_DETAILS, BOT_STATUS_TONES } from "./botPresentation";
import { botRowStatusAtom, newBotEnvironmentId, type BotSection } from "./botState";

/**
 * The Bots header and load state. Chats renders each bot in the virtualized list
 * immediately after this header, using the same snapshot.
 */
export function BotsSection(props: {
  readonly sections: ReadonlyArray<BotSection>;
  readonly shownCount: number;
  readonly projectRefs: ReadonlyArray<ScopedProjectRef> | null;
  readonly query: string;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const open = useSidebarGroupsOpen().bots;
  const { sections, shownCount } = props;
  const environments = useWorkspaceEnvironments();
  const writable = useEnvironmentsWithScope(environments, AuthOrchestrationOperateScope);
  const createOn = newBotEnvironmentId(sections, environments, writable);
  const label = (environmentId: EnvironmentId) =>
    environments.find((environment) => environment.environmentId === environmentId)
      ?.environmentLabel ?? null;
  const loading = shownCount === 0 && sections.some((section) => section.state === "loading");
  const failed = sections.filter((section) => section.state === "failed");
  const searching = props.query.trim() !== "";
  if (sections.length === 0 || (searching && shownCount === 0)) return null;

  return (
    <View>
      <SidebarGroupHeader
        title={gt({ context: "list section with the computer's bots" })`Bots`}
        open={open}
        onToggle={() => toggleSidebarGroup("bots")}
        {...(createOn !== null && {
          action: {
            icon: "plus" as const,
            label: gt`New bot`,
            track: "bots.create",
            onPress: () => navigation.navigate("BotSettings", { environmentId: String(createOn) }),
          },
        })}
      />
      {open ? (
        <>
          {loading ? (
            <View className="flex-row items-center gap-2 px-5 py-2">
              <AppActivityIndicator size="small" colorClassName="accent-icon-muted" />
              <Text className="text-sm text-foreground-muted">{gt`Loading bots…`}</Text>
            </View>
          ) : null}
          {!loading && shownCount === 0 && failed.length === 0 ? (
            <Text className="px-5 py-2 text-sm text-foreground-muted">
              {props.projectRefs ? gt`No bots in this project` : gt`No bots yet`}
            </Text>
          ) : null}
          {failed.map((section) => (
            <Pressable
              key={section.environmentId}
              accessibilityRole="button"
              accessibilityHint={gt`Loads the bots again`}
              onPress={() => botLists.refreshEnvironment(section.environmentId)}
              className="gap-0.5 px-5 py-2 active:opacity-60"
            >
              <Text className="text-sm text-foreground">
                {gt`Bots didn't load on ${{ computer: label(section.environmentId) ?? gt`this computer` }}`}
              </Text>
              <Text className="text-xs text-foreground-muted">{gt`Tap to try again.`}</Text>
            </Pressable>
          ))}
        </>
      ) : null}
    </View>
  );
}

export function BotRow(props: {
  readonly canArchive: boolean;
  readonly environmentId: EnvironmentId;
  readonly bot: Bot;
  /** Read out to screen readers only: the row itself shows no computer name. */
  readonly computer: string | null;
  readonly selected: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const navigation = useNavigation();
  const selectDetail = useSelectWorkspaceDetail();
  const selectTab = useSelectWorkspaceTab();
  const { width } = useWindowDimensions();
  const { colors } = useControlTheme();
  const sidebar = useSidebarSurface();
  const selectedColor = useSelectedRowColor();
  const { bot, environmentId } = props;
  const archive = useBotArchive(props.environmentId, bot);
  const status = useAtomValue(
    useMemo(
      () => botRowStatusAtom(environmentId, bot, environmentThreadShells.threadShellAtom),
      [environmentId, bot],
    ),
  );
  const runCounts = useThreadRunCounts(props.environmentId, bot.threadId);
  const tone = status === null ? null : BOT_STATUS_TONES[status.kind];
  const statusText =
    tone === null
      ? gt({ context: "bot status, nothing running" })`Idle`
      : status?.detail
        ? messages(BOT_STATUS_DETAILS[status.detail])
        : messages(tone.label);
  const openChat = () =>
    selectDetail({
      name: "Thread",
      params: { environmentId: String(props.environmentId), threadId: String(bot.threadId) },
    });
  const openTasks = () => selectTab("tasks");
  const openSettings = () =>
    navigation.navigate("BotSettings", {
      environmentId: String(props.environmentId),
      agentId: String(bot.agent.id),
    });

  return (
    <ThreadSwipeable
      dormant={false}
      threadKey={`bot:${props.environmentId}:${bot.agent.id}`}
      backgroundColor={colors[sidebar ? "--color-drawer" : "--color-screen"]}
      compactActions
      fullSwipeAction="primary"
      fullSwipeWidth={width - 32}
      onDelete={() => undefined}
      primaryAction={{
        accessibilityLabel: gt`Tasks for ${{ name: bot.agent.name }}`,
        icon: "up.circle-check",
        label: gt`Tasks`,
        onPress: openTasks,
      }}
      secondaryAction={{
        accessibilityLabel: gt`Settings for ${{ name: bot.agent.name }}`,
        icon: "up.settings",
        label: gt`Settings`,
        onPress: openSettings,
      }}
      threadTitle={bot.agent.name}
    >
      {(close) => (
        <Menu
          shouldOpenOnLongPress
          title={bot.agent.name}
          actions={[
            { id: "tasks", title: gt`Tasks`, image: "checkmark.circle" },
            { id: "settings", title: gt`Settings`, image: "gearshape" },
            {
              id: "archive",
              title: archive.label,
              image: "archivebox",
              attributes: { disabled: !props.canArchive || archive.busy },
            },
          ]}
          onPressAction={({ nativeEvent }) => {
            if (nativeEvent.event === "tasks") openTasks();
            if (nativeEvent.event === "settings") openSettings();
            if (nativeEvent.event === "archive" && props.canArchive) archive.archive();
          }}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ selected: props.selected }}
            accessibilityLabel={[
              bot.agent.name,
              statusText,
              props.computer,
              runCounts.length > 0
                ? gt`Runs: ${{ counts: runCounts.map((count) => `${count.label} ${count.count}`).join(", ") }}`
                : null,
            ]
              .filter(Boolean)
              .join(", ")}
            accessibilityHint={gt`Opens the bot's chat`}
            accessibilityActions={
              props.canArchive && !archive.busy ? [{ name: "archive", label: archive.label }] : []
            }
            onAccessibilityAction={({ nativeEvent }) => {
              if (nativeEvent.actionName === "archive" && props.canArchive) archive.archive();
            }}
            onPress={() => {
              close();
              openChat();
            }}
            className={cn(
              "min-h-[48px] flex-row items-center gap-3 py-2",
              sidebar
                ? cn("mx-2 rounded-xl px-3", !props.selected && "bg-drawer active:bg-thread-hover")
                : cn(
                    "px-5",
                    props.selected
                      ? !selectedColor && "bg-thread-selected"
                      : "bg-screen active:bg-row-hover",
                  ),
            )}
            style={props.selected && selectedColor ? { backgroundColor: selectedColor } : undefined}
          >
            <View className="w-[22px] items-center justify-center">
              <BotCharacter
                id={bot.agent.id}
                appearance={bot.appearance}
                size={24}
                state={status === null ? "idle" : BOT_CHARACTER_STATES[status.kind]}
              />
            </View>
            <Text className="min-w-0 flex-1 text-base text-foreground" numberOfLines={1}>
              {bot.agent.name}
            </Text>
            {runCounts.length > 0 ? <ThreadRunCountNumbers counts={runCounts} /> : null}
          </Pressable>
        </Menu>
      )}
    </ThreadSwipeable>
  );
}
