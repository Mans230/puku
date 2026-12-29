import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import type { EnvironmentId, ScopedProjectRef, ThreadId } from "@t3tools/contracts";
import { shownGroups } from "@t3tools/tasks-client/bots/groupList";
import { isUnknownMethodError } from "@t3tools/tasks-client/rpc";
import type { Bot, BotGroup } from "@t3tools/tasks-contracts/v1";
import { Atom } from "effect/reactivity";
import { useGT, useMessages } from "gt-react-native";
import { useMemo, useRef, useState } from "react";
import { Pressable, View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { cn } from "../../lib/cn";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { environmentThreadShells } from "../../state/threads";
import { useWorkspaceEnvironments } from "../../state/workspace";
import { SidebarGroupHeader } from "../home/sidebar/SidebarGroupHeader";
import { toggleSidebarGroup, useSidebarGroupsOpen } from "../home/sidebar/sidebarGroupsOpen";
import { useSelectedRowColor, useSidebarSurface } from "../home/sidebar/sidebarSurface";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { ThreadRunCountNumbers, useThreadRunCounts } from "../tasks/ThreadRunCounts";
import { readTasksClient, useTasksAccess } from "../tasks/tasksRpc";
import { BOT_CHARACTER_STATES, BOT_STATUS_DETAILS, BOT_STATUS_TONES } from "./botPresentation";
import { botRowStatusAtom, type BotSection } from "./botState";
import { GroupAvatar } from "./GroupAvatar";
import { rememberOpenedGroup, useGroupDirectory } from "./useBotGroups";

export function GroupsSection(props: {
  readonly sections: readonly BotSection[];
  readonly projectRefs: readonly ScopedProjectRef[] | null;
  readonly selectedThreadKey: string | null;
  readonly query: string;
}) {
  const environments = useWorkspaceEnvironments();
  const open = useSidebarGroupsOpen().groups;
  const sections = props.sections.filter(
    ({ environmentId }) =>
      !props.projectRefs || props.projectRefs.some((ref) => ref.environmentId === environmentId),
  );
  return sections.map((section) => {
    const environment = environments.find((entry) => entry.environmentId === section.environmentId);
    return (
      <ComputerGroups
        key={section.environmentId}
        environmentId={section.environmentId}
        computer={sections.length > 1 ? environment?.environmentLabel : undefined}
        connected={environment?.connectionState === "connected"}
        open={open}
        selectedThreadKey={props.selectedThreadKey}
        bots={section.state === "ready" ? section.bots : []}
        query={props.query}
        projectRefs={props.projectRefs}
      />
    );
  });
}

function ComputerGroups(props: {
  readonly environmentId: EnvironmentId;
  readonly bots: readonly Bot[];
  readonly computer: string | undefined;
  readonly connected: boolean;
  readonly open: boolean;
  readonly projectRefs: readonly ScopedProjectRef[] | null;
  readonly selectedThreadKey: string | null;
  readonly query: string;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const { environmentId, bots, projectRefs, query, open } = props;
  const access = useTasksAccess(props.connected ? environmentId : null);
  const { groups, error, refresh, unsupported } = useGroupDirectory(environmentId, props.connected);
  const projectId = projectRefs?.find((ref) => ref.environmentId === environmentId)?.projectId;
  const memberName = (id: string) => bots.find((bot) => bot.agent.id === id)?.agent.name;
  const shown = shownGroups(groups ?? [], memberName, query).filter(
    (group) =>
      !projectRefs ||
      projectRefs.some(
        (ref) => ref.environmentId === environmentId && ref.projectId === group.projectId,
      ),
  );
  if (!access?.canReadAgents || unsupported || (query.trim() && !shown.length)) return null;
  const canWrite = access.canMutateAgents;
  if (!shown.length && !error && !bots.length) return null;
  return (
    <View>
      <SidebarGroupHeader
        title={[gt`Groups`, props.computer].filter(Boolean).join(" · ")}
        open={open}
        onToggle={() => toggleSidebarGroup("groups")}
        {...(canWrite && {
          action: {
            icon: "plus" as const,
            label: gt`New group`,
            track: "bots.createGroup",
            onPress: () =>
              navigation.navigate("BotGroups", { environmentId, ...(projectId && { projectId }) }),
          },
        })}
      />
      {open && error ? (
        <Pressable onPress={refresh} accessibilityRole="button" className="gap-1 px-5 py-2">
          <Text className="text-sm text-foreground-muted">{gt`Couldn't load groups. Tap to retry.`}</Text>
        </Pressable>
      ) : null}
      {open &&
        shown.map((group) => (
          <GroupRow
            key={group.id}
            group={group}
            environmentId={environmentId}
            bots={bots}
            canWrite={canWrite}
            selected={
              !!group.threadId &&
              props.selectedThreadKey === scopedThreadKey(environmentId, group.threadId)
            }
            subtitle={
              group.memberIds.map(memberName).filter(Boolean).join(" · ") || gt`Choose members`
            }
          />
        ))}
    </View>
  );
}

export function GroupRow(props: {
  readonly group: BotGroup;
  readonly environmentId: EnvironmentId;
  readonly selected: boolean;
  readonly bots: readonly Bot[];
  readonly subtitle: string;
  readonly canWrite: boolean;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const select = useSelectWorkspaceDetail();
  const sidebar = useSidebarSurface();
  const selectedColor = useSelectedRowColor();
  const opening = useRef(false);
  const [loading, setLoading] = useState(false);
  const { group, environmentId, selected, bots } = props;
  const messages = useMessages();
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
      accessibilityLabel={[group.name, activity, props.subtitle].filter(Boolean).join(", ")}
      accessibilityActions={[{ name: "info", label: gt`Info` }]}
      onAccessibilityAction={({ nativeEvent }) => {
        if (nativeEvent.actionName === "info") edit();
      }}
      onPress={() => void open()}
      onLongPress={edit}
      className={cn(
        "min-h-14 flex-row items-center gap-3 py-2",
        sidebar ? "mx-2 rounded-xl px-3 active:bg-thread-hover" : "px-5 active:bg-row-hover",
        selected && !selectedColor && "bg-thread-selected",
      )}
      style={selected && selectedColor ? { backgroundColor: selectedColor } : undefined}
    >
      <GroupAvatar
        bots={bots}
        memberIds={group.memberIds}
        lead={group.presidentId}
        size={28}
        state={status ? BOT_CHARACTER_STATES[status.kind] : "idle"}
      />
      <View className="min-w-0 flex-1">
        <Text numberOfLines={1} className="text-base text-foreground">
          {group.name}
        </Text>
        <Text numberOfLines={1} className="text-sm text-foreground-muted">
          {activity && tone ? <Text className={tone.text}>{activity} · </Text> : null}
          {props.subtitle}
        </Text>
      </View>
      {loading ? (
        <AppActivityIndicator size="small" colorClassName="accent-icon-muted" />
      ) : group.threadId ? (
        <GroupCounts environmentId={environmentId} threadId={group.threadId} />
      ) : null}
    </Pressable>
  );
}

function GroupCounts({
  environmentId,
  threadId,
}: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
}) {
  const counts = useThreadRunCounts(environmentId, threadId);
  return counts.length ? <ThreadRunCountNumbers counts={counts} /> : null;
}
