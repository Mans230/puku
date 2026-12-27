import { useAtomValue } from "@effect/atom-react";
import { LegendList } from "@legendapp/list/react-native";
import { useIsFocused, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { EnvironmentId, type ThreadId } from "@t3tools/contracts";
import { isUnknownMethodError } from "@t3tools/tasks-client/rpc";
import type { Bot, BotGroup, BotGroupMessage, TaskAgentId } from "@t3tools/tasks-contracts/v1";
import { Atom } from "effect/reactivity";
import { useGT } from "gt-react-native";
import { useEffect, useMemo, useRef, useState } from "react";
import { View } from "react-native";

import { RelativeTime } from "../../components/RelativeTime";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { RefreshControl } from "../../components/ui/RefreshControl";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { useAppActive } from "../../lib/appState";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { useProject } from "../../state/entities";
import { environmentThreadShells } from "../../state/threads";
import { useWorkspaceEnvironments } from "../../state/workspace";
import { startOpeningDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { TaskMarkdown } from "../tasks/TaskMarkdown";
import { readTasksClient, useTasksAccess } from "../tasks/tasksRpc";
import { useOpenLinkedThread } from "../threads/useOpenLinkedThread";
import { projectBots, groupEntryContent, groupFeedUnfinished } from "./botGroups";
import { botLists } from "./botsData";
import { groupTurnsAtom } from "./botState";
import { useBotGroups } from "./useBotGroups";
import { BotCharacter } from "./character/BotCharacter";

type BotGroupChatParams = { readonly environmentId: string; readonly group: BotGroup };
const errorMessage = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));
const NO_TURNS = Atom.make("");

const readGroupFeed = (environmentId: EnvironmentId, id: string) =>
  readTasksClient(environmentId)
    .bots.groupFeed({ id, earlier: true })
    .then(
      (entries) => ({ entries }),
      (cause: unknown) =>
        isUnknownMethodError(cause) ? { unsupported: true } : { error: errorMessage(cause) },
    );

function useGroupFeed(
  environmentId: EnvironmentId,
  id: string,
  readable: boolean,
  members: ReadonlyArray<Bot>,
) {
  const active = useAppActive();
  const focused = useIsFocused();
  const following = active && focused && readable;
  const chats = useAtomValue(
    useMemo(
      () =>
        following
          ? groupTurnsAtom(environmentId, members, environmentThreadShells.quietThreadShellAtom)
          : NO_TURNS,
      [environmentId, members, following],
    ),
  );
  const [revision, setRevision] = useState(0);
  const [load, setLoad] = useState<{
    revision: number;
    /** The members' turns this conversation was read after. */
    chats: string;
    entries?: readonly BotGroupMessage[];
    error?: string;
    unsupported?: true;
  }>();
  const unfinished = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refresh on focus and follow unfinished dispatches while this conversation is visible
  useEffect(() => {
    if (!following) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = async () => {
      const result = await readGroupFeed(environmentId, id);
      if (cancelled) return;
      if ("unsupported" in result) {
        unfinished.current = false;
        setLoad({ revision, chats, unsupported: true });
        return;
      }
      if ("entries" in result) {
        unfinished.current = groupFeedUnfinished(result.entries);
        setLoad({ revision, chats, entries: result.entries });
      } else setLoad((current) => ({ ...current, revision, chats, error: result.error }));
      if (unfinished.current) timer = setTimeout(() => void read(), 3000);
    };
    void read();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [environmentId, id, revision, following, chats]);
  return {
    ...load,
    refreshing: readable && revision > 0 && revision !== load?.revision,
    refresh: () => setRevision((value) => value + 1),
  };
}

export function BotGroupChatScreen({ route }: StaticScreenProps<BotGroupChatParams>) {
  return (
    <GroupHistory
      key={JSON.stringify([route.params.environmentId, route.params.group.id])}
      {...route.params}
    />
  );
}

// Read-only history from before this group used the regular chat screen, and prior sessions.
function GroupHistory(props: BotGroupChatParams) {
  const gt = useGT();
  const navigation = useNavigation();
  const openLinkedThread = useOpenLinkedThread();
  const environmentId = EnvironmentId.make(props.environmentId);
  const connected = useWorkspaceEnvironments().some(
    (entry) => entry.environmentId === environmentId && entry.connectionState === "connected",
  );
  const access = useTasksAccess(connected ? environmentId : null);
  const { bots, groups, error, refresh } = useBotGroups(
    environmentId,
    access?.canReadAgents === true,
  );
  const group = groups?.find((entry) => entry.id === props.group.id) ?? props.group;
  const project = useProject({ environmentId, projectId: group.projectId });
  const members = useMemo(() => projectBots(bots, group.projectId, group), [bots, group]);
  const feed = useGroupFeed(environmentId, group.id, access?.canReadAgents === true, members);
  const retry = () => {
    botLists.refreshEnvironment(environmentId);
    feed.refresh();
    refresh();
  };
  const problem = !connected
    ? gt`Computer offline`
    : feed.unsupported || access?.availability === "unavailable"
      ? gt`This app needs a newer version of ${{ product: "Puku" }} on this machine.`
      : (feed.error ?? error);
  return (
    <View className="flex-1 bg-screen">
      <SheetHeader
        title={gt`Earlier conversations`}
        subtitle={group.name}
        onClose={() => navigation.goBack()}
      />
      <ScreenContent>
        <LegendList
          renderScrollComponent={NativeScrollView}
          data={feed.entries ?? []}
          keyExtractor={(item) => `${item.messageId}:${item.kind}`}
          estimatedItemSize={96}
          initialScrollAtEnd
          maintainScrollAtEnd
          alwaysBounceVertical
          contentInsetAdjustmentBehavior="automatic"
          contentContainerStyle={{ padding: 16 }}
          refreshControl={
            <RefreshControl
              refreshing={feed.refreshing}
              onRefresh={retry}
              enabled={access?.canReadAgents === true}
            />
          }
          renderItem={({ item }) => (
            <GroupEntry
              entry={item}
              bots={bots}
              environmentId={environmentId}
              cwd={project?.workspaceRoot ?? null}
              openThread={(threadId) => {
                const params = { environmentId, threadId };
                startOpeningDetail({ name: "Thread", params });
                openLinkedThread(params);
              }}
            />
          )}
          ListEmptyComponent={
            problem ? (
              <View className="gap-2">
                <Text
                  selectable
                  accessibilityRole="alert"
                  className="text-sm text-danger-foreground"
                >
                  {problem}
                </Text>
                <Button tone="text" label={gt`Retry`} onPress={retry} />
              </View>
            ) : feed.entries ? (
              <Text className="text-center text-base text-foreground-muted">{gt`No earlier messages.`}</Text>
            ) : (
              <AppActivityIndicator
                className="my-8"
                colorClassName="accent-icon"
                accessibilityLabel={gt`Loading messages`}
              />
            )
          }
        />
      </ScreenContent>
    </View>
  );
}

function GroupEntry(props: {
  readonly environmentId: EnvironmentId;
  readonly cwd: string | null;
  readonly entry: BotGroupMessage;
  readonly bots: readonly Bot[];
  readonly openThread: (threadId: ThreadId) => void;
}) {
  const gt = useGT();
  const { entry, bots } = props;
  const name = (id: TaskAgentId | null) =>
    id === null
      ? gt`You`
      : (bots.find((bot) => bot.agent.id === id)?.agent.name ?? gt`Removed bot`);
  const sender = bots.find((bot) => bot.agent.id === entry.senderId);
  const { status, output, chatThreadId } = groupEntryContent(entry, props.environmentId, props.cwd);
  const statusLabel = {
    queued: gt`Queued`,
    working: gt`Working`,
    "needs-input": gt`Needs input`,
    done: null,
    failed: gt`Failed`,
  }[status];
  return (
    <View className="mb-5 gap-1">
      {entry.senderId ? (
        <>
          <View className="flex-row items-center gap-2">
            <BotCharacter id={entry.senderId} appearance={sender?.appearance} size={20} />
            <Text className="flex-1 text-sm font-t3-medium text-foreground-muted">
              {entry.recipientId
                ? gt`${{ sender: name(entry.senderId) }} to ${{ recipient: name(entry.recipientId) }}`
                : name(entry.senderId)}
            </Text>
          </View>
          <TaskMarkdown {...output} />
        </>
      ) : (
        <View className="max-w-[86%] self-end rounded-[22px] bg-grouped-card px-4 py-3">
          <Text selectable className="text-base text-foreground">
            {entry.text}
          </Text>
        </View>
      )}
      <Text
        className={
          entry.senderId
            ? "text-sm text-foreground-muted"
            : "self-end text-sm text-foreground-muted"
        }
      >
        {statusLabel ? statusLabel + " · " : ""}
        <RelativeTime timestamp={entry.createdAt} />
      </Text>
      {chatThreadId !== null && !chatThreadId.startsWith("bot-group:") ? (
        <Button
          label={gt`Open chat`}
          accessibilityLabel={gt`Open chat with ${{ name: name(entry.recipientId) }}`}
          onPress={() => props.openThread(chatThreadId)}
        />
      ) : null}
    </View>
  );
}
