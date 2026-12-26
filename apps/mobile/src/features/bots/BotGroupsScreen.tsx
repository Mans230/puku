import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { EnvironmentId, type ProjectId } from "@t3tools/contracts";
import type { Bot, BotGroup, BotMessageResult } from "@t3tools/tasks-contracts/v1";
import { useGT } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { Keyboard, View } from "react-native";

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
import { projectBots } from "./botGroups";
import { botLists, useBotSections } from "./botsData";

type BotGroupsParams = { readonly environmentId: string; readonly projectId?: string };

type Form =
  | { kind: "edit"; projectId: ProjectId; group?: BotGroup }
  | { kind: "message"; projectId: ProjectId; group?: BotGroup }
  | { kind: "coordinate"; projectId: ProjectId; group: BotGroup };

const errorMessage = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

export function BotGroupsScreen({ route }: StaticScreenProps<BotGroupsParams>) {
  return <BotGroups key={route.params.environmentId} {...route.params} />;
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
  const section = useBotSections([environmentId])[0];
  const loaded = section?.state === "ready" && !section.saved;
  const bots = loaded ? section.bots : [];
  const client = readTasksClient(environmentId).bots;
  const [load, setLoad] = useState<{
    version: number;
    groups?: readonly BotGroup[];
    error?: string;
  } | null>(null);
  const [refresh, setRefresh] = useState(0);
  const groups = load?.version === refresh ? load.groups : undefined;
  const loadError = load?.version === refresh ? load.error : undefined;
  const [form, setForm] = useState<Form | null>(null);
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
    if (!form) navigation.goBack();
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

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- read the computer's groups on open, reconnect and after writes
  useEffect(() => {
    if (!readable) return;
    let cancelled = false;
    void client.groups({}).then(
      (result) => {
        if (!cancelled) setLoad({ version: refresh, groups: result });
      },
      (cause: unknown) => {
        if (!cancelled) setLoad({ version: refresh, error: errorMessage(cause) });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [client, readable, refresh]);

  const submit = async (write: () => Promise<BotMessageResult | void>) => {
    if (!canWrite || inFlight.current) return;
    inFlight.current = true;
    Keyboard.dismiss();
    setBusy(true);
    setError(null);
    const result = await write().catch((cause: unknown) => {
      setError(errorMessage(cause));
      return null;
    });
    inFlight.current = false;
    setBusy(false);
    if (result === null || !navigation.isFocused()) return;
    if (result) {
      navigation.goBack();
      selectDetail({ name: "Thread", params: { environmentId, threadId: result.threadId } });
    } else {
      setForm(null);
      setRefresh((value) => value + 1);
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
    setRefresh((value) => value + 1);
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
              bots={projectBots(bots, form.projectId)}
              projectId={form.projectId}
              group={form.group}
              disabled={!canWrite}
              busy={busy}
              onSave={(input) =>
                void submit(async () => {
                  await client.saveGroup(input);
                })
              }
              onDelete={(id) => void submit(() => client.removeGroup({ id }))}
            />
          ) : (
            <BotMessageForm
              bots={projectBots(bots, form.projectId, form.group)}
              group={form.group}
              coordinate={form.kind === "coordinate"}
              disabled={!canWrite}
              busy={busy}
              onSend={(send) => void submit(() => send(client))}
            />
          )}
          {error ? (
            <Text selectable accessibilityRole="alert" className="text-sm text-danger-foreground">
              {error}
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
            groups={groups.filter((group) => group.projectId === projectId)}
            disabled={!canWrite}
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
  readonly open: (form: Form) => void;
}) {
  const gt = useGT();
  const { projectId, bots, groups, disabled, open } = props;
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
        return (
          <ListSection key={group.id}>
            <View className="gap-1 px-4 pt-4 pb-2">
              <Text accessibilityRole="header" className="text-lg font-t3-bold text-foreground">
                {group.name}
              </Text>
              {group.description ? (
                <Text className="text-sm text-foreground-muted" numberOfLines={3}>
                  {group.description}
                </Text>
              ) : null}
              <Text className="text-sm text-foreground">
                {members.length ? members.map((bot) => bot.agent.name).join(", ") : gt`No bots yet`}
              </Text>
            </View>
            <ListRow
              icon="up.star"
              label={gt`Work together`}
              description={
                president
                  ? gt`President Bot: ${{ name: president.agent.name }}`
                  : gt`Edit the group to assign a President Bot.`
              }
              disabled={disabled || !president}
              onPress={() => open({ kind: "coordinate", projectId, group })}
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
