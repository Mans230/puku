import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { EnvironmentId, type ProjectId } from "@t3tools/contracts";
import type { Bot, BotGroup, BotMessageResult, TaskAgentId } from "@t3tools/tasks-contracts/v1";
import { useGT } from "gt-react-native";
import { useRef, useState } from "react";
import { Keyboard, Pressable, View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { FitSheet } from "../../components/ui/FitSheet";
import { ListRow } from "../../components/ui/ListRow";
import { ListSection } from "../../components/ui/ListSection";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { useHardwareBack } from "../../lib/backHandler";
import { useProjects } from "../../state/entities";
import { useWorkspaceState } from "../../state/workspace";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { readTasksClient, useTasksAccess } from "../tasks/tasksRpc";
import { BotGroupEditor, BotMessageForm } from "./BotGroupForms";
import { BotMenuRow } from "./BotMenuRow";
import { projectBots, type GroupChatForm } from "./botGroups";
import { botLists } from "./botsData";
import { useBotGroups } from "./useBotGroups";

type BotGroupsParams = {
  readonly environmentId: string;
  readonly projectId?: string;
  readonly messageFrom?: { readonly senderId: TaskAgentId; readonly projectId: ProjectId };
  readonly fromChat?: GroupChatForm;
};

type Form =
  | { kind: "edit"; projectId: ProjectId; group?: BotGroup }
  | { kind: "message"; projectId: ProjectId; group?: BotGroup; senderId?: TaskAgentId }
  | { kind: "coordinate"; projectId: ProjectId; group: BotGroup };

const errorMessage = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

export function BotGroupsScreen({ route }: StaticScreenProps<BotGroupsParams>) {
  return (
    <BotGroups
      key={JSON.stringify([route.params.environmentId, route.params.messageFrom?.senderId])}
      {...route.params}
    />
  );
}

function BotGroups(props: BotGroupsParams) {
  const gt = useGT();
  const navigation = useNavigation();
  const selectDetail = useSelectWorkspaceDetail();
  const environmentId = EnvironmentId.make(props.environmentId);
  const environment = useWorkspaceState().environments.find(
    (entry) => entry.environmentId === environmentId,
  );
  const connected = environment?.connectionState === "connected";
  const access = useTasksAccess(connected ? environmentId : null);
  const readable = access?.canReadAgents === true;
  const { section, groups, error: loadError, refresh } = useBotGroups(environmentId, readable);
  const loaded = section?.state === "ready" && !section.saved;
  const bots = loaded ? section.bots : [];
  const client = readTasksClient(environmentId).bots;
  const [form, setForm] = useState<Form | null>(() => {
    if (props.fromChat) return { ...props.fromChat, projectId: props.fromChat.group.projectId };
    return props.messageFrom ? { kind: "message", ...props.messageFrom } : null;
  });
  const latest =
    form?.group && groups
      ? (groups.find((entry) => entry.id === form.group?.id) ?? null)
      : undefined;
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const [chosen, setChosen] = useState(props.projectId);
  const projects = useProjects().filter((project) => project.environmentId === environmentId);
  const initialProject = projects.find((project) => project.id === props.projectId);
  const projectIds = [
    ...new Set([
      ...(initialProject ? [initialProject.id] : []),
      ...projectBots(bots).map((bot) => bot.projectId),
      ...(groups ?? []).map((group) => group.projectId),
    ]),
  ];
  const projectId = form?.projectId ?? projectIds.find((id) => id === chosen) ?? projectIds[0];
  const projectName = (id: ProjectId) => projects.find((project) => project.id === id)?.title ?? id;
  const canWrite = loaded && access?.canMutateAgents === true;
  const close = () => {
    if (inFlight.current) return;
    if (!form || props.messageFrom || props.fromChat) navigation.goBack();
    else {
      Keyboard.dismiss();
      setError(null);
      setForm(null);
    }
  };
  useHardwareBack(form !== null || busy, () => {
    close();
    return true;
  });

  const submit = async (write: () => Promise<BotMessageResult | "deleted" | void>) => {
    if (!canWrite || inFlight.current) return;
    inFlight.current = true;
    Keyboard.dismiss();
    setBusy(true);
    setError(null);
    const result = await write().catch((cause: unknown) => {
      if (form?.kind === "edit") {
        refresh();
        setError(
          gt`Couldn't update the group. Your edits are still here. ${{ reason: errorMessage(cause) }}`,
        );
      } else setError(errorMessage(cause));
      return null;
    });
    inFlight.current = false;
    setBusy(false);
    if (result === null || !navigation.isFocused()) return;
    if (result && result !== "deleted") {
      if (props.fromChat) navigation.dispatch(StackActions.pop(3));
      else navigation.goBack();
      selectDetail({ name: "Thread", params: { environmentId, threadId: result.threadId } });
    } else if (props.fromChat) {
      navigation.dispatch(StackActions.pop(result === "deleted" ? 2 : 1));
    } else {
      setForm(null);
      refresh();
    }
  };

  const title = !form
    ? gt`Bot groups & messages`
    : form.kind === "edit"
      ? form.group
        ? gt`Edit group`
        : gt`New group`
      : form.kind === "coordinate"
        ? gt`Work together`
        : gt`Bot-to-bot message`;
  const unavailable = !connected
    ? gt`Reconnect to this computer to change its bots.`
    : access?.availability === "unavailable" || (readable && !access.canMutateAgents)
      ? gt`This computer doesn't let this device change bots.`
      : null;
  const retry = () => {
    botLists.refreshShown();
    refresh();
  };
  return (
    <FitSheet
      key={form?.kind ?? "groups"}
      avoidsKeyboard
      keyboardShouldPersistTaps="handled"
      contentContainerClassName="gap-4 px-4 pt-3"
      header={
        <SheetHeader
          title={title}
          subtitle={[
            environment?.environmentLabel,
            projectId && (form || projectIds.length === 1) && projectName(projectId),
          ]
            .filter(Boolean)
            .join(" · ")}
          onClose={close}
          dismissDisabled={busy}
          accessibilityLabel={form ? gt`Cancel` : gt`Close`}
        />
      }
    >
      {unavailable ? <Text className="text-sm text-foreground-muted">{unavailable}</Text> : null}
      {form ? (
        <View className="gap-4" pointerEvents={busy ? "none" : "auto"}>
          {form.kind === "edit" ? (
            <BotGroupEditor
              bots={bots}
              projectId={form.projectId}
              group={form.group}
              latest={latest}
              onReviewed={() => setError(null)}
              disabled={!canWrite}
              busy={busy}
              onSave={(input) =>
                void submit(async () => {
                  await client.saveGroup(input);
                })
              }
              onDelete={(id) =>
                void submit(async () => {
                  await client.removeGroup({ id });
                  return "deleted" as const;
                })
              }
            />
          ) : (
            <BotMessageForm
              bots={projectBots(bots, form.projectId, latest ?? form.group)}
              group={latest ?? form.group}
              senderId={form.kind === "message" ? form.senderId : undefined}
              coordinate={form.kind === "coordinate"}
              disabled={!canWrite || latest === null}
              busy={busy}
              onSend={(send) => void submit(() => send(client))}
            />
          )}
          {loadError && form.group ? <Button label={gt`Retry`} onPress={retry} /> : null}
          {error || (loadError && form.group) || (latest === null && form.kind !== "edit") ? (
            <Text selectable accessibilityRole="alert" className="text-sm text-danger-foreground">
              {error ?? loadError ?? gt`This group was deleted. Your edits are still here.`}
            </Text>
          ) : null}
        </View>
      ) : !connected || access?.availability === "unavailable" ? null : loadError ||
        (readable && (!section || (!loaded && botLists.read(environmentId).failed))) ? (
        <>
          <Text selectable accessibilityRole="alert" className="text-sm text-danger-foreground">
            {loadError ??
              gt`Bots didn't load on ${{ computer: environment?.environmentLabel ?? gt`this computer` }}`}
          </Text>
          <Button label={gt`Retry`} onPress={retry} />
        </>
      ) : !loaded || !groups ? (
        <AppActivityIndicator
          className="my-8"
          colorClassName="accent-icon"
          accessibilityLabel={gt`Loading bots…`}
        />
      ) : projectId ? (
        <>
          {projectIds.length > 1 ? (
            <ListSection>
              <BotMenuRow
                title={gt`Project`}
                value={projectName(projectId)}
                selected={projectId}
                options={projectIds.map((id) => ({ id, title: projectName(id) }))}
                onSelect={setChosen}
              />
            </ListSection>
          ) : null}
          <GroupList
            projectId={projectId}
            bots={projectBots(bots, projectId)}
            supportsChat={bots.length === 0 || bots.some((bot) => bot.intro !== undefined)}
            groups={groups.filter((group) => group.projectId === projectId)}
            disabled={!canWrite}
            onOpenChat={(group) => navigation.navigate("BotGroupChat", { environmentId, group })}
            open={setForm}
          />
          <Button label={gt`Refresh`} tone="text" onPress={retry} />
        </>
      ) : (
        <Text className="text-base text-foreground-muted">{gt`No bots yet`}</Text>
      )}
    </FitSheet>
  );
}

function GroupList(props: {
  readonly projectId: ProjectId;
  readonly bots: readonly Bot[];
  readonly groups: readonly BotGroup[];
  readonly disabled: boolean;
  readonly onOpenChat: (group: BotGroup) => void;
  readonly supportsChat: boolean;
  readonly open: (form: Form) => void;
}) {
  const gt = useGT();
  const { projectId, bots, groups, disabled, open, supportsChat } = props;
  return (
    <>
      <ListSection>
        <ListRow
          icon="up.messages"
          label={gt`Bot-to-bot message`}
          {...(bots.length < 2
            ? { description: gt`Choose a project with at least two active bots.` }
            : {})}
          disabled={disabled || bots.length < 2}
          onPress={() => open({ kind: "message", projectId })}
        />
        <ListRow
          icon="up.plus"
          label={gt`New group`}
          disabled={disabled || bots.length === 0}
          onPress={() => open({ kind: "edit", projectId })}
        />
      </ListSection>
      {groups.map((group) => {
        const members = projectBots(bots, projectId, group);
        const president = members.find((bot) => bot.agent.id === group.presidentId);
        const openGroup = () => {
          if (supportsChat) props.onOpenChat(group);
          else open({ kind: president ? "coordinate" : "edit", projectId, group });
        };
        return (
          <ListSection key={group.id}>
            <Pressable
              accessibilityRole="button"
              disabled={!supportsChat && disabled}
              onPress={openGroup}
              className="gap-1 px-4 pt-4 pb-2 active:bg-subtle"
            >
              <Text className="text-lg font-t3-bold text-foreground">{group.name}</Text>
              {group.description ? (
                <Text className="text-sm text-foreground-muted" numberOfLines={3}>
                  {group.description}
                </Text>
              ) : null}
              <Text className="text-sm text-foreground">
                {members.length ? members.map((bot) => bot.agent.name).join(", ") : gt`No bots yet`}
              </Text>
            </Pressable>
            <ListRow
              icon="up.star"
              label={gt`Work together`}
              description={
                president
                  ? gt`President Bot: ${{ name: president.agent.name }}`
                  : gt`Edit the group to assign a President Bot.`
              }
              disabled={!supportsChat && disabled}
              onPress={openGroup}
            />
            {members.length > 1 ? (
              <ListRow
                icon="up.messages"
                label={gt`Bot-to-bot message`}
                disabled={disabled}
                onPress={() => open({ kind: "message", projectId, group })}
              />
            ) : null}
            <ListRow
              icon="up.edit"
              label={gt`Edit group`}
              disabled={disabled}
              onPress={() => open({ kind: "edit", projectId, group })}
            />
          </ListSection>
        );
      })}
    </>
  );
}
