import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type ScopedProjectRef,
} from "@t3tools/contracts";
import { shownGroups } from "@t3tools/tasks-client/bots/groupList";
import { isUnknownMethodError } from "@t3tools/tasks-client/rpc";
import type { Bot, BotGroup } from "@t3tools/tasks-contracts/v1";
import { Atom } from "effect/reactivity";
import { useGT, useMessages } from "gt-react-native";
import { useMemo, useRef, useState } from "react";
import { Platform, Pressable, ScrollView, useWindowDimensions, View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { Menu } from "../../components/ui/Menu";
import { UpIcon } from "../../components/up-icons/UpIcon";
import { cn } from "../../lib/cn";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { useEnvironmentsWithScope } from "../../state/session";
import { environmentThreadShells } from "../../state/threads";
import { useWorkspaceEnvironments } from "../../state/workspace";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { useSelectWorkspaceTab } from "../layout/workspace/useSelectWorkspaceTab";
import { trackedPress } from "../observability/uiAnalytics";
import { useThreadRunCounts } from "../tasks/ThreadRunCounts";
import { readTasksAccess, readTasksClient, useTasksAccess } from "../tasks/tasksRpc";
import { BotCharacter } from "./character/BotCharacter";
import { botLists } from "./botsData";
import { BOT_CHARACTER_STATES, BOT_STATUS_DETAILS, BOT_STATUS_TONES } from "./botPresentation";
import { botRowStatusAtom, newBotEnvironmentId, shownBots, type BotSection } from "./botState";
import { GroupAvatar } from "./GroupAvatar";
import { useBotArchive } from "./useBotArchive";
import { rememberOpenedGroup, useGroupDirectory } from "./useBotGroups";

const STRIP_HORIZONTAL_PADDING = 12;
const MAX_STRIP_VIEWPORT_WIDTH = 460;

/** Width of one tile in the 4-across horizontal strip (1/4 of available screen width). */
export function botStripTileWidth(viewportWidth: number): number {
  const usable = Math.min(viewportWidth, MAX_STRIP_VIEWPORT_WIDTH) - STRIP_HORIZONTAL_PADDING * 2;
  return Math.max(76, Math.floor(usable / 4));
}

function statusDotClassName(kind: keyof typeof BOT_STATUS_TONES | null): string | null {
  switch (kind) {
    case "preparing":
    case "working":
      return "bg-sky-500";
    case "approval":
    case "limited":
      return "bg-amber-500";
    case "input":
    case "action":
    case "request":
      return "bg-indigo-400";
    case "failed":
      return "bg-red-500";
    case "done":
      return "bg-emerald-500";
    default:
      return null;
  }
}

/**
 * Unified horizontal strip for Groups/Channels and Bots at the top of Home.
 * Shows 4 tiles across (1/4 screen width each) with horizontal scrolling, badges,
 * and a header link to the dedicated Bots & Groups page.
 */
export function BotsStripSection(props: {
  readonly sections: ReadonlyArray<BotSection>;
  readonly projectRefs: ReadonlyArray<ScopedProjectRef> | null;
  readonly selectedThreadKey: string | null;
  readonly query: string;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const { width } = useWindowDimensions();
  const environments = useWorkspaceEnvironments();
  const writable = useEnvironmentsWithScope(environments, AuthOrchestrationOperateScope);
  const createOn = newBotEnvironmentId(props.sections, environments, writable);
  const matchingBots = shownBots(props.sections, {
    projectRefs: props.projectRefs,
    query: props.query,
  });
  const connected = new Set(
    environments
      .filter((entry) => entry.connectionState === "connected")
      .map((entry) => entry.environmentId),
  );
  const canChangeBots = new Set(
    props.sections.flatMap((section) =>
      section.state === "ready" &&
      !section.saved &&
      connected.has(section.environmentId) &&
      writable.has(section.environmentId) &&
      readTasksAccess(section.environmentId).canMutateAgents
        ? [section.environmentId]
        : [],
    ),
  );
  const primarySection = props.sections[0] ?? null;
  const primaryEnvironmentId = primarySection?.environmentId ?? null;
  const primaryConnected = primaryEnvironmentId !== null && connected.has(primaryEnvironmentId);
  const primaryAccess = useTasksAccess(primaryConnected ? primaryEnvironmentId : null);
  const primaryBots = primarySection?.state === "ready" ? primarySection.bots : [];
  const { groups: primaryGroups, unsupported: groupsUnsupported } = useGroupDirectory(
    primaryEnvironmentId,
    primaryConnected,
  );
  const memberName = (id: string) => primaryBots.find((bot) => bot.agent.id === id)?.agent.name;
  const visibleGroups =
    primaryEnvironmentId !== null && primaryAccess?.canReadAgents && !groupsUnsupported
      ? shownGroups(primaryGroups ?? [], memberName, props.query).filter(
          (group) =>
            !props.projectRefs ||
            props.projectRefs.some(
              (ref) =>
                ref.environmentId === primaryEnvironmentId && ref.projectId === group.projectId,
            ),
        )
      : [];
  const canWriteGroup =
    primaryEnvironmentId !== null && primaryAccess?.canMutateAgents === true && !groupsUnsupported;
  const projectId =
    primaryEnvironmentId !== null
      ? props.projectRefs?.find((ref) => ref.environmentId === primaryEnvironmentId)?.projectId
      : undefined;

  const loading =
    matchingBots.length === 0 &&
    visibleGroups.length === 0 &&
    props.sections.some((section) => section.state === "loading");
  const failed = props.sections.filter((section) => section.state === "failed");
  const searching = props.query.trim() !== "";
  const totalCount = visibleGroups.length + matchingBots.length;

  if (props.sections.length === 0 || (searching && totalCount === 0)) return null;

  const tileWidth = botStripTileWidth(width);
  const openHub = () =>
    navigation.navigate(
      "BotsHub",
      primaryEnvironmentId ? { environmentId: String(primaryEnvironmentId) } : undefined,
    );
  const createBot = () => {
    if (createOn !== null) {
      navigation.navigate("BotSettings", { environmentId: String(createOn) });
    }
  };
  const createGroup = () => {
    if (primaryEnvironmentId !== null) {
      navigation.navigate("BotGroups", {
        environmentId: String(primaryEnvironmentId),
        ...(projectId ? { projectId: String(projectId) } : {}),
      });
    }
  };
  const createMenuActions = [
    ...(createOn !== null ? [{ id: "bot", title: gt`New bot`, image: "plus.circle" }] : []),
    ...(canWriteGroup ? [{ id: "group", title: gt`New group`, image: "person.2" }] : []),
  ];
  const handleCreateAction = (event: string) => {
    if (event === "bot") createBot();
    if (event === "group") createGroup();
  };

  return (
    <View className="pb-2">
      <View className="min-h-[46px] flex-row items-center gap-2 pl-5 pr-3 pt-1">
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Bots`}
          accessibilityHint={gt`Opens all bots and groups`}
          onPress={trackedPress("button", "bots.hub.open", openHub)}
          hitSlop={8}
          className={cn(
            "min-w-0 flex-1 flex-row items-center gap-2 py-1.5",
            Platform.OS !== "android" && "active:opacity-60",
          )}
        >
          <Text
            className="shrink text-base font-t3-medium text-foreground-tertiary"
            numberOfLines={1}
          >
            {gt({ context: "list section with the computer's bots" })`Bots`}
          </Text>
          {totalCount > 0 ? (
            <View className="rounded-full bg-subtle px-2 py-0.5">
              <Text className="text-xs font-t3-medium tabular-nums text-foreground-muted">
                {totalCount}
              </Text>
            </View>
          ) : null}
          <View className="flex-row items-center gap-0.5">
            <Text className="text-xs font-t3-medium text-foreground-muted">
              {gt({ context: "opens the full Bots and Groups page" })`All`}
            </Text>
            <UpIcon name="chevron-right" size={14} tintColorClassName="accent-icon-muted" />
          </View>
        </Pressable>
        {createMenuActions.length > 1 ? (
          <Menu
            actions={createMenuActions}
            onPressAction={({ nativeEvent }) => handleCreateAction(nativeEvent.event)}
          >
            <View
              accessibilityRole="button"
              accessibilityLabel={gt`New bot or group`}
              className={cn(
                Platform.OS === "android" ? "size-11" : "size-10 active:opacity-60",
                "items-center justify-center",
              )}
            >
              <UpIcon name="plus" size={21} tintColorClassName="accent-icon" />
            </View>
          </Menu>
        ) : createOn !== null ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`New bot`}
            onPress={trackedPress("button", "bots.create", createBot)}
            hitSlop={6}
            android_ripple={{ borderless: true, radius: 22 }}
            className={cn(
              Platform.OS === "android" ? "size-11" : "size-10 active:opacity-60",
              "items-center justify-center",
            )}
          >
            <UpIcon name="plus" size={21} tintColorClassName="accent-icon" />
          </Pressable>
        ) : null}
      </View>

      {loading ? (
        <View className="flex-row items-center gap-2 px-5 py-3">
          <AppActivityIndicator size="small" colorClassName="accent-icon-muted" />
          <Text className="text-sm text-foreground-muted">{gt`Loading bots…`}</Text>
        </View>
      ) : failed.length > 0 && totalCount === 0 ? (
        failed.map((section) => (
          <Pressable
            key={section.environmentId}
            accessibilityRole="button"
            accessibilityHint={gt`Loads the bots again`}
            onPress={() => botLists.refreshEnvironment(section.environmentId)}
            className="gap-0.5 px-5 py-2 active:opacity-60"
          >
            <Text className="text-sm text-foreground">{gt`Bots didn't load.`}</Text>
            <Text className="text-xs text-foreground-muted">{gt`Tap to try again.`}</Text>
          </Pressable>
        ))
      ) : (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={{
            paddingHorizontal: STRIP_HORIZONTAL_PADDING,
            paddingTop: 4,
            paddingBottom: 6,
          }}
        >
          {primaryEnvironmentId !== null
            ? visibleGroups.map((group) => (
                <GroupTile
                  key={`group:${primaryEnvironmentId}:${group.id}`}
                  group={group}
                  environmentId={primaryEnvironmentId}
                  bots={primaryBots}
                  canWrite={canWriteGroup}
                  width={tileWidth}
                  selected={
                    !!group.threadId &&
                    props.selectedThreadKey ===
                      scopedThreadKey(primaryEnvironmentId, group.threadId)
                  }
                />
              ))
            : null}
          {matchingBots.map(({ environmentId, bot }) => (
            <BotTile
              key={`bot:${scopedThreadKey(environmentId, bot.threadId)}`}
              environmentId={environmentId}
              bot={bot}
              canArchive={canChangeBots.has(environmentId)}
              width={tileWidth}
              selected={props.selectedThreadKey === scopedThreadKey(environmentId, bot.threadId)}
            />
          ))}
          {createMenuActions.length > 0 ? (
            <AddTile
              width={tileWidth}
              actions={createMenuActions}
              onAction={handleCreateAction}
              onSinglePress={createBot}
            />
          ) : null}
        </ScrollView>
      )}
    </View>
  );
}

function GroupTile(props: {
  readonly group: BotGroup;
  readonly environmentId: EnvironmentId;
  readonly bots: ReadonlyArray<Bot>;
  readonly canWrite: boolean;
  readonly width: number;
  readonly selected: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const navigation = useNavigation();
  const select = useSelectWorkspaceDetail();
  const opening = useRef(false);
  const [loading, setLoading] = useState(false);
  const { group, environmentId, bots, selected } = props;
  const status = useAtomValue(
    useMemo(
      () =>
        group.threadId
          ? botRowStatusAtom(
              environmentId,
              { threadId: group.threadId },
              environmentThreadShells.threadShellAtom,
            )
          : Atom.make(null),
      [environmentId, group.threadId],
    ),
  );
  const runCounts = useThreadRunCounts(
    environmentId,
    group.threadId ?? ("bot-group:none" as never),
  );
  const totalRuns = group.threadId ? runCounts.reduce((sum, entry) => sum + entry.count, 0) : 0;
  const dotColor = statusDotClassName(status?.kind ?? null);
  const tone = status ? BOT_STATUS_TONES[status.kind] : null;
  const activity = status?.detail
    ? messages(BOT_STATUS_DETAILS[status.detail])
    : tone
      ? messages(tone.label)
      : null;
  const edit = () => navigation.navigate("BotGroups", { environmentId, group });
  const openChat = async () => {
    const threadId = props.canWrite
      ? await readTasksClient(environmentId).bots.openGroup({ id: group.id })
      : group.threadId;
    if (!navigation.isFocused()) return;
    if (threadId) {
      rememberOpenedGroup(environmentId, group, threadId);
      select({ name: "Thread", params: { environmentId, threadId } });
    } else navigation.navigate("BotGroupChat", { environmentId, group });
  };
  const open = () => {
    if (opening.current) return;
    if (!group.threadId && !group.presidentId && props.canWrite) return edit();
    opening.current = true;
    setLoading(true);
    return openChat()
      .catch((cause: unknown) => {
        if (!navigation.isFocused()) return;
        if (isUnknownMethodError(cause))
          navigation.navigate("BotGroupChat", { environmentId, group });
        else
          Dialog.alert(group.name, cause instanceof Error ? cause.message : String(cause), [
            { text: gt`Cancel`, style: "cancel" },
            { text: gt`Info`, onPress: edit },
          ]);
      })
      .finally(() => {
        opening.current = false;
        setLoading(false);
      });
  };

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected, busy: loading }}
      accessibilityLabel={[group.name, gt`Group`, activity].filter(Boolean).join(", ")}
      accessibilityHint={gt`Opens the group chat`}
      onPress={() => void open()}
      onLongPress={edit}
      style={{ width: props.width }}
      className="items-center px-1.5 py-1 active:opacity-75"
    >
      <View
        className={cn(
          "relative size-[58px] items-center justify-center rounded-[20px] border bg-grouped-card",
          selected ? "border-primary" : "border-border",
        )}
      >
        {loading ? (
          <AppActivityIndicator size="small" colorClassName="accent-icon-muted" />
        ) : (
          <GroupAvatar
            bots={bots}
            memberIds={group.memberIds}
            lead={group.presidentId}
            size={40}
            state={status ? BOT_CHARACTER_STATES[status.kind] : "idle"}
          />
        )}
        {/* Group/channel badge so channels are distinct inside the unified Bots rail */}
        <View className="absolute -bottom-1 -left-1 size-[20px] items-center justify-center rounded-full border border-border bg-screen">
          <UpIcon name="users" size={11} tintColorClassName="accent-icon" />
        </View>
        {totalRuns > 0 ? (
          <View className="absolute -right-1 -top-1 min-w-[19px] items-center justify-center rounded-full border-2 border-screen bg-primary px-1 py-px">
            <Text className="text-[10px] font-t3-semibold tabular-nums text-primary-foreground">
              {totalRuns > 9 ? "9+" : totalRuns}
            </Text>
          </View>
        ) : dotColor ? (
          <View
            className={cn(
              "absolute -right-0.5 -top-0.5 size-3 rounded-full border-2 border-screen",
              dotColor,
            )}
          />
        ) : null}
      </View>
      <Text
        numberOfLines={1}
        className={cn(
          "mt-1.5 w-full text-center text-xs",
          selected ? "font-t3-semibold text-foreground" : "font-t3-medium text-foreground",
        )}
      >
        {group.name}
      </Text>
    </Pressable>
  );
}

function BotTile(props: {
  readonly environmentId: EnvironmentId;
  readonly bot: Bot;
  readonly canArchive: boolean;
  readonly width: number;
  readonly selected: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const navigation = useNavigation();
  const selectDetail = useSelectWorkspaceDetail();
  const selectTab = useSelectWorkspaceTab();
  const { environmentId, bot, selected } = props;
  const archive = useBotArchive(environmentId, bot);
  const status = useAtomValue(
    useMemo(
      () => botRowStatusAtom(environmentId, bot, environmentThreadShells.threadShellAtom),
      [environmentId, bot],
    ),
  );
  const runCounts = useThreadRunCounts(environmentId, bot.threadId);
  const totalRuns = runCounts.reduce((sum, entry) => sum + entry.count, 0);
  const dotColor = statusDotClassName(status?.kind ?? null);
  const tone = status ? BOT_STATUS_TONES[status.kind] : null;
  const statusText =
    tone === null
      ? gt({ context: "bot status, nothing running" })`Idle`
      : status?.detail
        ? messages(BOT_STATUS_DETAILS[status.detail])
        : messages(tone.label);
  const openChat = () =>
    selectDetail({
      name: "Thread",
      params: { environmentId: String(environmentId), threadId: String(bot.threadId) },
    });
  const openTasks = () => selectTab("tasks");
  const openSettings = () =>
    navigation.navigate("BotSettings", {
      environmentId: String(environmentId),
      agentId: String(bot.agent.id),
    });

  return (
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
        accessibilityState={{ selected }}
        accessibilityLabel={[bot.agent.name, statusText].filter(Boolean).join(", ")}
        accessibilityHint={gt`Opens the bot's chat`}
        onPress={openChat}
        style={{ width: props.width }}
        className="items-center px-1.5 py-1 active:opacity-75"
      >
        <View
          className={cn(
            "relative size-[58px] items-center justify-center rounded-[20px] border bg-grouped-card",
            selected ? "border-primary" : "border-border",
          )}
        >
          <BotCharacter
            id={bot.agent.id}
            appearance={bot.appearance}
            size={40}
            state={status === null ? "idle" : BOT_CHARACTER_STATES[status.kind]}
          />
          {totalRuns > 0 ? (
            <View className="absolute -right-1 -top-1 min-w-[19px] items-center justify-center rounded-full border-2 border-screen bg-primary px-1 py-px">
              <Text className="text-[10px] font-t3-semibold tabular-nums text-primary-foreground">
                {totalRuns > 9 ? "9+" : totalRuns}
              </Text>
            </View>
          ) : dotColor ? (
            <View
              className={cn(
                "absolute -right-0.5 -top-0.5 size-3 rounded-full border-2 border-screen",
                dotColor,
              )}
            />
          ) : null}
        </View>
        <Text
          numberOfLines={1}
          className={cn(
            "mt-1.5 w-full text-center text-xs",
            selected ? "font-t3-semibold text-foreground" : "font-t3-medium text-foreground",
          )}
        >
          {bot.agent.name}
        </Text>
      </Pressable>
    </Menu>
  );
}

function AddTile(props: {
  readonly width: number;
  readonly actions: ReadonlyArray<{
    readonly id: string;
    readonly title: string;
    readonly image: string;
  }>;
  readonly onAction: (id: string) => void;
  readonly onSinglePress: () => void;
}) {
  const gt = useGT();
  const content = (
    <View style={{ width: props.width }} className="items-center px-1.5 py-1">
      <View className="size-[58px] items-center justify-center rounded-[20px] border border-dashed border-border">
        <UpIcon name="plus" size={22} tintColorClassName="accent-icon-muted" />
      </View>
      <Text
        numberOfLines={1}
        className="mt-1.5 w-full text-center text-xs font-t3-medium text-foreground-muted"
      >
        {gt({ context: "adds a new bot or group" })`Add`}
      </Text>
    </View>
  );
  if (props.actions.length > 1) {
    return (
      <Menu
        actions={[...props.actions]}
        onPressAction={({ nativeEvent }) => props.onAction(nativeEvent.event)}
      >
        {content}
      </Menu>
    );
  }
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={gt`New bot`}
      onPress={props.onSinglePress}
      className="active:opacity-75"
    >
      {content}
    </Pressable>
  );
}
