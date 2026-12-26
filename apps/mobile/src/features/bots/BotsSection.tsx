import { useNavigation } from "@react-navigation/native";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { EnvironmentId, ScopedProjectRef, ThreadId } from "@t3tools/contracts";
import type { Bot } from "@t3tools/tasks-contracts/v1";
import { useGT, useMessages } from "gt-react-native";
import { use } from "react";
import { Pressable, useWindowDimensions, View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import { Menu } from "../../components/ui/Menu";
import { useControlTheme } from "../../components/ui/useControlTheme";
import { UpIcon } from "../../components/up-icons/UpIcon";
import { cn } from "../../lib/cn";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { NativePrimaryColumnContext } from "../../native/v5-workspace-context";
import { useThreadShells } from "../../state/entities";
import { useWorkspaceState } from "../../state/workspace";
import { SidebarGroupHeader } from "../home/sidebar/SidebarGroupHeader";
import { toggleSidebarGroup, useSidebarGroupsOpen } from "../home/sidebar/sidebarGroupsOpen";
import { ThreadSwipeable } from "../home/thread-swipe-actions";
import { useSelectedRowColor, useSidebarSurface } from "../home/sidebar/sidebarSurface";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { useSelectWorkspaceTab } from "../layout/workspace/useSelectWorkspaceTab";
import { ThreadRunCountNumbers, useThreadRunCounts } from "../tasks/ThreadRunCounts";
import { BotCharacter } from "./character/BotCharacter";
import { useBotArchive } from "./useBotArchive";
import { readTasksAccess } from "../tasks/tasksRpc";
import { botLists, useBotSections } from "./botsData";
import { BOT_CHARACTER_STATES, BOT_STATUS_DETAILS, BOT_STATUS_TONES } from "./botPresentation";
import { botStatusOf, newBotEnvironmentId, shownBots } from "./botState";

/**
 * The desktop sidebar's Bots group in the Chats list: its header with New bot, and the bots of
 * the computers Chats shows, one line each (the character showing its state, the name, the run
 * counts), each opening its chat.
 */
export function BotsSection(props: {
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
  readonly projectRefs: ReadonlyArray<ScopedProjectRef> | null;
  readonly query: string;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const open = useSidebarGroupsOpen().bots;
  const sections = useBotSections(props.environmentIds);
  const bots = shownBots(sections, { projectRefs: props.projectRefs, query: props.query });
  const { environments } = useWorkspaceState();
  const label = (environmentId: EnvironmentId) =>
    environments.find((environment) => environment.environmentId === environmentId)
      ?.environmentLabel ?? null;
  const loading = bots.length === 0 && sections.some((section) => section.state === "loading");
  const failed = sections.filter((section) => section.state === "failed");
  const shells = useThreadShells();
  const shellByKey = new Map(
    shells.map((shell) => [scopedThreadKey(shell.environmentId, shell.id), shell]),
  );
  const selectedThreadKey = use(NativePrimaryColumnContext)?.selectedThreadKey ?? null;
  const searching = props.query.trim() !== "";
  if (sections.length === 0 || (searching && bots.length === 0)) return null;
  const several = sections.length > 1;

  return (
    <View>
      <SidebarGroupHeader
        title={gt({ context: "list section with the computer's bots" })`Bots`}
        open={open}
        onToggle={() => toggleSidebarGroup("bots")}
        action={{
          icon: "plus",
          label: gt`New bot`,
          track: "bots.create",
          // A new bot goes to the first connected computer shown, as the desktop's goes to its own.
          onPress: () =>
            navigation.navigate("BotSettings", {
              environmentId: String(newBotEnvironmentId(sections, environments)!),
            }),
        }}
      />
      {open ? (
        <>
          {!searching &&
            sections.map(({ environmentId }) => {
              const projectId = props.projectRefs?.find(
                (ref) => ref.environmentId === environmentId,
              )?.projectId;
              if (props.projectRefs && !projectId) return null;
              return (
                <Pressable
                  key={environmentId}
                  accessibilityRole="button"
                  onPress={() =>
                    navigation.navigate("BotGroups", {
                      environmentId,
                      ...(projectId ? { projectId } : {}),
                    })
                  }
                  className="min-h-12 flex-row items-center gap-3 px-5 py-2 active:bg-row-hover"
                >
                  <UpIcon name="users" size={22} tintColorClassName="accent-icon-muted" />
                  <View className="min-w-0 flex-1">
                    <Text className="text-base text-foreground">{gt`Bot groups & messages`}</Text>
                    {several ? (
                      <Text className="text-xs text-foreground-muted" numberOfLines={1}>
                        {label(environmentId)}
                      </Text>
                    ) : null}
                  </View>
                  <UpIcon name="chevron-right" size={16} tintColorClassName="accent-chevron" />
                </Pressable>
              );
            })}
          {bots.map(({ environmentId, bot }) => (
            <BotRow
              key={`${environmentId}:${bot.agent.id}`}
              environmentId={environmentId}
              bot={bot}
              canArchive={
                environments.some(
                  (entry) =>
                    entry.environmentId === environmentId && entry.connectionState === "connected",
                ) &&
                botLists.read(environmentId).loaded &&
                readTasksAccess(environmentId).canMutateAgents
              }
              computer={several ? label(environmentId) : null}
              shell={(threadId) => shellByKey.get(scopedThreadKey(environmentId, threadId)) ?? null}
              selected={selectedThreadKey === scopedThreadKey(environmentId, bot.threadId)}
            />
          ))}
          {loading ? (
            <View className="flex-row items-center gap-2 px-5 py-2">
              <AppActivityIndicator size="small" colorClassName="accent-icon-muted" />
              <Text className="text-sm text-foreground-muted">{gt`Loading bots…`}</Text>
            </View>
          ) : null}
          {!loading && bots.length === 0 && failed.length === 0 ? (
            <Text className="px-5 py-2 text-sm text-foreground-muted">
              {props.projectRefs ? gt`No bots in this project` : gt`No bots yet`}
            </Text>
          ) : null}
          {failed.map((section) => (
            <Pressable
              key={section.environmentId}
              accessibilityRole="button"
              accessibilityHint={gt`Loads the bots again`}
              onPress={botLists.refreshShown}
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

function BotRow(props: {
  readonly canArchive: boolean;
  readonly environmentId: EnvironmentId;
  readonly bot: Bot;
  /** Read out to screen readers only: the row itself shows no computer name. */
  readonly computer: string | null;
  readonly shell: (threadId: ThreadId) => EnvironmentThreadShell | null;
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
  const { bot } = props;
  const archive = useBotArchive(props.environmentId, bot);
  const status = botStatusOf(bot, props.shell);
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
            {
              id: "message",
              title: gt`Message another bot`,
              image: "bubble.left.and.bubble.right",
              attributes: { disabled: !bot.agent.enabled },
            },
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
            if (nativeEvent.event === "message")
              navigation.navigate("BotGroups", {
                environmentId: props.environmentId,
                messageFrom: { senderId: bot.agent.id, projectId: bot.projectId },
              });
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
