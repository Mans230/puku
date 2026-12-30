import type { EnvironmentId } from "@t3tools/contracts";
import { useMemo, useState, type ReactNode } from "react";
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
  SHARED_MEMORY_RPC_METHODS,
  SHARED_MEMORY_SLOTS,
  type SharedMemoryExtractNowResult,
  type SharedMemoryProfileItem,
  type SharedMemorySaveInput,
  type SharedMemorySlot,
  type SharedMemoryVersion,
} from "@t3tools/tasks-contracts/v1";
import { part, plural, useGT } from "gt-react";
import {
  ChevronDownIcon,
  ChevronRightIcon,
  HistoryIcon,
  LockIcon,
  PencilIcon,
  PlusIcon,
  RefreshCwIcon,
  Trash2Icon,
  UnlockIcon,
} from "lucide-react";

import { useSettingsScope } from "../../../../apps/web/src/components/settings/SettingsScopeContext.tsx";
import {
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "../../../../apps/web/src/components/settings/settingsLayout.tsx";
import { Badge } from "../../../../apps/web/src/components/ui/badge.tsx";
import { Button } from "../../../../apps/web/src/components/ui/button.tsx";
import { Input } from "../../../../apps/web/src/components/ui/input.tsx";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../../../../apps/web/src/components/ui/select.tsx";
import { Spinner } from "../../../../apps/web/src/components/ui/spinner.tsx";
import { Switch } from "../../../../apps/web/src/components/ui/switch.tsx";
import { Textarea } from "../../../../apps/web/src/components/ui/textarea.tsx";
import {
  Tooltip,
  TooltipPopup,
  TooltipTrigger,
} from "../../../../apps/web/src/components/ui/tooltip.tsx";
import { useExperimentalFeatureRpcPermission } from "../../../../apps/web/src/extensionApi.ts";
import { useProjects } from "../../../../apps/web/src/state/entities.ts";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../../../../apps/web/src/components/ui/alert-dialog.tsx";
import { useBots } from "../bots/botData.tsx";
import { useTasksWebAccess } from "../environmentApi.ts";
import {
  extractSharedMemoryNow,
  forgetSharedMemory,
  loadSharedMemoryHistory,
  refreshSharedMemory,
  saveSharedMemory,
  setSharedMemoryLocked,
  updateSharedMemorySettings,
  useSharedMemory,
} from "./sharedMemoryData.ts";

const formatShortDate = (iso: string) => {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleDateString(undefined, { month: "short", day: "numeric" });
};

function IconAction(props: {
  readonly label: string;
  readonly disabled: boolean;
  readonly onClick: () => void;
  readonly children: ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={props.label}
            disabled={props.disabled}
            onClick={props.onClick}
          >
            {props.children}
          </Button>
        }
      />
      <TooltipPopup side="top">{props.label}</TooltipPopup>
    </Tooltip>
  );
}

function FactNotes({ version }: { readonly version: SharedMemoryVersion }) {
  const gt = useGT();
  const notes = [
    [gt`Chose over:`, version.choseOver],
    [gt`Why:`, version.reason],
    [gt`Retired because:`, version.retirementReason],
  ] as const;
  return notes.map(([label, note]) =>
    note ? (
      <p key={label} className="mt-0.5 text-xs text-muted-foreground">
        {label} {note}
      </p>
    ) : null,
  );
}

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

export function SharedMemorySettingsPage() {
  const gt = useGT();
  const { environment, scope } = useSettingsScope();
  const environmentId =
    scope.environmentIds.length === 1 ? (environment?.environmentId ?? null) : null;
  const canWrite = useExperimentalFeatureRpcPermission(
    environmentId,
    SHARED_MEMORY_RPC_METHODS.save,
  );
  if (environmentId === null) {
    return (
      <SettingsPageContainer>
        <p className="px-3 text-sm text-muted-foreground sm:px-4">
          {gt`Choose one computer to view and manage Shared Memory.`}
        </p>
      </SettingsPageContainer>
    );
  }
  return (
    <SharedMemorySettingsContent
      key={environmentId}
      environmentId={environmentId}
      canWrite={canWrite}
    />
  );
}

export function SharedMemorySettingsContent({
  environmentId,
  canWrite,
}: {
  readonly environmentId: EnvironmentId;
  readonly canWrite: boolean;
}) {
  const gt = useGT();
  const access = useTasksWebAccess(environmentId);
  const snapshot = useSharedMemory(environmentId);
  const projects = useProjects().filter((project) => project.environmentId === environmentId);
  const { bots } = useBots(environmentId);
  const [forgetting, setForgetting] = useState<SharedMemoryVersion | null>(null);
  const [filter, setFilter] = useState<SharedMemoryFilter>("all");
  const [search, setSearch] = useState("");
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
      skills_and_workflows: gt`Skills & Workflows`,
      choices_and_tradeoffs: gt`Choices & Tradeoffs`,
      loves_and_dislikes: gt`Likes & Dislikes`,
      interests_and_projects: gt`Interests & Projects`,
      actions_and_milestones: gt`Actions & Milestones`,
      guardrails: gt`Guardrails`,
      quirks: gt`Other`,
    }),
    [gt],
  );

  const settings = snapshot.status?.settings;
  const view = sharedMemoryView(snapshot, access.availability);
  const editable = view === "ready" && access.availability === "enabled" && canWrite && !busy;

  const scopeLabel = (fact: Pick<SharedMemoryVersion, "projectId">) =>
    sharedMemoryProjectName(projects, environmentId, fact) ??
    gt({ context: "applies in every project" })`Global`;

  const listed = filterSharedMemory(snapshot, filter);
  const query = search.trim().toLowerCase();
  const filteredItems = listed.filter(({ current }) =>
    [
      current.subjectKey,
      scopeLabel(current),
      current.value,
      current.choseOver ?? "",
      current.reason ?? "",
      current.retirementReason ?? "",
    ]
      .join(" ")
      .toLowerCase()
      .includes(query),
  );

  const countsBySlot = useMemo(() => {
    const counts = new Map<SharedMemorySlot, number>();
    for (const item of snapshot.items) {
      counts.set(item.current.slot, (counts.get(item.current.slot) ?? 0) + 1);
    }
    return counts;
  }, [snapshot.items]);

  const itemKey = (item: SharedMemoryProfileItem) =>
    sharedMemoryHistoryKey(environmentId, item.current);

  const saveSettings = async (patch: Parameters<typeof updateSharedMemorySettings>[1]) => {
    setBusy(true);
    try {
      await updateSharedMemorySettings(
        environmentId,
        patch,
        gt`Could not save shared memory settings`,
      );
    } finally {
      setBusy(false);
    }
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

  const saveInput = draft && sharedMemorySaveInput(draft);
  const submitDraft = async (input: SharedMemorySaveInput) => {
    setBusy(true);
    try {
      const saved = await saveSharedMemory(environmentId, input, gt`Could not save shared memory`);
      if (saved) setDraft(null);
    } finally {
      setBusy(false);
    }
  };

  const handleLearnNow = async () => {
    setExtracting(true);
    setLearned(null);
    try {
      setLearned(
        await extractSharedMemoryNow(environmentId, gt`Could not learn from recent chats`),
      );
    } finally {
      setExtracting(false);
    }
  };

  const loadError = (
    <div role="alert" className="flex flex-wrap items-center gap-3 px-3 text-sm sm:px-4">
      <p className="text-destructive-foreground">{gt`Couldn't load shared memory from this computer.`}</p>
      <Button variant="outline" size="sm" disabled={retrying} onClick={() => void retry()}>
        {gt`Try again`}
      </Button>
    </div>
  );

  return (
    <SettingsPageContainer>
      <AlertDialog
        open={forgetting !== null}
        onOpenChange={(open) => {
          if (!open) setForgetting(null);
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>{gt`Forget all versions of this memory?`}</AlertDialogTitle>
            <AlertDialogDescription>{forgetting?.value}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>{gt`Cancel`}</AlertDialogClose>
            <Button
              variant="destructive"
              disabled={!editable}
              onClick={() => {
                if (forgetting)
                  void forgetSharedMemory(
                    environmentId,
                    forgetting.id,
                    gt`Could not forget memory`,
                  );
                setForgetting(null);
              }}
            >{gt`Forget all versions`}</Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
      {view === "update-required" ? (
        <p className="px-3 text-sm text-muted-foreground sm:px-4">
          {gt`Update this computer's Puku server to use shared memory.`}
          <Button
            variant="outline"
            size="sm"
            disabled={retrying}
            onClick={() => void retry()}
          >{gt`Try again`}</Button>
        </p>
      ) : view === "failed" ? (
        loadError
      ) : view === "loading" ? (
        <p
          role="status"
          className="flex items-center gap-2 px-3 text-sm text-muted-foreground sm:px-4"
        >
          <Spinner size="sm" role="presentation" />
          {gt`Loading…`}
        </p>
      ) : (
        <div className="flex flex-col gap-6">
          {snapshot.failed ? loadError : null}
          <p className="max-w-2xl px-3 text-xs leading-normal text-muted-foreground/80 sm:px-4">
            {gt`Puku passively learns your design tastes, skills, choices over alternatives, and guardrails across all bots and chats, versioning changes over time instead of overwriting what you already tried.`}
          </p>

          <SettingsSection title={gt`Shared Memory`}>
            <SettingsRow
              title={gt`Enable across all bots and chats`}
              description={gt`Share your learned preferences and past decisions automatically with every bot.`}
              control={
                <Switch
                  checked={settings?.enabled ?? false}
                  aria-label={gt`Enable across all bots and chats`}
                  disabled={!editable}
                  onCheckedChange={(enabled) => void saveSettings({ enabled })}
                />
              }
            />
            <SettingsRow
              title={gt`Learn automatically in the background`}
              description={gt`Extract durable preferences, designs, skills, and tradeoffs from idle conversations without manual rules.`}
              control={
                <Switch
                  checked={settings?.autoLearn ?? false}
                  aria-label={gt`Learn automatically in the background`}
                  disabled={!editable || settings?.enabled !== true}
                  onCheckedChange={(autoLearn) => void saveSettings({ autoLearn })}
                />
              }
            />
            <SettingsRow
              title={gt`Include ordinary chats`}
              description={gt`Share and learn preferences in normal chats in addition to dedicated bot threads.`}
              control={
                <Switch
                  checked={settings?.includeOrdinaryChats ?? false}
                  aria-label={gt`Include ordinary chats`}
                  disabled={!editable || settings?.enabled !== true}
                  onCheckedChange={(includeOrdinaryChats) =>
                    void saveSettings({ includeOrdinaryChats })
                  }
                />
              }
            />
          </SettingsSection>

          <div className="flex flex-wrap items-center justify-between gap-2 px-3 sm:px-4">
            <div className="flex items-center gap-2">
              <h2 className="text-sm font-medium text-foreground">
                {gt`What Puku knows about you`}
              </h2>
              {snapshot.status ? (
                <Badge variant="outline" size="sm">
                  {snapshot.status.totalCurrent}
                </Badge>
              ) : null}
            </div>
            <div className="flex items-center gap-2">
              <Button
                variant="outline"
                size="sm"
                disabled={!editable || extracting || settings?.enabled !== true}
                onClick={() => void handleLearnNow()}
              >
                <RefreshCwIcon className={extracting ? "size-3.5 animate-spin" : "size-3.5"} />
                {gt`Learn now`}
              </Button>
              <Button
                size="sm"
                disabled={!editable}
                onClick={() => setDraft(newSharedMemoryDraft(filter))}
              >
                <PlusIcon className="size-3.5" />
                {gt`Add`}
              </Button>
            </div>
          </div>

          {learned || snapshot.status?.lastError ? (
            <div className="flex flex-col gap-1 px-3 text-xs sm:px-4">
              {learned ? (
                <p role="status" className="text-muted-foreground">
                  {learningSummary(learned).join(" ")}
                </p>
              ) : null}
              {snapshot.status?.lastError ? (
                <p className="text-destructive-foreground">
                  {gt`Last problem while learning: ${{ problem: snapshot.status.lastError }}`}
                </p>
              ) : null}
            </div>
          ) : null}

          {draft ? (
            <div className="mx-3 flex flex-col gap-3 rounded-xl border border-border bg-card p-4 sm:mx-4">
              <div className="flex flex-wrap items-center gap-2">
                <Select
                  value={draft.slot}
                  disabled={draft.editing !== null || busy}
                  onValueChange={(next) => {
                    if (next) setDraft({ ...draft, slot: next as SharedMemorySlot });
                  }}
                >
                  <SelectTrigger className="w-52">
                    <SelectValue>{slotLabel[draft.slot]}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    {SHARED_MEMORY_SLOTS.map((slot) => (
                      <SelectItem key={slot} value={slot}>
                        {slotLabel[slot]}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
                <Input
                  className="min-w-44 flex-1"
                  placeholder={gt`Topic key (e.g. ui-density, coding-models)`}
                  disabled={draft.editing !== null || busy}
                  value={draft.subjectKey}
                  onChange={(event) => setDraft({ ...draft, subjectKey: event.target.value })}
                />
                {draft.editing === null ? (
                  <Select
                    value={draft.projectId ?? ""}
                    disabled={busy}
                    onValueChange={(next) => {
                      if (next !== null)
                        setDraft({
                          ...draft,
                          projectId: projects.find((project) => project.id === next)?.id ?? null,
                        });
                    }}
                  >
                    <SelectTrigger aria-label={gt`Memory scope`}>
                      <SelectValue>
                        {draft.projectId === null ? gt`All projects` : scopeLabel(draft)}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      <SelectItem value="">{gt`All projects`}</SelectItem>
                      {projects.map((project) => (
                        <SelectItem
                          key={project.id}
                          value={project.id}
                        >{gt`This project · ${{ name: project.title }}`}</SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                ) : (
                  <Badge variant="outline" className="max-w-48">
                    <span className="truncate">{scopeLabel(draft)}</span>
                  </Badge>
                )}
              </div>
              <Textarea
                rows={2}
                placeholder={gt`What should every bot know?`}
                disabled={busy}
                value={draft.value}
                onChange={(event) => setDraft({ ...draft, value: event.target.value })}
              />
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <Input
                  placeholder={gt`Chose over / rejected (optional)`}
                  disabled={busy}
                  value={draft.choseOver}
                  onChange={(event) => setDraft({ ...draft, choseOver: event.target.value })}
                />
                <Input
                  placeholder={gt`Why / reason for change (optional)`}
                  disabled={busy}
                  value={draft.reason}
                  onChange={(event) => setDraft({ ...draft, reason: event.target.value })}
                />
              </div>
              <div className="flex justify-end gap-2">
                <Button variant="ghost" size="sm" disabled={busy} onClick={() => setDraft(null)}>
                  {gt`Cancel`}
                </Button>
                <Button
                  size="sm"
                  disabled={busy || saveInput === null}
                  onClick={() => {
                    if (saveInput) void submitDraft(saveInput);
                  }}
                >
                  {draft.editing === null ? gt`Save` : gt`Save new version`}
                </Button>
              </div>
            </div>
          ) : null}

          <div className="flex flex-col gap-3 px-3 sm:px-4">
            <Input
              placeholder={gt`Filter memories…`}
              value={search}
              onChange={(event) => setSearch(event.target.value)}
            />
            <div className="flex flex-wrap gap-1.5">
              <Button
                variant={filter === "all" ? "secondary" : "ghost"}
                size="xs"
                onClick={() => setFilter("all")}
              >
                {gt`All`} ({snapshot.items.length})
              </Button>
              {SHARED_MEMORY_SLOTS.map((slot) => {
                const count = countsBySlot.get(slot) ?? 0;
                return (
                  <Button
                    key={slot}
                    variant={filter === slot ? "secondary" : "ghost"}
                    size="xs"
                    onClick={() => setFilter(slot)}
                  >
                    {slotLabel[slot]}
                    {count > 0 ? ` (${count})` : ""}
                  </Button>
                );
              })}
              <Button
                variant={filter === "retired" ? "secondary" : "ghost"}
                size="xs"
                onClick={() => setFilter("retired")}
              >
                {gt({ context: "facts that are no longer true" })`Retired`}
                {snapshot.retired.length > 0 ? ` (${snapshot.retired.length})` : ""}
              </Button>
            </div>
            {filter === "retired" && listed.length > 0 ? (
              <p className="max-w-2xl text-xs leading-normal text-muted-foreground/80">
                {gt`Puku no longer uses these facts, but bots can still look them up. Forget one to delete all of its versions.`}
              </p>
            ) : null}
          </div>

          <div className="flex flex-col gap-2 px-3 sm:px-4">
            {filteredItems.length === 0 ? (
              <div className="rounded-xl border border-dashed border-border px-4 py-8 text-center text-sm text-muted-foreground">
                {listed.length > 0
                  ? gt`No memories match this filter.`
                  : filter === "retired"
                    ? gt`No retired memories. When a fact stops being true, it moves here until you forget it.`
                    : gt`No shared memories yet. Chat normally with any bot and Puku will build your profile over time, or click Add to record a preference now.`}
              </div>
            ) : (
              filteredItems.map((item) => {
                const cur = item.current;
                const key = itemKey(item);
                const expanded = expandedKey === key;
                const versions = historyByKey[key];
                return (
                  <div
                    key={cur.id}
                    className="flex flex-col gap-2 rounded-xl border border-border bg-card px-4 py-3"
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge variant="secondary" size="sm">
                            {slotLabel[cur.slot]}
                          </Badge>
                          <span className="font-mono text-xs text-muted-foreground">
                            {cur.subjectKey}
                          </span>
                          <Badge variant="outline" size="sm" className="max-w-48">
                            <span className="truncate">{scopeLabel(cur)}</span>
                          </Badge>
                          <span className="text-xs text-muted-foreground">
                            {cur.owner === "user"
                              ? gt`Added by you`
                              : cur.sourceBotId
                                ? gt`Learned from ${{ name: bots.find((bot) => bot.agent.id === cur.sourceBotId)?.agent.name ?? cur.sourceBotId }}`
                                : gt`Learned from a chat`}
                          </span>
                          {cur.lockedByUser ? (
                            <Badge variant="outline" size="sm">
                              {gt`Pinned`}
                            </Badge>
                          ) : null}
                          <span className="text-xs text-muted-foreground">
                            v{cur.versionNumber} · {formatShortDate(cur.validFrom)}
                            {cur.validTo ? ` → ${formatShortDate(cur.validTo)}` : null}
                          </span>
                        </div>
                        <p className="mt-1.5 text-sm leading-relaxed text-foreground">
                          {cur.value}
                        </p>
                        <FactNotes version={cur} />
                      </div>

                      <div className="flex shrink-0 items-center gap-1">
                        {cur.isCurrent ? (
                          <>
                            <IconAction
                              label={
                                cur.lockedByUser ? gt`Unpin` : gt`Pin (prevent auto-overwrite)`
                              }
                              disabled={!editable}
                              onClick={() =>
                                void setSharedMemoryLocked(
                                  environmentId,
                                  { id: cur.id, lockedByUser: !cur.lockedByUser },
                                  gt`Could not update pin state`,
                                )
                              }
                            >
                              {cur.lockedByUser ? (
                                <LockIcon className="size-3.5" />
                              ) : (
                                <UnlockIcon className="size-3.5 text-muted-foreground" />
                              )}
                            </IconAction>
                            <IconAction
                              label={gt`Edit and keep previous versions`}
                              disabled={!editable}
                              onClick={() => setDraft(editSharedMemoryDraft(cur))}
                            >
                              <PencilIcon className="size-3.5" />
                            </IconAction>
                          </>
                        ) : null}
                        <IconAction
                          label={gt`Forget`}
                          disabled={!editable}
                          onClick={() =>
                            item.historyCount > 0
                              ? setForgetting(cur)
                              : void forgetSharedMemory(
                                  environmentId,
                                  cur.id,
                                  gt`Could not forget memory`,
                                )
                          }
                        >
                          <Trash2Icon className="size-3.5 text-muted-foreground" />
                        </IconAction>
                      </div>
                    </div>

                    {item.historyCount > 0 ? (
                      <div className="border-t border-border/60 pt-2">
                        <button
                          type="button"
                          className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground hover:text-foreground"
                          onClick={() => void toggleHistory(item)}
                        >
                          {expanded ? (
                            <ChevronDownIcon className="size-3.5" />
                          ) : (
                            <ChevronRightIcon className="size-3.5" />
                          )}
                          <HistoryIcon className="size-3" />
                          {gt`History (${{ count: item.historyCount }})`}
                        </button>
                        {expanded ? (
                          <div className="mt-2 flex flex-col gap-2 pl-4">
                            {versions === undefined ? (
                              <p role="status" className="text-xs text-muted-foreground">
                                {gt`Loading…`}
                              </p>
                            ) : null}
                            {versions?.map((ver) => (
                              <div
                                key={ver.id}
                                className="border-l-2 border-border pl-3 text-xs text-muted-foreground"
                              >
                                <div className="flex items-center gap-2">
                                  <span className="font-medium text-foreground">
                                    v{ver.versionNumber}
                                  </span>
                                  <span>
                                    {formatShortDate(ver.validFrom)}
                                    {ver.validTo
                                      ? ` → ${formatShortDate(ver.validTo)}`
                                      : ` → ${gt`now`}`}
                                  </span>
                                  {ver.isCurrent ? (
                                    <Badge variant="secondary" size="sm">
                                      {gt`Current`}
                                    </Badge>
                                  ) : null}
                                </div>
                                <p className="mt-0.5 text-foreground/90">{ver.value}</p>
                                <FactNotes version={ver} />
                              </div>
                            ))}
                          </div>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                );
              })
            )}
          </div>
        </div>
      )}
    </SettingsPageContainer>
  );
}

export default SharedMemorySettingsPage;
