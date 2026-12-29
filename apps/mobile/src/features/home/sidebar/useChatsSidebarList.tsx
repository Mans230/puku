import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import type { SidebarRowLayout } from "@t3tools/client-runtime/thread-row-layout";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type ProjectId,
} from "@t3tools/contracts";
import { canBecomeBotChat } from "@t3tools/tasks-client/bots/bots";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import { pickableProjectGroups } from "@t3tools/client-runtime/state/project-grouping";
import type { Bot } from "@t3tools/tasks-contracts/v1";
import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import { useGT, useMessages } from "gt-react-native";
import { useState, type ComponentProps } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../../components/ui/AppText";
import { UpIcon } from "../../../components/up-icons/UpIcon";
import { scopedProjectKey, scopedThreadKey } from "../../../lib/scopedEntities";
import { relativeTime } from "../../../lib/time";
import type { PendingNewTask } from "../../../state/pending-new-tasks-model";
import { useServerConfigs } from "../../../state/entities";
import { threadListEnvironmentsAtom } from "../../../state/presentation";
import { useEnvironmentsWithScope } from "../../../state/session";
import type { ThreadPrPresentation } from "../../../state/thread-pr-presentation";
import type { WorkspaceEnvironment } from "../../../state/workspaceModel";
import { BotRow } from "../../bots/BotsSection";
import { shownBots, type BotSection } from "../../bots/botState";
import { readTasksAccess } from "../../tasks/tasksRpc";
import type { ThreadRowProviderInstance } from "../../threads/thread-provider-instance";
import type { ThreadListRowItem } from "../../threads/threadList";
import type { HomeListFilterMenuEnvironment } from "../home-list-filter-menu";
import { sortHomeProjectScopes, type HomeProjectScope } from "../homeThreadList";
import { ChatsSidebarGroups } from "./ChatsSidebarGroups";
import { SidebarDraftRow } from "./SidebarDraftRow";
import { SidebarGroupHeader } from "./SidebarGroupHeader";
import { SidebarPendingRow } from "./SidebarPendingRow";
import { SidebarProjectFolderRow } from "./SidebarProjectFolderRow";
import { SidebarThreadRow, type SidebarThreadRowActions } from "./SidebarThreadRow";
import {
  toggleSidebarGroup,
  toggleSidebarProject,
  useCollapsedSidebarProjects,
  useSidebarGroupsOpen,
} from "./sidebarGroupsOpen";
import {
  sidebarListItems,
  type SidebarBotItem,
  type SidebarListItem,
  type SidebarProjectEntry,
} from "./sidebarListItems";
import { useNewThreadWithoutProject } from "./useNewThreadWithoutProject";

type RowProps = ComponentProps<typeof SidebarThreadRow>;

const NO_SIDEBAR_BOT_ITEMS: ReadonlyArray<SidebarBotItem> = [];

/** What the list reads from Home's props. */
export interface ChatsSidebarHomeProps {
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly environments: ReadonlyArray<
    HomeListFilterMenuEnvironment & Pick<WorkspaceEnvironment, "connectionState">
  >;
  readonly searchQuery: string;
  readonly selectedEnvironmentId: EnvironmentId | null;
  readonly selectedProjectKey: string | null;
  readonly onEnvironmentChange: (environmentId: EnvironmentId | null) => void;
  readonly onProjectChange: (projectKey: string | null) => void;
  readonly onStartNewTask: () => void;
  readonly onNewThreadInProject: (project: EnvironmentProject) => void;
  readonly onArchiveThread: SidebarThreadRowActions["onArchive"];
  readonly onDeleteThread: SidebarThreadRowActions["onDelete"];
  readonly onRenameThread: SidebarThreadRowActions["onRename"];
  readonly onRegenerateThreadTitle: SidebarThreadRowActions["onRegenerateTitle"];
  readonly onPinThread: SidebarThreadRowActions["onPin"];
  readonly onUnpinThread: SidebarThreadRowActions["onUnpin"];
  readonly onSnoozeThread: SidebarThreadRowActions["onSnooze"];
  readonly onUnsnoozeThread: SidebarThreadRowActions["onUnsnooze"];
  readonly onNewThreadOnBranch: SidebarThreadRowActions["onNewThreadOnBranch"];
  readonly onSelectPendingTask: (pendingTask: PendingNewTask) => void;
  readonly onDeletePendingTask: (pendingTask: PendingNewTask) => void;
}

export interface ChatsSidebarListInput {
  readonly botSections: ReadonlyArray<BotSection>;
  /** The upstream thread list, regrouped into Projects (with nested threads) and Threads. */
  readonly items: ReadonlyArray<ThreadListRowItem>;
  /** HomeScreen's empty-list title, for the open Threads group when nothing is listed. */
  readonly emptyThreadsHint: string;
  readonly rowLayout: SidebarRowLayout;
  readonly projectScopes: ReadonlyArray<HomeProjectScope>;
  readonly projectByKey: ReadonlyMap<string, EnvironmentProject>;
  readonly projectIconFallbacksByKey: ReadonlyMap<string, ReadonlyArray<EnvironmentProject>>;
  readonly environmentLabelsById: ReadonlyMap<EnvironmentId, string>;
  readonly resolveProviderInstance: (
    thread: EnvironmentThreadShell,
  ) => ThreadRowProviderInstance | null;
  readonly scopedProjectGroup: HomeProjectScope | null;
  readonly selectedThreadKey: string | null;
  /** The pending task open in the new task composer, as Home's pending rows mark it. */
  readonly selectedPendingKey: string | null;
  readonly onSelectThread: SidebarThreadRowActions["onSelect"];
  readonly onOpenThreadPullRequests: (
    thread: EnvironmentThreadShell,
    pr: ThreadPrPresentation,
  ) => void;
  readonly swipe: Pick<
    RowProps,
    "fullSwipeWidth" | "onSwipeableClose" | "onSwipeableWillOpen" | "simultaneousSwipeGesture"
  >;
}

// Keep bot metadata independent of updates to ordinary chats.
function useSidebarBotMeta(home: ChatsSidebarHomeProps, input: ChatsSidebarListInput) {
  const { botSections } = input;
  const writable = useEnvironmentsWithScope(home.environments, AuthOrchestrationOperateScope);
  const botsByEnvironment = new Map<EnvironmentId, ReadonlyArray<Bot>>(
    botSections.flatMap((section) =>
      section.state === "ready" ? [[section.environmentId, section.bots] as const] : [],
    ),
  );
  const botProjectRefs = input.scopedProjectGroup?.projectRefs ?? null;
  const matchingBots = shownBots(botSections, {
    projectRefs: botProjectRefs,
    query: home.searchQuery,
  });
  const connected = new Set(
    home.environments
      .filter((entry) => entry.connectionState === "connected")
      .map((entry) => entry.environmentId),
  );
  const canChangeBots = new Set(
    botSections.flatMap((section) =>
      section.state === "ready" &&
      !section.saved &&
      connected.has(section.environmentId) &&
      writable.has(section.environmentId) &&
      readTasksAccess(section.environmentId).canMutateAgents
        ? [section.environmentId]
        : [],
    ),
  );
  return { botsByEnvironment, botProjectRefs, matchingBots, canChangeBots };
}

/**
 * The Chats list:
 * - Top header: Computers (if 2+) and unified 4-across Bots & Groups horizontal strip.
 * - Projects (open by default): real projects that expand inline to show their threads.
 * - Threads (open by default): standalone single-job threads without a project.
 */
export function useChatsSidebarList(home: ChatsSidebarHomeProps, input: ChatsSidebarListInput) {
  const gt = useGT();
  const messages = useMessages();
  const navigation = useNavigation();
  const groupsOpen = useSidebarGroupsOpen();
  const collapsedProjectKeys = useCollapsedSidebarProjects();
  const [showAllProjectKeys, setShowAllProjectKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const newThreadWithoutProject = useNewThreadWithoutProject(
    home.selectedEnvironmentId,
    home.onStartNewTask,
  );
  const environmentsState = useAtomValue(threadListEnvironmentsAtom);
  const serverConfigs = useServerConfigs();
  const { botSections } = input;
  const { botsByEnvironment, botProjectRefs, matchingBots, canChangeBots } = useSidebarBotMeta(
    home,
    input,
  );

  const pickableProjects = pickableProjectGroups(
    sortHomeProjectScopes({
      scopes: input.projectScopes,
      threads: home.threads,
      pendingTasks: [],
      projectSortOrder: "updated_at",
    }),
  );
  const projectOf = (environmentId: EnvironmentId, projectId: ProjectId) =>
    input.projectByKey.get(scopedProjectKey(environmentId, projectId)) ?? null;

  // Real projects (excluding scratch / "No project", whose threads live directly under Threads).
  const projectEntries: ReadonlyArray<SidebarProjectEntry> = pickableProjects.flatMap((scope) => {
    const ref = scope.projectRefs[0];
    const project = ref ? projectOf(ref.environmentId, ref.projectId) : null;
    if (!project) return [];
    const scratchRoot = serverConfigs.get(project.environmentId)?.scratchWorkspaceRoot;
    if (project.isScratch || isScratchProject(project, scratchRoot)) return [];
    return [
      {
        key: scope.key,
        label: scope.title,
        project,
        projectRefKeys: new Set(
          scope.projectRefs.map((entry) => scopedProjectKey(entry.environmentId, entry.projectId)),
        ),
      },
    ];
  });

  const searching = home.searchQuery.trim().length > 0;
  const listData: ReadonlyArray<SidebarListItem> = sidebarListItems(
    input.items,
    groupsOpen,
    searching ? input.emptyThreadsHint : gt`No standalone threads yet`,
    NO_SIDEBAR_BOT_ITEMS,
    {
      open: groupsOpen.projects,
      projects: projectEntries,
      collapsedProjectKeys,
      showAllProjectKeys,
      selectedProjectKey: home.selectedProjectKey,
      searching,
      emptyProjectsHint: gt`Tap + to create a project and organize threads inside it.`,
    },
  );

  const toggleShowAllProject = (projectKey: string) => {
    setShowAllProjectKeys((current) => {
      const next = new Set(current);
      if (!next.delete(projectKey)) next.add(projectKey);
      return next;
    });
  };

  const actions: SidebarThreadRowActions = {
    onSelect: input.onSelectThread,
    onArchive: home.onArchiveThread,
    onDelete: home.onDeleteThread,
    onRename: home.onRenameThread,
    onRegenerateTitle: home.onRegenerateThreadTitle,
    onPin: home.onPinThread,
    onUnpin: home.onUnpinThread,
    onSnooze: home.onSnoozeThread,
    onUnsnooze: home.onUnsnoozeThread,
    onNewThreadOnBranch: home.onNewThreadOnBranch,
    onFilterProject: (thread) =>
      home.onProjectChange(
        thread === null
          ? null
          : (pickableProjects.find((scope) =>
              scope.projectRefs.some(
                (ref) =>
                  ref.environmentId === thread.environmentId && ref.projectId === thread.projectId,
              ),
            )?.key ?? null),
      ),
  };

  const renderThreadOrPending = (row: ThreadListRowItem, insideProject: boolean) => {
    if (row.type === "list-pending") {
      const pendingTask = row.pendingTask;
      const scopeKey = scopedProjectKey(pendingTask.environmentId, pendingTask.projectId);
      const project = projectOf(pendingTask.environmentId, pendingTask.projectId);
      const scratch =
        project !== null &&
        isScratchProject(
          project,
          serverConfigs.get(pendingTask.environmentId)?.scratchWorkspaceRoot,
        );
      const environmentLabel =
        input.environmentLabelsById.size > 1
          ? (input.environmentLabelsById.get(pendingTask.environmentId) ?? null)
          : null;
      const environmentMachine = environmentsState.machineByEnvironmentId.get(
        pendingTask.environmentId,
      );
      if (pendingTask.kind === "draft") {
        return (
          <SidebarDraftRow
            draft={pendingTask}
            rowLayout={input.rowLayout}
            project={project}
            projectIconFallbacks={input.projectIconFallbacksByKey.get(scopeKey)}
            scratch={scratch}
            environmentLabel={environmentLabel}
            environmentMachine={environmentMachine}
            timeLabel={relativeTime(pendingTask.createdAt, undefined, messages)}
            projectFiltered={insideProject || input.scopedProjectGroup !== null}
            selected={pendingTask.key === input.selectedPendingKey}
            onSelect={home.onSelectPendingTask}
            onDiscard={home.onDeletePendingTask}
            {...input.swipe}
            activationKey={row.key}
          />
        );
      }
      return (
        <SidebarPendingRow
          pendingTask={pendingTask}
          rowLayout={input.rowLayout}
          project={project}
          projectIconFallbacks={input.projectIconFallbacksByKey.get(scopeKey)}
          scratch={scratch}
          environmentLabel={environmentLabel}
          environmentMachine={environmentMachine}
          timeLabel={relativeTime(pendingTask.createdAt, undefined, messages)}
          projectFiltered={insideProject || input.scopedProjectGroup !== null}
          selected={
            pendingTask.key === input.selectedPendingKey ||
            scopedThreadKey(pendingTask.environmentId, pendingTask.message.threadId) ===
              input.selectedThreadKey
          }
          showPendingDivider={row.showPendingDivider}
          onSelect={home.onSelectPendingTask}
          onDelete={home.onDeletePendingTask}
          {...input.swipe}
          activationKey={row.key}
        />
      );
    }
    if (row.type !== "list-thread") return null;
    const thread = row.item.thread;
    const scopeKey = scopedProjectKey(thread.environmentId, thread.projectId);
    const bots = botsByEnvironment.get(thread.environmentId);
    return (
      <SidebarThreadRow
        thread={thread}
        project={projectOf(thread.environmentId, thread.projectId)}
        projectByKey={input.projectByKey}
        projectIconFallbacks={input.projectIconFallbacksByKey.get(scopeKey)}
        scratchWorkspaceRoot={serverConfigs.get(thread.environmentId)?.scratchWorkspaceRoot}
        rowLayout={input.rowLayout}
        providers={environmentsState.providersByEnvironmentId.get(thread.environmentId)}
        providerInstance={input.resolveProviderInstance(thread)}
        environmentLabel={
          input.environmentLabelsById.size > 1
            ? (input.environmentLabelsById.get(thread.environmentId) ?? null)
            : null
        }
        environmentMachine={environmentsState.machineByEnvironmentId.get(thread.environmentId)}
        // The desktop's row always shows the time, even beside a status word.
        timeLabel={relativeTime(
          thread.latestUserMessageAt ?? thread.updatedAt,
          undefined,
          messages,
        )}
        snoozed={row.item.snoozed}
        snoozeWakeLabel={row.snoozeWakeLabelText}
        snoozePresetMinute={row.snoozePresetMinute ?? ""}
        snoozePresets={environmentsState.snoozePresetsByEnvironmentId.get(thread.environmentId)}
        snoozeSupported={environmentsState.snoozeEnvironmentIds.has(thread.environmentId)}
        pinningSupported={environmentsState.pinningEnvironmentIds.has(thread.environmentId)}
        titleRegenerationSupported={environmentsState.titleRegenerationEnvironmentIds.has(
          thread.environmentId,
        )}
        turnIntoBotOffered={
          canChangeBots.has(thread.environmentId) &&
          bots !== undefined &&
          canBecomeBotChat(thread, bots)
        }
        projectFiltered={insideProject || input.scopedProjectGroup !== null}
        selected={scopedThreadKey(thread.environmentId, thread.id) === input.selectedThreadKey}
        actions={actions}
        onOpenPullRequests={input.onOpenThreadPullRequests}
        {...input.swipe}
        activationKey={row.key}
      />
    );
  };

  const renderItem = (item: SidebarListItem) => {
    if (item.type === "sidebar-bot") {
      // Recycled cells must never carry an open swipe action over to a different bot.
      return (
        <BotRow
          key={item.key}
          environmentId={item.environmentId}
          bot={item.bot}
          canArchive={item.canArchive}
          selected={item.selected}
          computer={item.computer}
        />
      );
    }
    if (item.type === "sidebar-project") {
      return (
        <SidebarProjectFolderRow
          label={item.label}
          project={item.project}
          expanded={item.expanded}
          threadCount={item.threadCount}
          workingCount={item.workingCount}
          selected={item.selected}
          onToggle={() => toggleSidebarProject(item.projectKey)}
          onNewChat={home.onNewThreadInProject}
          onFilterProject={() =>
            home.onProjectChange(item.selected ? null : item.projectKey)
          }
        />
      );
    }
    if (item.type === "sidebar-project-thread") {
      const content = renderThreadOrPending(item.row, true);
      if (content === null) return null;
      return (
        <View className="ml-6 border-l border-border/60 pl-1">
          {content}
        </View>
      );
    }
    if (item.type === "sidebar-project-empty") {
      return (
        <View className="ml-6 border-l border-border/60 pl-1">
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`New thread in ${{ project: item.label }}`}
            onPress={() => home.onNewThreadInProject(item.project)}
            className="flex-row items-center gap-2 px-4 py-2.5 active:opacity-60"
          >
            <UpIcon name="compose-note" size={15} tintColorClassName="accent-icon-muted" />
            <Text className="text-sm text-foreground-muted">
              {gt`New thread in ${{ project: item.label }}`}
            </Text>
          </Pressable>
        </View>
      );
    }
    if (item.type === "sidebar-project-more") {
      return (
        <View className="ml-6 border-l border-border/60 pl-1">
          <Pressable
            accessibilityRole="button"
            onPress={() => toggleShowAllProject(item.projectKey)}
            className="flex-row items-center gap-1.5 px-4 py-2 active:opacity-60"
          >
            <Text className="text-xs font-t3-medium text-foreground-muted">
              {item.expanded
                ? gt`Show fewer`
                : gt`Show ${{ count: item.hiddenCount }} more`}
            </Text>
          </Pressable>
        </View>
      );
    }
    if (item.type === "sidebar-group") {
      const title =
        item.group === "projects"
          ? gt`Projects`
          : item.group === "pinned"
            ? gt`Pinned`
            : gt`Threads`;
      const action =
        item.group === "projects"
          ? {
              icon: "plus" as const,
              label: gt`Add project`,
              onPress: () => navigation.navigate("AddProject"),
              track: "sidebar.add_project",
            }
          : item.group === "threads"
            ? {
                icon: "compose-note" as const,
                label: gt`New thread`,
                onPress: () => void newThreadWithoutProject(),
                track: "new_thread",
              }
            : undefined;
      const header = (
        <SidebarGroupHeader
          title={title}
          open={item.open}
          onToggle={() => toggleSidebarGroup(item.group)}
          action={action}
        />
      );
      if (item.emptyHint === null || !item.open) return header;
      return (
        <View>
          {header}
          <Text className="px-5 py-2 text-sm text-foreground-muted">{item.emptyHint}</Text>
        </View>
      );
    }
    return renderThreadOrPending(item, false);
  };

  const header = (
    <ChatsSidebarGroups
      computers={home.environments.map((environment) => ({
        environmentId: environment.environmentId,
        label: environment.label,
        connected: environment.connectionState === "connected",
        machine: environmentsState.machineByEnvironmentId.get(environment.environmentId),
      }))}
      selectedEnvironmentId={home.selectedEnvironmentId}
      onEnvironmentChange={home.onEnvironmentChange}
      botSections={botSections}
      selectedThreadKey={input.selectedThreadKey}
      botProjectRefs={botProjectRefs}
      query={home.searchQuery}
    />
  );

  return {
    listData,
    renderItem,
    header,
    // A cached bot may be the only available chat before the first shell snapshot arrives.
    hasBots: botSections.some((section) => section.state === "ready" && section.bots.length > 0),
    hasBotRows: matchingBots.length > 0 || projectEntries.length > 0,
  } as const;
}
