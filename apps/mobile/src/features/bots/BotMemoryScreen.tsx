import type { StaticScreenProps } from "@react-navigation/native";
import { EnvironmentId } from "@t3tools/contracts";
import { isUnknownMethodError } from "@t3tools/tasks-client/rpc";
import { TaskAgentId, type BotMemory, type BotMemoryInclusion } from "@t3tools/tasks-contracts/v1";
import { useGT } from "gt-react-native";
import { useCallback, useEffect, useRef, useState } from "react";
import { Pressable, View } from "react-native";

import { RelativeTime } from "../../components/RelativeTime";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { EmptyState } from "../../components/ui/EmptyState";
import { Menu } from "../../components/ui/Menu";
import { UpIcon } from "../../components/up-icons/UpIcon";
import { useWorkspaceState } from "../../state/workspace";
import { PullRequestSheetContent } from "../pull-requests/PullRequestSheetContent";
import { readTasksClient, useTasksAccess } from "../tasks/tasksRpc";
import { readShownBots } from "./botsData";
import { applyBotMemoryChange, loadBotMemory, type BotMemoryPage } from "./botState";

export type BotMemoryParams = {
  readonly environmentId: string;
  readonly agentId: string;
  readonly name: string;
};

type MemoryLoad =
  | { readonly state: "loading" }
  | ({ readonly state: "ready" } & BotMemoryPage)
  | { readonly state: "error"; readonly error: string };

export function BotMemoryScreen({ route }: StaticScreenProps<BotMemoryParams>) {
  return (
    <Memory
      key={JSON.stringify([route.params.environmentId, route.params.agentId])}
      {...route.params}
    />
  );
}

function Memory(props: BotMemoryParams) {
  const gt = useGT();
  const environmentId = EnvironmentId.make(props.environmentId);
  const agentId = TaskAgentId.make(props.agentId);
  const { environments } = useWorkspaceState();
  const environment = environments.find((entry) => entry.environmentId === environmentId);
  const connected = environment?.connectionState === "connected";
  const access = useTasksAccess(connected ? environmentId : null);
  const readable = access?.canReadAgents === true;
  const [load, setLoad] = useState<MemoryLoad>({ state: "loading" });
  const request = useRef(0);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const [error, setError] = useState<{ id: string; message: string } | null>(null);
  const client = readTasksClient(environmentId).bots;
  const bot = readShownBots(environmentId)?.find((entry) => entry.agent.id === agentId);
  const refresh = useCallback(() => {
    if (!readable) return;
    const current = ++request.current;
    loadBotMemory(client, agentId)
      .then(
        (page): MemoryLoad => ({ state: "ready", ...page }),
        (cause: unknown): MemoryLoad => ({
          state: "error",
          error: cause instanceof Error ? cause.message : String(cause),
        }),
      )
      .then((next) => {
        if (current === request.current) setLoad(next);
      });
  }, [readable, client, agentId]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the bot's memory from its computer once access allows it
  useEffect(() => {
    refresh();
    return () => {
      request.current++;
    };
  }, [refresh]);

  const change = async (id: string, inclusion?: BotMemoryInclusion) => {
    if (!access?.canMutateAgents || inFlight.current) return;
    request.current++;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    const send = () =>
      inclusion
        ? client.setMemoryInclusion({ agentId, id, inclusion })
        : client.restoreMemory({ agentId, id });
    try {
      const saved = await send();
      setLoad((current) =>
        current.state === "ready"
          ? { state: "ready", ...applyBotMemoryChange(current, saved) }
          : current,
      );
    } catch (cause) {
      if (isUnknownMethodError(cause)) {
        setLoad((current) =>
          current.state === "ready" ? { ...current, archived: null } : current,
        );
      } else {
        setError({ id, message: cause instanceof Error ? cause.message : String(cause) });
      }
    }
    inFlight.current = false;
    setBusy(false);
  };
  const inclusionLabels = { essential: gt`Always included`, searchable: gt`Found when needed` };
  const row = (entry: BotMemory, archived: boolean) => (
    <View key={entry.id} className="gap-1 rounded-[20px] bg-grouped-card px-4 py-3">
      <Text selectable className="text-base leading-6 text-foreground">
        {entry.text}
      </Text>
      <Text className="text-xs text-foreground-muted">
        {entry.owner === "user"
          ? gt({ context: "who wrote a bot memory entry" })`Saved by you`
          : entry.source === "memory-review"
            ? gt`Saved from a chat review`
            : gt`Saved by ${{ name: props.name }}`}
        {" · "}
        <RelativeTime timestamp={entry.updatedAt} />
      </Text>
      {access?.canMutateAgents && load.state === "ready" && load.archived !== null ? (
        archived ? (
          <Button
            tone="text"
            label={gt`Restore`}
            accessibilityHint={entry.text}
            disabled={busy}
            onPress={() => void change(entry.id)}
          />
        ) : entry.inclusion ? (
          <Menu
            title={gt`Memory`}
            actions={(["essential", "searchable"] as const).map((id) => ({
              id,
              title: inclusionLabels[id],
              state: entry.inclusion === id ? "on" : "off",
            }))}
            onPressAction={({ nativeEvent: { event } }) => {
              if ((event === "essential" || event === "searchable") && event !== entry.inclusion)
                void change(entry.id, event);
            }}
          >
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={inclusionLabels[entry.inclusion]}
              accessibilityHint={entry.text}
              disabled={busy}
              className="min-h-12 flex-row items-center gap-2 self-start active:opacity-60 disabled:opacity-45"
            >
              <Text className="shrink text-base text-primary-text">
                {inclusionLabels[entry.inclusion]}
              </Text>
              <UpIcon name="chevrons-up-down" size={16} tintColorClassName="accent-chevron" />
            </Pressable>
          </Menu>
        ) : null
      ) : null}
      {error?.id === entry.id ? (
        <Text selectable accessibilityRole="alert" className="text-sm text-danger-foreground">
          {error.message}
        </Text>
      ) : null}
    </View>
  );

  return (
    <PullRequestSheetContent
      title={gt`${{ name: props.name }}'s memory`}
      subtitle={environment?.environmentLabel ?? ""}
      busy={busy}
    >
      {bot?.memoryMode === "agent" ? (
        <Text className="text-sm text-foreground-muted">
          {gt`${{ name: props.name }}'s agent keeps its own memory, so new facts aren't saved here. These entries stay for a switch back.`}
        </Text>
      ) : null}
      {!connected ? (
        <EmptyState
          title={gt`Computer offline`}
          detail={gt`Reconnect to see this bot's memory.`}
          variant="plain"
        />
      ) : load.state === "loading" ? (
        <AppActivityIndicator
          className="my-8"
          colorClassName="accent-icon"
          accessibilityLabel={gt`Loading memory`}
        />
      ) : load.state === "error" ? (
        <>
          <EmptyState title={gt`Couldn't load this memory`} detail={load.error} variant="plain" />
          <Button label={gt`Retry`} onPress={refresh} />
        </>
      ) : load.entries.length === 0 && !load.archived?.length ? (
        // An agent that keeps its own memory saves nothing here; the note above says so.
        bot?.memoryMode === "agent" ? null : (
          <EmptyState
            title={gt`Nothing remembered yet`}
            detail={gt`${{ name: props.name }} saves what it learns from your chats here.`}
            variant="plain"
          />
        )
      ) : (
        <View className="gap-2">
          {load.entries.map((entry) => row(entry, false))}
          {load.archived?.length ? (
            <>
              <Text
                accessibilityRole="header"
                className="mt-3 text-lg font-t3-bold text-foreground"
              >{gt`Archived facts`}</Text>
              {load.archived.map((entry) => row(entry, true))}
            </>
          ) : null}
        </View>
      )}
    </PullRequestSheetContent>
  );
}
