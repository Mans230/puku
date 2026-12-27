import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { EnvironmentId, type ProjectId, type ThreadId } from "@t3tools/contracts";
import type { BotGroup, BotGroupAction, BotGroupWriteInput } from "@t3tools/tasks-contracts/v1";
import { useGT } from "gt-react-native";
import { useRef, useState } from "react";
import { Keyboard } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { FitSheet } from "../../components/ui/FitSheet";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { useProjects } from "../../state/entities";
import { useWorkspaceEnvironments } from "../../state/workspace";
import { startOpeningDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { readTasksClient, useTasksAccess } from "../tasks/tasksRpc";
import { BotGroupEditor } from "./BotGroupForms";
import { projectBots } from "./botGroups";
import { botLists } from "./botsData";
import { rememberOpenedGroup, useBotGroups } from "./useBotGroups";

type BotGroupsParams = {
  readonly environmentId: string;
  readonly projectId?: string;
  readonly group?: BotGroup;
  readonly fromChat?: boolean;
};

export function BotGroupsScreen({ route }: StaticScreenProps<BotGroupsParams>) {
  return (
    <GroupInfo
      key={JSON.stringify([route.params.environmentId, route.params.group?.id])}
      {...route.params}
    />
  );
}

function GroupInfo(props: BotGroupsParams) {
  const gt = useGT();
  const navigation = useNavigation();
  const environmentId = EnvironmentId.make(props.environmentId);
  const connected = useWorkspaceEnvironments().some(
    (entry) => entry.environmentId === environmentId && entry.connectionState === "connected",
  );
  const access = useTasksAccess(connected ? environmentId : null);
  const {
    bots,
    botsLoaded,
    botsFailed,
    groups,
    error: groupError,
    refresh,
  } = useBotGroups(environmentId, access?.canReadAgents === true);
  const client = readTasksClient(environmentId).bots;
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const finished = useRef(false);
  const [chosen, setChosen] = useState(props.projectId);
  const projects = useProjects().filter((project) => project.environmentId === environmentId);
  const projectIds = [...new Set(projectBots(bots).map((bot) => bot.projectId))];
  const projectId =
    props.group?.projectId ?? projectIds.find((id) => id === chosen) ?? projectIds[0];
  const canWrite = botsLoaded && access?.canMutateAgents === true;
  const retry = () => {
    botLists.refreshEnvironment(environmentId);
    refresh();
  };
  const submit = (write: () => Promise<ThreadId | "deleted" | void>) => {
    if (!canWrite || inFlight.current) return;
    inFlight.current = true;
    finished.current = false;
    Keyboard.dismiss();
    setBusy(true);
    setError(null);
    return write()
      .then((result) => {
        refresh();
        if (!navigation.isFocused()) return;
        finished.current = true;
        if (result === "deleted") {
          navigation.dispatch(StackActions.pop(props.fromChat ? 2 : 1));
        } else if (result) {
          const params = { environmentId, threadId: result };
          startOpeningDetail({ name: "Thread", params });
          if (props.fromChat) navigation.dispatch(StackActions.pop());
          navigation.dispatch(StackActions.replace("Thread", params));
        } else navigation.goBack();
      })
      .catch((cause: unknown) => {
        refresh();
        const message = cause instanceof Error ? cause.message : String(cause);
        setError(message);
        if (navigation.isFocused()) Dialog.alert(props.group?.name ?? gt`New group`, message);
      })
      .finally(() => {
        inFlight.current = false;
        setBusy(false);
      });
  };
  const save = (input: BotGroupWriteInput) =>
    void submit(async () => {
      const saved = await client.saveGroup(input);
      if (input.expectedUpdatedAt === null) {
        // The write already succeeded. An interrupted open must not leave a second create behind.
        try {
          const threadId = await client.openGroup({ id: saved.id });
          rememberOpenedGroup(environmentId, saved, threadId);
          return threadId;
        } catch (cause) {
          Dialog.alert(gt`Group created`, cause instanceof Error ? cause.message : String(cause));
          return;
        }
      }
    });
  const action = (action: BotGroupAction) =>
    void submit(async () => {
      if (!props.group) return;
      const threadId = await client.openGroup({ id: props.group.id, action });
      rememberOpenedGroup(environmentId, props.group, threadId);
      if (action.type !== "compact") return threadId;
    });
  const unavailable = !connected
    ? gt`Computer offline`
    : access?.availability === "unavailable"
      ? gt`This computer doesn't let this device change bots.`
      : botsFailed
        ? gt`Couldn't load bots.`
        : groupError;
  if (!projectId)
    return (
      <FitSheet header={<SheetHeader title={gt`New group`} onClose={() => navigation.goBack()} />}>
        {unavailable ? (
          <>
            <Text className="text-sm text-foreground-muted">{unavailable}</Text>
            <Button label={gt`Retry`} onPress={retry} />
          </>
        ) : !botsLoaded ? (
          <AppActivityIndicator colorClassName="accent-icon" />
        ) : (
          <>
            <Text className="text-base text-foreground-muted">{gt`Create a bot in this project first.`}</Text>
            <Button
              label={gt`New bot`}
              onPress={() =>
                navigation.dispatch(StackActions.replace("BotSettings", { environmentId }))
              }
            />
          </>
        )}
      </FitSheet>
    );
  return (
    <BotGroupEditor
      environmentId={environmentId}
      projectId={projectId}
      projects={projectIds.map((id: ProjectId) => ({
        id,
        title: projects.find((project) => project.id === id)?.title ?? id,
      }))}
      onProject={setChosen}
      group={props.group}
      latest={
        props.group && groups
          ? (groups.find((entry) => entry.id === props.group?.id) ?? null)
          : undefined
      }
      bots={bots}
      busy={busy}
      disabled={!canWrite}
      error={error ?? unavailable ?? null}
      onRetry={retry}
      finished={() => finished.current}
      onReviewed={() => setError(null)}
      onSave={save}
      onAction={action}
      onDelete={(id) =>
        void submit(async () => {
          await client.removeGroup({ id });
          return "deleted" as const;
        })
      }
    />
  );
}
