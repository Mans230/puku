import { useBotSections } from "../bots/botsData";
import type { EnvironmentId } from "@t3tools/contracts";
import {
  editSharedMemoryDraft,
  filterSharedMemory,
  newSharedMemoryDraft,
  sharedMemoryProjectName,
  sharedMemorySaveInput,
  type SharedMemoryDraft,
  type SharedMemoryFilter,
} from "@t3tools/tasks-client/sharedMemory/sharedMemorySettings";
import {
  sharedMemoryHistoryKey,
  sharedMemoryView,
} from "@t3tools/tasks-client/sharedMemory/sharedMemoryStore";
import {
  SHARED_MEMORY_SLOTS,
  type SharedMemoryExtractNowResult,
  type SharedMemoryProfileItem,
  type SharedMemorySaveInput,
  type SharedMemorySlot,
  type SharedMemoryVersion,
} from "@t3tools/tasks-contracts/v1";
import { part, plural, useGT } from "gt-react-native";
import { useMemo, useState } from "react";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { EmptyState } from "../../components/ui/EmptyState";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { useProjects } from "../../state/entities";
import {
  LoadingSettings,
  SingleComputerSettings,
} from "../settings/components/SingleComputerSettings";
import { useSettingsEnvironmentMenu } from "../settings/components/SettingsEnvironmentFilterHeader";
import { SettingsScreen } from "../settings/components/SettingsScreen";
import { SettingsSection } from "../settings/components/SettingsSection";
import { SettingsSwitchRow } from "../settings/components/SettingsSwitchRow";
import { useTasksAccess } from "../tasks/tasksRpc";
import {
  extractSharedMemoryNow,
  forgetSharedMemory,
  loadSharedMemoryHistory,
  refreshSharedMemory,
  saveSharedMemory,
  setSharedMemoryLocked,
  updateSharedMemorySettings,
  useSharedMemory,
} from "./sharedMemoryData";
import { sharedMemoryHeading } from "./sharedMemoryHeading";

const formatShortDate = (iso: string) => {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleDateString(undefined, { month: "short", day: "numeric" });
};

/** What "Learn now" did, one sentence per outcome. */
function useLearningSummary() {
  const gt = useGT();
  return (result: SharedMemoryExtractNowResult): ReadonlyArray<string> => {
    const read = result.processedThreads;
    const changed = result.changesApplied;
    const unsupported = result.unsupportedThreads ?? 0;
    const unavailable = result.unavailableThreads ?? 0;
    const failed = result.failedThreads ?? 0;
    const lines: string[] = [];
    if (read > 0) {
      lines.push(
        gt`${plural({ count: read }, { one: part`Read ${{ count: read }} chat.`, other: part`Read ${{ count: read }} chats.` })}`,
        changed > 0
          ? gt`${plural({ count: changed }, { one: part`Updated ${{ count: changed }} memory.`, other: part`Updated ${{ count: changed }} memories.` })}`
          : gt`There was nothing new to remember.`,
      );
    }
    if (unsupported > 0)
      lines.push(
        gt`${plural({ count: unsupported }, { one: part`${{ count: unsupported }} chat uses a provider that Puku can't learn from yet.`, other: part`${{ count: unsupported }} chats use a provider that Puku can't learn from yet.` })}`,
      );
    if (unavailable > 0)
      lines.push(
        gt`${plural({ count: unavailable }, { one: part`${{ count: unavailable }} chat has to wait because its provider isn't available.`, other: part`${{ count: unavailable }} chats have to wait because their provider isn't available.` })}`,
      );
    if (failed > 0)
      lines.push(
        gt`${plural({ count: failed }, { one: part`Couldn't learn from ${{ count: failed }} chat. Puku will try again later.`, other: part`Couldn't learn from ${{ count: failed }} chats. Puku will try again later.` })}`,
      );
    return lines.length > 0 ? lines : [gt`There are no new chats to learn from.`];
  };
}

export function SettingsSharedMemoryRouteScreen() {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const environmentMenu = useSettingsEnvironmentMenu();
  return (
    <View className="flex-1 bg-screen">
      <SettingsScreen title={gt`Shared memory`} menus={[environmentMenu]}>
        <ScrollView
          contentInsetAdjustmentBehavior="automatic"
          showsVerticalScrollIndicator={false}
          className="flex-1 bg-screen"
          contentContainerClassName="gap-4 px-5 pt-4"
          contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
        >
          <SingleComputerSettings
            emptyDetail={gt`Connect a computer to view shared user memory.`}
            content={SharedMemorySettings}
          />
        </ScrollView>
      </SettingsScreen>
    </View>
  );
}

function SharedMemorySettings({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const access = useTasksAccess(environmentId);
  const snapshot = useSharedMemory(environmentId);
  const section = useBotSections([environmentId])[0];
  const bots = section?.state === "ready" ? section.bots : [];
  const projects = useProjects();
  const [filter, setFilter] = useState<SharedMemoryFilter>("all");
  const [busy, setBusy] = useState(false);
  const [extracting, setExtracting] = useState(false);
  const [learned, setLearned] = useState<SharedMemoryExtractNowResult | null>(null);
  const [retrying, setRetrying] = useState(false);
  const learningSummary = useLearningSummary();
  const [draft, setDraft] = useState<SharedMemoryDraft | null>(null);
  const [expandedKey, setExpandedKey] = useState<string | null>(null);
  const [historyByKey, setHistoryByKey] = useState<
    Record<string, ReadonlyArray<SharedMemoryVersion>>
  >({});

  const slotLabel = useMemo<Record<SharedMemorySlot, string>>(
    () => ({
      design_taste: gt`Designs`,
      skills_and_workflows: gt`Skills`,
      choices_and_tradeoffs: gt`Choices`,
      loves_and_dislikes: gt`Likes`,
      interests_and_projects: gt`Projects`,
      actions_and_milestones: gt`Actions`,
      guardrails: gt`Guardrails`,
      quirks: gt`Other`,
    }),
    [gt],
  );

  const settings = snapshot.status?.settings;
  const view = sharedMemoryView(snapshot, access?.availability ?? "loading");
  const editable = view === "ready" && access?.canMutateAgents === true && !busy;

  const scopeLabel = (fact: Pick<SharedMemoryVersion, "projectId">) =>
    sharedMemoryProjectName(projects, environmentId, fact) ??
    gt({ context: "applies in every project" })`Global`;

  const filteredItems = filterSharedMemory(snapshot, filter);

  const itemKey = (item: SharedMemoryProfileItem) =>
    sharedMemoryHistoryKey(environmentId, item.current);

  const saveSettings = async (patch: Parameters<typeof updateSharedMemorySettings>[1]) => {
    setBusy(true);
    await updateSharedMemorySettings(
      environmentId,
      patch,
      gt`Could not save shared memory settings`,
    ).finally(() => setBusy(false));
  };

  const toggleHistory = async (item: SharedMemoryProfileItem) => {
    const key = itemKey(item);
    if (expandedKey === key) {
      setExpandedKey(null);
      return;
    }
    setExpandedKey(key);
    const versions = await loadSharedMemoryHistory(
      environmentId,
      {
        slot: item.current.slot,
        subjectKey: item.current.subjectKey,
        projectId: item.current.projectId,
      },
      gt`Could not load memory history`,
    );
    if (versions === null) setExpandedKey((current) => (current === key ? null : current));
    else setHistoryByKey((prev) => ({ ...prev, [key]: versions }));
  };

  const retry = async () => {
    setRetrying(true);
    await refreshSharedMemory(environmentId);
    setRetrying(false);
  };

  const learnNow = async () => {
    setExtracting(true);
    setLearned(null);
    const result = await extractSharedMemoryNow(
      environmentId,
      gt`Could not learn from recent chats`,
    ).finally(() => setExtracting(false));
    setLearned(result);
  };

  const saveInput = draft && sharedMemorySaveInput(draft);
  const submitDraft = async (input: SharedMemorySaveInput) => {
    setBusy(true);
    const saved = await saveSharedMemory(
      environmentId,
      input,
      gt`Could not save shared memory`,
    ).finally(() => setBusy(false));
    if (saved) setDraft(null);
  };

  const confirmForget = (item: SharedMemoryProfileItem) => {
    void Dialog.confirm({
      title: gt`Forget this shared memory?`,
      message: item.current.value,
      confirmText: gt`Forget`,
      destructive: true,
      onConfirm: () =>
        void forgetSharedMemory(environmentId, item.current.id, gt`Could not forget memory`),
    });
  };

  const loadError = (
    <EmptyState
      variant="plain"
      title={gt`Couldn't load shared memory`}
      detail={gt`Check the connection to this computer and try again.`}
      action={
        <Button
          tone="primary"
          label={gt`Try again`}
          loading={retrying}
          onPress={() => void retry()}
        />
      }
    />
  );
  if (view === "update-required")
    return (
      <EmptyState
        variant="plain"
        title={gt`Update required`}
        detail={gt`Update this computer's Puku server to use shared memory.`}
        action={
          <Button
            tone="primary"
            label={gt`Try again`}
            loading={retrying}
            onPress={() => void retry()}
          />
        }
      />
    );
  if (view === "failed") return loadError;
  if (view === "loading") return <LoadingSettings />;

  return (
    <>
      {snapshot.failed ? loadError : null}
      <Text textRole="footnote" className="px-1 text-foreground-muted">
        {gt`Puku passively learns your design tastes, skills, choices over alternatives, and guardrails across all bots and chats, keeping version history instead of overwriting.`}
      </Text>

      <SettingsSection title={gt`Shared Memory`}>
        <SettingsSwitchRow
          label={gt`Enable across bots & chats`}
          value={settings?.enabled ?? false}
          disabled={!editable}
          onValueChange={(enabled) => void saveSettings({ enabled })}
        />
        <View className="ml-4 h-px bg-border-subtle" />
        <SettingsSwitchRow
          label={gt`Learn automatically`}
          value={settings?.autoLearn ?? false}
          disabled={!editable || settings?.enabled !== true}
          onValueChange={(autoLearn) => void saveSettings({ autoLearn })}
        />
        <View className="ml-4 h-px bg-border-subtle" />
        <SettingsSwitchRow
          label={gt`Include ordinary chats`}
          value={settings?.includeOrdinaryChats ?? false}
          disabled={!editable || settings?.enabled !== true}
          onValueChange={(includeOrdinaryChats) => void saveSettings({ includeOrdinaryChats })}
        />
      </SettingsSection>

      <View className="flex-row items-center justify-between px-1">
        <Text className="text-sm font-semibold text-foreground">
          {gt`What Puku knows`} ({snapshot.items.length})
        </Text>
        <View className="flex-row gap-2">
          <Button
            tone="secondary"
            size="compact"
            label={extracting ? gt`Learning…` : gt`Learn now`}
            disabled={!editable || extracting || settings?.enabled !== true}
            onPress={() => void learnNow()}
          />
          <Button
            tone="primary"
            size="compact"
            label={gt`Add`}
            disabled={!editable}
            onPress={() => setDraft(newSharedMemoryDraft(filter))}
          />
        </View>
      </View>

      {learned ? (
        <Text textRole="footnote" className="px-1 text-foreground-muted">
          {learningSummary(learned).join(" ")}
        </Text>
      ) : null}
      {snapshot.status?.lastError ? (
        <Text textRole="footnote" className="px-1 text-danger-foreground">
          {gt`Last problem while learning: ${{ problem: snapshot.status.lastError }}`}
        </Text>
      ) : null}

      {draft ? (
        <View className="gap-2.5 rounded-[20px] bg-grouped-card px-4 py-3">
          <Text className="text-xs font-semibold text-foreground-muted">
            {slotLabel[draft.slot]} · {scopeLabel(draft)}
          </Text>
          <TextInput
            placeholder={gt`Topic key (e.g. ui-density, coding-models)`}
            editable={draft.editing === null && !busy}
            value={draft.subjectKey}
            onChangeText={(subjectKey) => setDraft({ ...draft, subjectKey })}
            className="rounded-xl bg-screen px-3 py-2 text-sm text-foreground"
          />
          <TextInput
            multiline
            placeholder={gt`What should every bot know?`}
            editable={!busy}
            value={draft.value}
            onChangeText={(value) => setDraft({ ...draft, value })}
            className="min-h-16 rounded-xl bg-screen px-3 py-2 text-sm text-foreground"
          />
          <TextInput
            placeholder={gt`Chose over / rejected (optional)`}
            editable={!busy}
            value={draft.choseOver}
            onChangeText={(choseOver) => setDraft({ ...draft, choseOver })}
            className="rounded-xl bg-screen px-3 py-2 text-sm text-foreground"
          />
          <TextInput
            placeholder={gt`Why / reason (optional)`}
            editable={!busy}
            value={draft.reason}
            onChangeText={(reason) => setDraft({ ...draft, reason })}
            className="rounded-xl bg-screen px-3 py-2 text-sm text-foreground"
          />
          <View className="flex-row justify-end gap-2">
            <Button
              tone="text"
              size="compact"
              label={gt`Cancel`}
              disabled={busy}
              onPress={() => setDraft(null)}
            />
            <Button
              tone="primary"
              size="compact"
              label={gt`Save`}
              disabled={busy || saveInput === null}
              onPress={() => {
                if (saveInput) void submitDraft(saveInput);
              }}
            />
          </View>
        </View>
      ) : null}

      <View className="flex-row flex-wrap gap-1.5 px-1">
        {(["all", ...SHARED_MEMORY_SLOTS, "retired"] as const).map((choice) => (
          <Pressable
            key={choice}
            onPress={() => setFilter(choice)}
            className={`rounded-full px-3 py-1.5 ${
              filter === choice ? "bg-foreground" : "bg-grouped-card"
            }`}
          >
            <Text
              className={`text-xs font-medium ${
                filter === choice ? "text-screen" : "text-foreground-muted"
              }`}
            >
              {choice === "all"
                ? gt`All`
                : choice === "retired"
                  ? gt({ context: "facts that are no longer true" })`Retired`
                  : slotLabel[choice]}
            </Text>
          </Pressable>
        ))}
      </View>
      {filter === "retired" && filteredItems.length > 0 ? (
        <Text textRole="footnote" className="px-1 text-foreground-muted">
          {gt`Puku no longer uses these facts, but bots can still look them up. Forget one to delete all of its versions.`}
        </Text>
      ) : null}

      {filteredItems.length === 0 && filter === "retired" ? (
        <EmptyState
          variant="plain"
          title={gt`No retired memories`}
          detail={gt`When a fact stops being true, it moves here until you forget it.`}
        />
      ) : filteredItems.length === 0 ? (
        <EmptyState
          variant="plain"
          title={gt`No shared memories yet`}
          detail={gt`Chat normally with any bot and Puku will passively learn your preferences and decisions over time.`}
        />
      ) : (
        <View className="gap-2.5">
          {filteredItems.map((item) => {
            const cur = item.current;
            const key = itemKey(item);
            const expanded = expandedKey === key;
            const versions = historyByKey[key];
            return (
              <View key={cur.id} className="gap-2 rounded-[20px] bg-grouped-card px-4 py-3">
                <View className="flex-row items-start justify-between gap-2">
                  <Text className="flex-1 text-xs font-semibold text-foreground-muted">
                    {sharedMemoryHeading(slotLabel[cur.slot], scopeLabel(cur), cur)}
                  </Text>
                  <Text className="text-xs text-foreground-muted">
                    {cur.validTo
                      ? `${formatShortDate(cur.validFrom)} → ${formatShortDate(cur.validTo)}`
                      : cur.lockedByUser
                        ? gt`Pinned`
                        : formatShortDate(cur.validFrom)}
                  </Text>
                </View>
                <Text className="text-xs text-foreground-muted">
                  {cur.owner === "user"
                    ? gt`Added by you`
                    : cur.sourceBotId
                      ? gt`Learned from ${{ name: bots.find((bot) => bot.agent.id === cur.sourceBotId)?.agent.name ?? cur.sourceBotId }}`
                      : gt`Learned from a chat`}
                </Text>
                <Text className="text-sm leading-5 text-foreground">{cur.value}</Text>
                {cur.choseOver ? (
                  <Text className="text-xs text-foreground-muted">
                    {gt`Chose over:`} {cur.choseOver}
                  </Text>
                ) : null}
                {cur.reason ? (
                  <Text className="text-xs text-foreground-muted">
                    {gt`Why:`} {cur.reason}
                  </Text>
                ) : null}
                {cur.retirementReason ? (
                  <Text className="text-xs text-foreground-muted">
                    {gt`Retired because:`} {cur.retirementReason}
                  </Text>
                ) : null}
                <View className="flex-row flex-wrap items-center gap-3 pt-1">
                  {item.historyCount > 0 ? (
                    <Pressable onPress={() => void toggleHistory(item)}>
                      <Text className="text-xs font-medium text-accent">
                        {expanded
                          ? gt`Hide history`
                          : gt`History (${{ count: item.historyCount }})`}
                      </Text>
                    </Pressable>
                  ) : null}
                  {cur.isCurrent ? (
                    <>
                      <Pressable
                        disabled={!editable}
                        onPress={() =>
                          void setSharedMemoryLocked(
                            environmentId,
                            { id: cur.id, lockedByUser: !cur.lockedByUser },
                            gt`Could not update pin state`,
                          )
                        }
                      >
                        <Text className="text-xs font-medium text-foreground-muted">
                          {cur.lockedByUser ? gt`Unpin` : gt`Pin`}
                        </Text>
                      </Pressable>
                      <Pressable
                        disabled={!editable}
                        onPress={() => setDraft(editSharedMemoryDraft(cur))}
                      >
                        <Text className="text-xs font-medium text-foreground-muted">
                          {gt`Edit`}
                        </Text>
                      </Pressable>
                    </>
                  ) : null}
                  <Pressable disabled={!editable} onPress={() => confirmForget(item)}>
                    <Text className="text-xs font-medium text-danger-foreground">{gt`Forget`}</Text>
                  </Pressable>
                </View>
                {expanded ? (
                  <View className="gap-1.5 border-t border-border-subtle pt-2">
                    {versions === undefined ? (
                      <Text className="pl-2 text-xs text-foreground-muted">{gt`Loading…`}</Text>
                    ) : null}
                    {versions?.map((ver) => (
                      <View key={ver.id} className="gap-0.5 pl-2">
                        <Text className="text-xs font-medium text-foreground">
                          v{ver.versionNumber} · {formatShortDate(ver.validFrom)}
                          {ver.validTo ? ` → ${formatShortDate(ver.validTo)}` : ` → ${gt`now`}`}
                        </Text>
                        <Text className="text-xs text-foreground-muted">{ver.value}</Text>
                      </View>
                    ))}
                  </View>
                ) : null}
              </View>
            );
          })}
        </View>
      )}
    </>
  );
}
