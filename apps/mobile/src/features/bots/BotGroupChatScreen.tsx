import { LegendList } from "@legendapp/list/react-native";
import {
  StackActions,
  useIsFocused,
  useNavigation,
  type StaticScreenProps,
} from "@react-navigation/native";
import { EnvironmentId, type ThreadId } from "@t3tools/contracts";
import { isUnknownMethodError } from "@t3tools/tasks-client/rpc";
import type { Bot, BotGroup, BotGroupMessage, TaskAgentId } from "@t3tools/tasks-contracts/v1";
import { useGT } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { Keyboard, View } from "react-native";
import { KeyboardAvoidingView } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { RelativeTime } from "../../components/RelativeTime";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import type { AppBarMenuItem } from "../../components/ui/AppBar.types";
import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ListSection } from "../../components/ui/ListSection";
import { RefreshControl } from "../../components/ui/RefreshControl";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { useAppActive } from "../../lib/appState";
import { useHardwareBack } from "../../lib/backHandler";
import { uuidv4 } from "../../lib/uuid";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { useProjects, useThreadShells } from "../../state/entities";
import { useWorkspaceState } from "../../state/workspace";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { TaskMarkdown } from "../tasks/TaskMarkdown";
import { readTasksClient, useTasksAccess } from "../tasks/tasksRpc";
import { BotMenuRow } from "./BotMenuRow";
import {
  createBotDispatch,
  groupChatDetails,
  groupEntryContent,
  groupFeedUnfinished,
} from "./botGroups";
import { botLists } from "./botsData";
import { useBotGroups } from "./useBotGroups";
import { BotCharacter } from "./character/BotCharacter";

type BotGroupChatParams = { readonly environmentId: string; readonly group: BotGroup };
const errorMessage = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

const readGroupFeed = (environmentId: EnvironmentId, id: string) =>
  readTasksClient(environmentId)
    .bots.groupFeed({ id })
    .then(
      (entries) => ({ entries }),
      (cause: unknown) =>
        isUnknownMethodError(cause) ? { unsupported: true } : { error: errorMessage(cause) },
    );

function useGroupFeed(
  environmentId: EnvironmentId,
  id: string,
  readable: boolean,
  chatThreadIds: ReadonlyArray<string>,
) {
  // Read again when a member starts or ends a turn, such as for a message sent from a computer.
  const chats = JSON.stringify(
    useThreadShells()
      .filter((shell) => shell.environmentId === environmentId && chatThreadIds.includes(shell.id))
      .map((shell) => [
        shell.id,
        shell.latestRun?.runId,
        shell.latestRun?.status,
        shell.hasPendingUserInput,
      ]),
  );
  const active = useAppActive();
  const focused = useIsFocused();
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
    if (!active || !focused || !readable) return;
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
  }, [environmentId, id, revision, active, focused, readable, chats]);
  return {
    ...load,
    refreshing: readable && revision > 0 && revision !== load?.revision,
    refresh: () => setRevision((value) => value + 1),
  };
}

export function BotGroupChatScreen({ route }: StaticScreenProps<BotGroupChatParams>) {
  return (
    <GroupChat
      key={JSON.stringify([route.params.environmentId, route.params.group.id])}
      {...route.params}
    />
  );
}

function GroupChat(props: BotGroupChatParams) {
  const gt = useGT();
  const navigation = useNavigation();
  const selectDetail = useSelectWorkspaceDetail();
  const insets = useSafeAreaInsets();
  const environmentId = EnvironmentId.make(props.environmentId);
  const connected = useWorkspaceState().environments.some(
    (entry) => entry.environmentId === environmentId && entry.connectionState === "connected",
  );
  const access = useTasksAccess(connected ? environmentId : null);
  const client = readTasksClient(environmentId).bots;
  const list = useBotGroups(environmentId, access?.canReadAgents === true);
  const bots = list.section?.state === "ready" ? list.section.bots : [];
  const loaded = list.groups?.find((entry) => entry.id === props.group.id);
  const deleted = list.groups !== undefined && !loaded;
  const group = loaded ?? props.group;
  const project = useProjects().find(
    (entry) => entry.environmentId === environmentId && entry.id === group.projectId,
  );
  const canManage = access?.canMutateAgents === true && !deleted;
  const { members, president, forms } = groupChatDetails(group, bots, canManage);
  const feed = useGroupFeed(
    environmentId,
    group.id,
    !deleted && access?.canReadAgents === true,
    members.map((bot) => bot.threadId),
  );
  const [dispatch] = useState(() => createBotDispatch(uuidv4));
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const editable = canManage && !busy && list.section?.state === "ready" && !list.section.saved;
  const write = async (send: () => Promise<void>) => {
    if (!editable || inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    try {
      await send();
      feed.refresh();
    } catch (cause) {
      setError(errorMessage(cause));
      list.refresh();
    }
    inFlight.current = false;
    setBusy(false);
  };
  const choosePresident = (id: string) => {
    const member = members.find((bot) => bot.agent.id === id);
    if (!member) return;
    void write(async () => {
      await client.saveGroup({
        id: group.id,
        projectId: group.projectId,
        name: group.name,
        description: group.description,
        memberIds: group.memberIds,
        presidentId: member.agent.id,
        expectedUpdatedAt: group.updatedAt,
      });
      list.refresh();
    });
  };
  const send = () => {
    const text = draft.trim();
    if (!text || !president) return;
    void write(async () => {
      const sent = await dispatch(client, { groupId: group.id, text });
      Keyboard.dismiss();
      setDraft("");
      if (feed.unsupported && navigation.isFocused()) openThread(sent.threadId);
    });
  };
  const openThread = (threadId: ThreadId) => {
    navigation.dispatch(StackActions.pop(2));
    selectDetail({ name: "Thread", params: { environmentId, threadId } });
  };
  const menu: AppBarMenuItem[] = forms.map((fromChat) => ({
    id: fromChat.kind,
    title: fromChat.kind === "edit" ? gt`Edit group` : gt`Bot-to-bot message`,
    icon: fromChat.kind === "edit" ? "pencil" : "bubble.left.and.bubble.right",
    disabled: !editable,
    onPress: () => {
      Keyboard.dismiss();
      navigation.navigate("BotGroups", { environmentId, fromChat });
    },
  }));
  if (!deleted) {
    for (const bot of members) {
      menu.push({
        id: `chat:${bot.agent.id}`,
        title: gt`Open chat with ${{ name: bot.agent.name }}`,
        icon: bot === president ? "crown" : "bubble.left.and.bubble.right",
        disabled: busy,
        onPress: () => openThread(bot.threadId),
      });
    }
  }
  useHardwareBack(busy, () => true);
  const refresh = () => {
    if (!access?.canReadAgents) return;
    setError(null);
    botLists.refreshShown();
    feed.refresh();
    list.refresh();
  };
  const unavailable = !connected
    ? gt`Computer offline`
    : access?.availability === "unavailable"
      ? gt`This app needs a newer version of ${{ product: "Up.computer" }} on this machine.`
      : deleted
        ? gt`This group was deleted. Your edits are still here.`
        : null;
  return (
    <KeyboardAvoidingView automaticOffset behavior="padding" className="flex-1 bg-sheet">
      <SheetHeader
        title={group.name}
        menus={
          menu.length ? [{ title: gt`Bot groups & messages`, icon: "up.users", items: menu }] : []
        }
        subtitle={
          president ? gt`President Bot: ${{ name: president.agent.name }}` : gt`Work together`
        }
        onClose={() => navigation.goBack()}
        dismissDisabled={busy}
      />
      <ScreenContent>
        <LegendList
          renderScrollComponent={NativeScrollView}
          data={feed.entries ?? []}
          keyExtractor={(item) => `${item.messageId}:${item.kind}`}
          estimatedItemSize={132}
          initialScrollAtEnd
          maintainScrollAtEnd
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="on-drag"
          alwaysBounceVertical
          contentInsetAdjustmentBehavior="automatic"
          contentContainerStyle={{ padding: 16 }}
          refreshControl={
            <RefreshControl
              refreshing={feed.refreshing}
              onRefresh={refresh}
              enabled={access?.canReadAgents === true}
            />
          }
          renderItem={({ item }) => (
            <GroupEntry
              entry={item}
              bots={bots}
              openThread={openThread}
              environmentId={environmentId}
              cwd={project?.workspaceRoot ?? null}
            />
          )}
          ListEmptyComponent={
            unavailable || feed.error ? null : feed.unsupported ? (
              <Text className="text-center text-base text-foreground-muted">{gt`This computer runs an older Up.computer that can't show the group's conversation. Update it, or read the replies in the President Bot's chat.`}</Text>
            ) : feed.entries ? (
              <Text className="text-center text-base text-foreground-muted">
                {president && canManage
                  ? gt`Nothing here yet. Tell ${{ bot: president.agent.name }} what the group should do.`
                  : gt`No group messages yet.`}
              </Text>
            ) : (
              <AppActivityIndicator
                className="my-8"
                colorClassName="accent-icon"
                accessibilityLabel={gt`Loading messages`}
              />
            )
          }
        />
        <View
          className="gap-2 border-t border-border-subtle px-4 pt-3"
          style={{ paddingBottom: Math.max(12, insets.bottom) }}
        >
          {unavailable || error || feed.error || list.error ? (
            <Text selectable accessibilityRole="alert" className="text-sm text-danger-foreground">
              {unavailable ?? error ?? feed.error ?? list.error}
            </Text>
          ) : null}
          {(feed.error || list.error) && !unavailable ? (
            <Button tone="text" label={gt`Retry`} onPress={refresh} />
          ) : null}
          {!canManage ? null : !president ? (
            <ListSection>
              <BotMenuRow
                title={gt`Choose a President Bot`}
                description={
                  members.length
                    ? gt`The President Bot receives your brief and can ask group members for help.`
                    : gt`Edit the group to add active bots first.`
                }
                value={gt`None`}
                selected=""
                disabled={!editable || !members.length}
                options={members.map((bot) => ({ id: bot.agent.id, title: bot.agent.name }))}
                onSelect={choosePresident}
              />
            </ListSection>
          ) : (
            <View className="flex-row items-end gap-2">
              <TextInput
                multiline
                editable={editable}
                accessibilityLabel={gt`Message ${{ bot: president.agent.name }}`}
                placeholder={gt`Tell ${{ bot: president.agent.name }} what the group should do`}
                placeholderTextColorClassName="accent-foreground-muted"
                maxLength={8000}
                value={draft}
                onChangeText={setDraft}
                className="min-h-12 max-h-32 min-w-0 flex-1 rounded-3xl bg-grouped-card px-4 py-3 text-base text-foreground"
              />
              <Button
                label={gt({ context: "button that sends a message" })`Send`}
                tone="primary"
                loading={busy}
                disabled={!editable || !draft.trim()}
                onPress={send}
              />
            </View>
          )}
        </View>
      </ScreenContent>
    </KeyboardAvoidingView>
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
  const kind = {
    brief: gt({ context: "group assignment" })`Brief`,
    message: gt`Message`,
    reply: gt({ context: "a bot's response" })`Reply`,
  }[entry.kind];
  const { status, output, chatThreadId } = groupEntryContent(entry, props.environmentId, props.cwd);
  const statusLabel = {
    queued: gt`Queued`,
    working: gt`Working`,
    "needs-input": gt`Needs input`,
    done: gt`Done`,
    failed: gt`Failed`,
  }[status];
  return (
    <View className="mb-3 gap-2 rounded-[20px] bg-grouped-card p-4">
      <View className="flex-row items-center gap-2">
        {entry.senderId ? (
          <BotCharacter id={entry.senderId} appearance={sender?.appearance} size={24} />
        ) : null}
        <Text className="flex-1 text-base font-t3-medium text-foreground">
          {gt`${{ sender: name(entry.senderId) }} to ${{ recipient: name(entry.recipientId) }}`}
        </Text>
      </View>
      <TaskMarkdown {...output} />
      <Text className="text-sm text-foreground-muted">
        {kind}
        {" · "}
        <Text className={status === "failed" ? "text-danger-foreground" : "text-foreground-muted"}>
          {statusLabel}
        </Text>
        {" · "}
        <RelativeTime timestamp={entry.createdAt} />
      </Text>
      {chatThreadId !== null ? (
        <Button
          label={gt`Open chat`}
          accessibilityLabel={gt`Open chat with ${{ name: name(entry.recipientId) }}`}
          onPress={() => props.openThread(chatThreadId)}
        />
      ) : null}
    </View>
  );
}
