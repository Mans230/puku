import { sharedCopy } from "@t3tools/tasks-client/sharedMemory/sharedMemorySettings";
import { saveSharedMemory } from "../sharedMemory/sharedMemoryData";
import type { StaticScreenProps } from "@react-navigation/native";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId } from "@t3tools/contracts";
import { isUnknownMethodError } from "@t3tools/tasks-client/rpc";
import {
  BOT_MEMORY_CONTEXT_BUDGET,
  botMemoryContext,
  TaskAgentId,
  TaskError,
  type BotMemory,
  type BotMemoryInclusion,
} from "@t3tools/tasks-contracts/v1";
import * as Schema from "effect/Schema";
import { n as gtN, part, plural, useGT } from "gt-react-native";
import { useCallback, useEffect, useRef, useState } from "react";
import { Pressable, View } from "react-native";

import { RelativeTime } from "../../components/RelativeTime";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { Button } from "../../components/ui/Button";
import { EmptyState } from "../../components/ui/EmptyState";
import { Menu } from "../../components/ui/Menu";
import { Progress } from "../../components/ui/Progress";
import { UpIcon } from "../../components/up-icons/UpIcon";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { useThreadShell } from "../../state/entities";
import { useWorkspaceEnvironments } from "../../state/workspace";
import { PullRequestSheetContent } from "../pull-requests/PullRequestSheetContent";
import { readTasksClient, useTasksAccess } from "../tasks/tasksRpc";
import { useBotSections } from "./botsData";
import {
  applyBotMemoryChange,
  changeBotFact,
  loadBotMemory,
  reviewedBotFact,
  sameBotFact,
  type BotMemoryPage,
} from "./botState";

const isTaskError = Schema.is(TaskError);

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
  const environments = useWorkspaceEnvironments();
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
  const section = useBotSections([environmentId])[0];
  const bot =
    section?.state === "ready"
      ? section.bots.find((entry) => entry.agent.id === agentId)
      : undefined;
  const missing = section?.state === "ready" && !section.saved && !bot;
  const thread = useThreadShell(bot ? scopeThreadRef(environmentId, bot.threadId) : null);
  const name = bot?.agent.name ?? props.name;
  const [draft, setDraft] = useState<{ original: BotMemory; text: string } | null>(null);
  const canWrite = access?.canMutateAgents === true && !missing && !busy;
  const unsupported = gt`This app needs a newer version of ${{ product: "Puku" }} on this machine.`;
  const refresh = useCallback(() => {
    if (!readable) return;
    const current = ++request.current;
    return loadBotMemory(client, agentId)
      .then(
        (page): MemoryLoad => ({ state: "ready", ...page }),
        (cause: unknown): MemoryLoad => ({
          state: "error",
          error: isUnknownMethodError(cause)
            ? unsupported
            : cause instanceof Error
              ? cause.message
              : String(cause),
        }),
      )
      .then((next) => {
        if (current === request.current) setLoad(next);
      });
  }, [readable, client, agentId, unsupported]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the bot's memory from its computer once access allows it
  useEffect(() => {
    void refresh();
    return () => {
      request.current++;
    };
  }, [
    refresh,
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- Run changes refresh facts the bot saved while this page stays open.
    thread?.latestRun?.runId,
    thread?.latestRun?.status,
  ]);

  const change = async (id: string, run: () => Promise<void>) => {
    if (!canWrite || inFlight.current) return;
    const started = ++request.current;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    try {
      await run();
      // A run that ended meanwhile may have read the facts from before this change.
      if (request.current !== started) await refresh();
    } catch (cause) {
      if (isTaskError(cause) && cause.code === "bot_memory_conflict") {
        // The draft stays mounted so the person can compare and explicitly overwrite.
        await refresh();
        if (!draft) Dialog.alert(gt`This memory changed or was removed. Check the latest version.`);
      } else {
        setError({
          id,
          message: isUnknownMethodError(cause)
            ? unsupported
            : cause instanceof Error
              ? cause.message
              : String(cause),
        });
      }
    }
    inFlight.current = false;
    setBusy(false);
  };
  const update = (entry: BotMemory, inclusion?: BotMemoryInclusion) =>
    change(entry.id, async () => {
      const saved = inclusion
        ? await client.setMemoryInclusion({ ...reviewedBotFact(entry), inclusion })
        : await client.restoreMemory({ agentId, id: entry.id });
      setLoad((current) =>
        current.state === "ready"
          ? { state: "ready", ...applyBotMemoryChange(current, saved) }
          : current,
      );
    });
  const write = (original: BotMemory, text: string | null) =>
    change(original.id, async () => {
      const result = await changeBotFact(client, original, text);
      setLoad((current) =>
        current.state === "ready" ? { ...current, entries: result.entries } : current,
      );
      if (!result.conflict) setDraft(null);
      else if (text === null)
        Dialog.alert(gt`This memory changed or was removed. Check the latest version.`);
    });
  const confirmDelete = (entry: BotMemory) => {
    const text = entry.text.length > 200 ? `${entry.text.slice(0, 199)}…` : entry.text;
    void Dialog.confirm({
      title: gt`Delete this memory?`,
      message: text,
      confirmText: gt`Delete`,
      destructive: true,
      onConfirm: () => void write(entry, null),
    });
  };
  const latest =
    load.state === "ready"
      ? load.entries.find((entry) => entry.id === draft?.original.id)
      : undefined;
  const conflict = draft && latest && !sameBotFact(latest, draft.original);
  const editor = draft ? (
    <View key={draft.original.id} className="gap-2 rounded-[20px] bg-grouped-card px-4 py-3">
      {conflict ? (
        <>
          <Text
            accessibilityRole="alert"
            className="text-sm text-foreground-muted"
          >{gt`This memory changed. Compare the saved text with your edit.`}</Text>
          <Text className="text-xs font-medium text-foreground-muted">{gt`Saved`}</Text>
          <Text selectable className="text-base text-foreground">
            {latest.text}
          </Text>
          <Text className="text-xs font-medium text-foreground-muted">{gt`Draft`}</Text>
        </>
      ) : !latest && load.state === "ready" && !missing ? (
        <Text
          accessibilityRole="alert"
          className="text-sm text-danger-foreground"
        >{gt`This memory is no longer available.`}</Text>
      ) : null}
      <TextInput
        autoFocus
        multiline
        maxLength={2000}
        editable={!busy}
        accessibilityLabel={gt`Memory text`}
        value={draft.text}
        onChangeText={(text) => setDraft({ ...draft, text })}
        className="min-h-24 max-h-64 rounded-xl bg-subtle p-3 text-base text-foreground"
        style={{ textAlignVertical: "top" }}
      />
      {error?.id === draft.original.id ? (
        <Text selectable accessibilityRole="alert" className="text-sm text-danger-foreground">
          {error.message}
        </Text>
      ) : null}
      <View className="flex-row flex-wrap gap-2">
        <Button
          tone="primary"
          label={conflict ? gt`Overwrite` : gt`Save`}
          disabled={!canWrite || !latest || !draft.text.trim() || draft.text.trim() === latest.text}
          onPress={() => {
            if (latest) void write(latest, draft.text);
          }}
        />
        <Button
          label={gt`Cancel`}
          disabled={busy}
          onPress={() => {
            setError(null);
            setDraft(null);
          }}
        />
      </View>
    </View>
  ) : null;
  // The same selection the server makes for the bot's chat, so the marks match its context.
  const context =
    load.state === "ready" && bot?.memoryMode !== "agent" ? botMemoryContext(load.entries) : null;
  const inContext = new Set(context?.selected.map((entry) => entry.id));
  const inclusionLabels = { essential: gt`Always included`, searchable: gt`Found when needed` };
  const row = (entry: BotMemory, archived: boolean) =>
    !archived && entry.id === draft?.original.id ? (
      editor
    ) : (
      <View key={entry.id} className="gap-1 rounded-[20px] bg-grouped-card px-4 py-3">
        <Text
          selectable
          className={
            inContext.has(entry.id)
              ? "text-base leading-6 text-foreground"
              : "text-base leading-6 text-foreground-muted"
          }
        >
          {entry.text}
        </Text>
        <Text className="text-xs text-foreground-muted">
          {entry.owner === "user"
            ? gt({ context: "who wrote a bot memory entry" })`Saved by you`
            : entry.source === "memory-review"
              ? gt`Saved from a chat review`
              : gt`Saved by ${{ name }}`}
          {" · "}
          <RelativeTime timestamp={entry.updatedAt} />
        </Text>
        {access?.canMutateAgents && !archived ? (
          <View className="flex-row flex-wrap">
            <Button
              tone="text"
              label={gt`Edit`}
              accessibilityHint={entry.text}
              disabled={busy || draft !== null}
              onPress={() => {
                setError(null);
                setDraft({ original: entry, text: entry.text });
              }}
            />
            <Button
              tone="text"
              label={gt`Copy to Shared Memory`}
              accessibilityHint={entry.text}
              disabled={!canWrite || draft !== null}
              onPress={() => {
                const input = sharedCopy(entry);
                if (!input)
                  return Dialog.alert(
                    gt`Shorten this memory to 1,000 characters before sharing it.`,
                  );
                void Dialog.confirm({
                  title: gt`Share with all bots and projects on this computer?`,
                  message: entry.text,
                  confirmText: gt`Copy to Shared Memory`,
                  onConfirm: () =>
                    void change(entry.id, async () => {
                      const saved = await saveSharedMemory(
                        environmentId,
                        input,
                        gt`Could not save shared memory`,
                      );
                      if (saved) Dialog.alert(gt`Copied to Shared Memory`);
                    }),
                });
              }}
            />
            <Button
              tone="text"
              label={gt`Delete`}
              accessibilityHint={entry.text}
              disabled={busy || draft !== null}
              onPress={() => confirmDelete(entry)}
            />
          </View>
        ) : null}
        {access?.canMutateAgents && load.state === "ready" && load.archived !== null ? (
          archived ? (
            <Button
              tone="text"
              label={gt`Restore`}
              accessibilityHint={entry.text}
              disabled={busy || draft !== null}
              onPress={() => void update(entry)}
            />
          ) : entry.inclusion ? (
            <Menu
              title={gt`Memory`}
              actions={(["essential", "searchable"] as const).map((id) => ({
                id,
                title: inclusionLabels[id],
                attributes: { disabled: busy || draft !== null },
                state: entry.inclusion === id ? "on" : "off",
              }))}
              onPressAction={({ nativeEvent: { event } }) => {
                if (
                  !draft &&
                  (event === "essential" || event === "searchable") &&
                  event !== entry.inclusion
                )
                  void update(entry, event);
              }}
            >
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={inclusionLabels[entry.inclusion]}
                accessibilityHint={entry.text}
                disabled={busy || draft !== null}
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
      title={gt`${{ name }}'s memory`}
      subtitle={environment?.environmentLabel ?? ""}
      busy={busy}
    >
      {bot?.memoryMode === "agent" ? (
        <Text className="text-sm text-foreground-muted">
          {gt`${{ name }}'s agent keeps its own memory, so new facts aren't saved here. These entries stay for a switch back.`}
        </Text>
      ) : null}
      {!connected || !latest || missing || !readable ? editor : null}
      {!connected ? (
        <EmptyState
          title={gt`Computer offline`}
          detail={gt`Reconnect to see this bot's memory.`}
          variant="plain"
        />
      ) : missing ? (
        <Text
          accessibilityRole="alert"
          className="text-sm text-foreground-muted"
        >{gt`This bot no longer exists.`}</Text>
      ) : access?.availability === "unavailable" ? (
        <Text accessibilityRole="alert" className="text-sm text-foreground-muted">
          {unsupported}
        </Text>
      ) : !readable || load.state === "loading" ? (
        <AppActivityIndicator
          className="my-8"
          colorClassName="accent-icon"
          accessibilityLabel={gt`Loading memory`}
        />
      ) : load.state === "error" ? (
        <>
          <EmptyState title={gt`Couldn't load this memory`} detail={load.error} variant="plain" />
          <Button label={gt`Retry`} onPress={() => void refresh()} />
        </>
      ) : load.entries.length === 0 && !load.archived?.length ? (
        // An agent that keeps its own memory saves nothing here; the note above says so.
        draft || bot?.memoryMode === "agent" ? null : (
          <EmptyState
            title={gt`Nothing remembered yet`}
            detail={gt`${{ name }} saves what it learns from your chats here.`}
            variant="plain"
          />
        )
      ) : (
        <View className="gap-2">
          {context ? <ContextUsage context={context} /> : null}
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

/** How much of the bot's chat context its always included facts take. */
function ContextUsage({ context }: { readonly context: ReturnType<typeof botMemoryContext> }) {
  const gt = useGT();
  const format = new Intl.NumberFormat(useFormattingLocale());
  const essential = context.entries.filter((entry) => entry.inclusion !== "searchable").length;
  const outside = essential - context.selected.length;
  return (
    <View className="gap-2 rounded-[20px] bg-grouped-card px-4 py-3">
      <View className="flex-row flex-wrap items-center justify-between gap-x-3">
        <Text className="text-sm font-medium text-foreground">{gt`Chat context used`}</Text>
        <Text className="text-xs tabular-nums text-foreground-muted">
          {gt`${{ used: format.format(context.used) }} of ${{ budget: format.format(BOT_MEMORY_CONTEXT_BUDGET) }} characters`}
        </Text>
      </View>
      <Progress label={gt`Chat context used`} value={context.used / BOT_MEMORY_CONTEXT_BUDGET} />
      {essential > 0 ? (
        <Text className="text-xs text-foreground-muted">
          {outside > 0
            ? gt`${{ outside }} of ${plural({ count: essential }, { one: part`${gtN} always included fact`, other: part`${gtN} always included facts` })} ${plural({ outside }, { one: "doesn't fit the chat's context. The bot can still look it up.", other: "don't fit the chat's context. The bot can still look them up." })}`
            : gt`${plural({ count: essential }, { one: part`${gtN} always included fact fits.`, other: part`All ${gtN} always included facts fit.` })}`}
        </Text>
      ) : null}
    </View>
  );
}
