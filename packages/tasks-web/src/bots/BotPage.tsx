import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import { useCanGoBack, useLocation, useNavigate, useRouter } from "@tanstack/react-router";
import {
  ArchiveIcon,
  ArrowLeftIcon,
  BanIcon,
  ChevronRightIcon,
  DicesIcon,
  InfoIcon,
  XIcon,
} from "lucide-react";
import { n as gtN, part, plural, useGT, useLocale, useMessages } from "gt-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { describeError } from "@t3tools/client-runtime/errors";
import { englishLanguageName } from "@t3tools/client-runtime/locales";
import {
  AuthOrchestrationOperateScope,
  DEFAULT_RUNTIME_MODE,
  EnvironmentId,
  ProjectId,
  ThreadId,
  type ServerProvider,
} from "@t3tools/contracts";
import {
  BOT_CONNECTIONS_RPC_METHODS,
  BOTS_RPC_METHODS,
  SHARED_MEMORY_RPC_METHODS,
  botMemoryContext,
  TaskAgentId,
  type Bot,
  type BotAppearance,
  type BotMemory,
  type BotMemoryInclusion,
  type BotMemoryMode,
  type BotMemoryReview,
  defaultBotAppearance,
} from "@t3tools/tasks-contracts/v1";
import {
  useServerConfigs,
  useThreadShell,
  waitForThreadShell,
} from "../../../../apps/web/src/state/entities.ts";
import {
  useEnvironmentProviders,
  usePrimaryEnvironmentId,
} from "../../../../apps/web/src/state/environments.ts";
import { usePrimarySettings } from "../../../../apps/web/src/hooks/useSettings.ts";
import {
  deriveProviderInstanceEntries,
  getDefaultProviderInstanceModel,
  resolveDefaultProviderModelSelection,
} from "../../../../apps/web/src/providerInstances.ts";
import { getAppModelOptionsForInstance } from "../../../../apps/web/src/modelSelection.ts";
import { ProviderModelPicker } from "../../../../apps/web/src/components/chat/ProviderModelPicker.tsx";
import { TraitsPicker } from "../../../../apps/web/src/components/chat/TraitsPicker.tsx";
import {
  runtimeModeConfig,
  runtimeModeOptions,
} from "../../../../apps/web/src/components/chat/runtimeModeConfig.ts";
import { ProjectFavicon } from "../../../../apps/web/src/components/ProjectFavicon.tsx";
import { WorkspacePageContainer } from "../../../../apps/web/src/components/WorkspacePageContainer.tsx";
import {
  SettingsRow,
  SettingsSection,
} from "../../../../apps/web/src/components/settings/settingsLayout.tsx";
import {
  ErrorDetails,
  errorToastDescription,
} from "../../../../apps/web/src/components/errors/ErrorDetails.tsx";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../../../../apps/web/src/components/ui/alert-dialog.tsx";
import { Button } from "../../../../apps/web/src/components/ui/button.tsx";
import {
  Collapsible,
  CollapsiblePanel,
  CollapsibleTrigger,
} from "../../../../apps/web/src/components/ui/collapsible.tsx";
import { Input } from "../../../../apps/web/src/components/ui/input.tsx";
import { Switch } from "../../../../apps/web/src/components/ui/switch.tsx";
import { Textarea } from "../../../../apps/web/src/components/ui/textarea.tsx";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../../../../apps/web/src/components/ui/select.tsx";
import {
  Tooltip,
  TooltipPopup,
  TooltipTrigger,
} from "../../../../apps/web/src/components/ui/tooltip.tsx";
import { toastManager } from "../../../../apps/web/src/components/ui/toast.tsx";
import {
  BotAccessoryIcon,
  ConfigurableBotCharacter,
  botAppearanceCatalog,
} from "../../../../apps/web/src/components/bot-character-configurable/ConfigurableBotCharacter.tsx";
import { useExperimentalFeatureRpcPermission } from "../../../../apps/web/src/extensionApi.ts";
import { formatRelativeTimeLabel } from "../../../../apps/web/src/timestampFormat.ts";
import { sharedCopy } from "@t3tools/tasks-client/sharedMemory/sharedMemorySettings";
import { saveSharedMemory } from "../sharedMemory/sharedMemoryData.ts";
import { ensureLocalApi } from "../../../../apps/web/src/localApi.ts";
import { cn, randomUUID } from "../../../../apps/web/src/lib/utils.ts";
import { readTasksWebClient, useTasksWebAccess } from "../environmentApi.ts";
import type { TasksWebProject } from "../ui/shared.ts";
import { pickerProjectFor, pickerProjects, taskProjectsOf } from "../ui/taskProjects.ts";
import { useSidebarProjectSnapshots } from "../ui/useWorkspaceData.ts";
import { WorkspaceViewLayout } from "../ui/WorkspaceViewLayout.tsx";
import {
  type BotEditState,
  type BotSaveReceipt,
  botEditsToWrite,
  botProjectSaveEnded,
  botProjectSent,
  botProjectSynced,
  type BotForm as BotFormInput,
  type BotProjectSync,
  botSettingsEdit,
  botWriteInput,
  DEFAULT_BOT_INSTRUCTIONS,
  endBotEditSave,
  reconcileBotEdits,
  placeholderBotName,
  randomBotAppearance,
  shownBotText,
} from "@t3tools/tasks-client/bots/botForm";
import { isBotArchived, sameBotFact } from "@t3tools/tasks-client/bots/bots";
import { isUnknownMethodError } from "@t3tools/tasks-client/rpc";
import { useBotArchive } from "./botArchive.tsx";
import { useEnvironmentScope } from "../../../../apps/web/src/state/session.ts";
import { BotGroupConversation } from "./BotGroupConversation.tsx";
import { BotGroupsPage } from "./BotGroupsPage.tsx";
import { BotIntroSection } from "./BotIntroSection.tsx";
import { BotRoutines } from "./BotRoutines.tsx";
import { BotConnectionsSection } from "./connections/BotConnectionsSection.tsx";
import { NewBotLead } from "./NewBotLead.tsx";
import { useAutosave } from "./botAutosave.ts";
import {
  botsChanged,
  errorCode,
  errorReason,
  errorText,
  useBots,
  useBotStatus,
} from "./botData.tsx";
import { type BotCharacterState } from "./botStatus.ts";

const NO_SERVER_PROVIDERS: ReadonlyArray<ServerProvider> = [];

const readSearchString = (search: Record<string, unknown>, key: string) => {
  const value = search[key];
  return typeof value === "string" && value.length > 0 ? value : null;
};

/**
 * `/bots`: one bot's page. `bot` opens a saved bot, `thread` turns that chat
 * into a bot (or opens its bot), and neither creates a new one.
 */
export default function BotRoute() {
  const search = useLocation({ select: (location) => location.search as Record<string, unknown> });
  const primary = usePrimaryEnvironmentId();
  const environment = readSearchString(search, "environment");
  const environmentId = environment ? EnvironmentId.make(environment) : primary;
  const canManage = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  if (!environmentId) return null;
  const group = readSearchString(search, "group");
  if (search.groups === true && group) {
    return (
      <BotGroupConversation
        key={JSON.stringify([environmentId, group])}
        environmentId={environmentId}
        groupId={group}
        canManage={canManage}
      />
    );
  }
  if (search.groups === true) {
    return (
      <BotGroupsPage key={environmentId} environmentId={environmentId} canManage={canManage} />
    );
  }
  return (
    <BotRouteContent
      key={environmentId}
      environmentId={environmentId}
      botId={readSearchString(search, "bot")}
      threadId={readSearchString(search, "thread")}
    />
  );
}

function BotRouteContent({
  environmentId,
  botId,
  threadId,
}: {
  readonly environmentId: EnvironmentId;
  readonly botId: string | null;
  readonly threadId: string | null;
}) {
  const gt = useGT();
  const { bots, loaded, failed, unsupported } = useBots(environmentId);
  const access = useTasksWebAccess(environmentId);
  const unavailable = access.availability === "unavailable" || unsupported;
  const router = useRouter();
  const canGoBack = useCanGoBack();
  const bot = bots.find((item) =>
    botId ? item.agent.id === botId : threadId !== null && item.threadId === threadId,
  );
  const back = () => {
    if (canGoBack) router.history.back();
    else void router.navigate({ to: "/", replace: true });
  };
  if (bot) {
    return <BotForm key={bot.agent.id} environmentId={environmentId} bot={bot} onBack={back} />;
  }
  // A chat may already be a bot; wait for the list before offering to convert it.
  if (botId || (threadId && !loaded) || unavailable) {
    return (
      <WorkspaceViewLayout
        title={gt`Bot`}
        onNavigateBack={back}
        navigateOnEscape={false}
        leadingAction={{ ariaLabel: gt`Back`, icon: <ArrowLeftIcon />, onClick: back }}
      >
        <div className="flex items-center gap-3 py-6 text-sm text-muted-foreground">
          <p role="status">
            {unavailable
              ? gt`Bots are unavailable on this computer.`
              : failed
                ? gt`Couldn't load bots.`
                : loaded
                  ? gt`This bot no longer exists.`
                  : gt`Loading…`}
          </p>
          {failed && <Button variant="outline" onClick={botsChanged}>{gt`Retry`}</Button>}
        </div>
      </WorkspaceViewLayout>
    );
  }
  return (
    <BotForm
      key={threadId ?? "new"}
      environmentId={environmentId}
      {...(threadId ? { threadId: ThreadId.make(threadId) } : {})}
      onBack={back}
    />
  );
}

type BotSettings = Omit<BotFormInput, "id" | "threadId" | "projectId" | "welcome">;

/** A text field over a form that drops the spaces around its text (`shownBotText`). */
function useBotTextField(text: string, onChange: (text: string) => void) {
  const [typed, setTyped] = useState(text);
  return {
    value: shownBotText(typed, text),
    onChange: (event: { readonly target: { readonly value: string } }) => {
      setTyped(event.target.value);
      onChange(event.target.value);
    },
  };
}

function BotForm({
  environmentId,
  bot,
  threadId,
  onBack,
}: {
  readonly environmentId: EnvironmentId;
  readonly bot?: Bot;
  readonly threadId?: ThreadId;
  readonly onBack: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const isNew = bot === undefined && threadId === undefined;
  // The bot's own computer, even when the sidebar shows another one.
  const snapshots = useSidebarProjectSnapshots(false);
  const projects = useMemo(
    () => taskProjectsOf(snapshots).filter((project) => project.environmentId === environmentId),
    [environmentId, snapshots],
  );
  const projectOptions = pickerProjects(projects);
  const source = useThreadShell(threadId ? scopeThreadRef(environmentId, threadId) : null);
  const status = useBotStatus(environmentId, bot);
  const navigate = useNavigate();
  const client = readTasksWebClient(environmentId).bots;
  const [id] = useState(
    () => bot?.agent.id ?? TaskAgentId.make(threadId ? `bot:${threadId}` : `bot:${randomUUID()}`),
  );
  // Keep the entire form current for hosts that predate field-level saves.
  const saved: BotSettings = {
    name: bot?.agent.name ?? source?.title ?? (isNew ? "" : gt`New bot`),
    appearance: bot?.appearance ?? defaultBotAppearance(id),
    instructions: bot?.agent.config.instructions ?? (isNew ? "" : DEFAULT_BOT_INSTRUCTIONS),
    selection: bot?.agent.config.modelSelection ?? source?.modelSelection,
    runtimeMode: bot?.agent.config.runtimeMode ?? source?.runtimeMode ?? DEFAULT_RUNTIME_MODE,
    memoryMode: bot?.memoryMode ?? "upcomputer",
    memoryReview: bot?.memoryReview,
  };
  const [editState, setEditState] = useState<BotEditState>(() => ({
    changes: {},
    sent: {},
    ...(bot ? { saved, savedAt: bot.agent.updatedAt } : {}),
  }));
  const edits = editState.changes;
  const {
    name,
    appearance,
    instructions,
    selection: selectedOverride,
    runtimeMode,
    memoryMode,
    memoryReview,
  } = { ...saved, ...edits };
  const [pickedProjectId, setProjectId] = useState<ProjectId | null>(
    bot?.projectId ?? source?.projectId ?? null,
  );
  const projectId = pickedProjectId ?? projectOptions[0]?.id ?? null;
  // The chat's workspace actions move the bot too; left stale, the next save moves the chat back.
  const [projectSync, setProjectSync] = useState<BotProjectSync>({
    saved: bot?.projectId,
    sent: [],
    saving: false,
  });
  const edit = (patch: Partial<BotSettings>) => {
    setEditState((current) =>
      reconcileBotEdits({
        ...current,
        changes: { ...current.changes, ...patch },
      }),
    );
  };
  const nameField = useBotTextField(name, (name) => edit({ name }));
  const instructionsField = useBotTextField(instructions, (instructions) => edit({ instructions }));
  // Each loaded bot list brings new bot objects.
  const [syncedBot, setSyncedBot] = useState(bot);
  if (bot && bot !== syncedBot) {
    setSyncedBot(bot);
    setEditState(reconcileBotEdits(editState, saved, bot.agent.updatedAt));
    const next = botProjectSynced(projectSync, bot.projectId, projectId);
    setProjectSync(next.sync);
    if (next.picked !== projectId) setProjectId(next.picked);
  }
  const selectedProject = projects.find((project) => project.id === projectId);
  const selectedProjectOption = selectedProject
    ? pickerProjectFor(projectOptions, selectedProject)
    : undefined;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  // Why the chat could not become a bot, shown in a dialog.
  const [adoptRefusal, setAdoptRefusal] = useState<string | null>(null);
  const [removal, setRemoval] = useState<number | null>(null);
  const canWrite = useExperimentalFeatureRpcPermission(environmentId, BOTS_RPC_METHODS.save);
  const canManageConnections = useExperimentalFeatureRpcPermission(
    environmentId,
    BOT_CONNECTIONS_RPC_METHODS.save,
  );
  const botArchive = useBotArchive();
  const archived = bot !== undefined && isBotArchived(bot);
  const providersByEnvironment = useEnvironmentProviders();
  const configs = useServerConfigs();
  const settings = usePrimarySettings();
  const serverProviders = providersByEnvironment.get(environmentId) ?? NO_SERVER_PROVIDERS;
  const providers = useMemo(
    () => deriveProviderInstanceEntries(serverProviders),
    [serverProviders],
  );
  const fallbackInstance = providers.find((entry) => entry.enabled)?.instanceId;
  const fallbackModel = fallbackInstance
    ? getDefaultProviderInstanceModel(serverProviders, fallbackInstance)
    : null;
  const selection =
    selectedOverride ??
    selectedProject?.defaultModelSelection ??
    resolveDefaultProviderModelSelection(serverProviders, null) ??
    (fallbackInstance && fallbackModel
      ? { instanceId: fallbackInstance, model: fallbackModel }
      : undefined);
  const selectedProvider = selection
    ? providers.find((entry) => entry.instanceId === selection.instanceId)
    : undefined;
  const models = useMemo(
    () =>
      new Map(
        providers.map((entry) => [
          entry.instanceId,
          getAppModelOptionsForInstance(settings, entry),
        ]),
      ),
    [providers, settings],
  );
  const editable = canWrite && !busy;
  const PermissionIcon = runtimeModeConfig[runtimeMode].icon;
  const draft = botWriteInput(
    {
      id,
      ...(threadId ? { threadId } : {}),
      name: isNew && name.trim() === "" ? placeholderBotName(instructions) : name,
      appearance,
      instructions,
      projectId,
      selection,
      runtimeMode,
      memoryMode,
      memoryReview,
      ...(isNew
        ? {
            welcome: {
              language: englishLanguageName(locale),
              ...(name.trim() === "" ? { chooseName: true } : {}),
            },
          }
        : {}),
    },
    bot?.agent,
  );
  // The failure toast's Retry runs after render, once `autosave` exists.
  const retrySave = useRef(() => {});
  const lastSave = useRef<BotSaveReceipt | null>(null);
  // An existing bot saves as it changes; a new one waits for Create.
  const autosave = useAutosave(bot ? draft : null, bot, async (input) => {
    if (!bot) return;
    const moving = input.projectId !== (projectSync.sent.at(-1) ?? bot.projectId);
    const writing = botEditsToWrite(editState, lastSave.current);
    if (Object.keys(writing).length === 0 && !moving) return;
    try {
      setEditState((current) => ({ ...current, writing }));
      setProjectSync((sync) => botProjectSent(sync, input.projectId));
      const savedBot = await client.save(
        botSettingsEdit(
          input,
          bot.threadId,
          moving ? { ...writing, projectId: input.projectId } : writing,
        ),
      );
      const updatedAt = savedBot.agent.updatedAt;
      lastSave.current = { writing, updatedAt };
      setEditState((current) => endBotEditSave(current, writing, true, updatedAt));
      setProjectSync((sync) => botProjectSaveEnded(sync, input.projectId, true));
      setError(null);
      botsChanged();
    } catch (cause) {
      setEditState((current) => endBotEditSave(current, writing, false));
      setProjectSync((sync) => botProjectSaveEnded(sync, input.projectId, false));
      setError(cause);
      toastManager.add({
        type: "error",
        title: gt`Couldn't save the bot`,
        description: errorToastDescription(
          cause,
          undefined,
          gt`Couldn't save ${{ name: input.name }}'s settings: ${{ reason: errorReason(cause, gt) }}. Try again.`,
        ),
        actionProps: { children: gt`Retry`, onClick: () => retrySave.current() },
      });
      throw cause;
    }
  });
  useEffect(() => {
    retrySave.current = () => autosave.schedule(0);
  }, [autosave]);
  const textKey = JSON.stringify([name, instructions]);
  const choiceKey = JSON.stringify([
    appearance,
    selection,
    runtimeMode,
    projectId,
    memoryMode,
    memoryReview,
  ]);
  // Text saves after a pause in typing or when the field loses focus; a pick saves at once.
  useEffect(() => {
    autosave.schedule(800);
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- The key is the change that schedules a save.
  }, [autosave, textKey]);
  useEffect(() => {
    autosave.schedule(0);
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- The key is the change that schedules a save.
  }, [autosave, choiceKey]);
  const saveNow = () => autosave.schedule(0);

  const act = async (run: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await run();
      botsChanged();
    } catch (cause) {
      if (errorCode(cause) === "bot_chat_unavailable") setAdoptRefusal(errorText(cause, gt));
      else setError(cause);
    } finally {
      setBusy(false);
    }
  };
  const create = () => {
    if (!draft || !editable) return;
    void act(async () => {
      const saved = await client.save(draft);
      // Before the chat opens, so it knows the chat is a bot's while the bot says hello.
      botsChanged();
      const ready = await waitForThreadShell(scopeThreadRef(environmentId, saved.threadId));
      if (!ready) {
        throw new Error(
          gt`The bot was saved, but its chat has not reached this client. Reconnect and open it from Bots.`,
        );
      }
      await navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId, threadId: saved.threadId },
      });
    });
  };
  const restoreNotices = (configs.get(environmentId)?.backgroundNotices ?? []).filter(
    (notice) => notice.id === `bots:restore:${id}` || notice.id === `bots:name:${id}`,
  );
  const remove = () => {
    if (!bot) return;
    // A save that lands after removal would recreate the bot.
    const saving = autosave.stop();
    void act(async () => {
      await saving;
      await client.remove({ agentId: id }).catch((cause: unknown) => {
        autosave.resume();
        throw cause;
      });
      await navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId, threadId: bot.threadId },
      });
    });
  };

  const appearanceSection = (
    <SettingsSection title={gt`Appearance`}>
      <div className="relative flex flex-col items-center gap-2 px-3 pt-6 pb-4 sm:px-4">
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                size="icon"
                variant="ghost-muted"
                className="absolute top-3 right-3"
                aria-label={gt`Randomize appearance`}
                disabled={!editable}
                onClick={() => edit({ appearance: randomBotAppearance() })}
              >
                <DicesIcon />
              </Button>
            }
          />
          <TooltipPopup side="top">{gt`Randomize appearance`}</TooltipPopup>
        </Tooltip>
        <CharacterPreview appearance={appearance} state={status.state} />
        {isNew ? null : (
          <div className="w-full max-w-sm text-lg font-semibold [&_input]:text-center">
            <Input
              unstyled
              aria-label={gt`Name`}
              placeholder={gt`Name`}
              {...nameField}
              disabled={!editable}
              aria-invalid={name.trim() === ""}
              onBlur={saveNow}
            />
          </div>
        )}
      </div>
      <AppearancePicker
        appearance={appearance}
        disabled={!editable}
        onAppearanceChange={(appearance) => edit({ appearance })}
      />
    </SettingsSection>
  );
  const instructionsSection = (
    <SettingsSection title={gt`Instructions`} hideTitle>
      <SettingsRow title={gt`Instructions`}>
        <div className="pt-1 pb-2 text-sm text-foreground [&_textarea]:resize-none [&_textarea]:px-0">
          <Textarea
            unstyled
            aria-label={gt`Instructions`}
            placeholder={gt`What the bot does and how`}
            {...instructionsField}
            disabled={!editable}
            aria-invalid={instructions.trim() === ""}
            onBlur={saveNow}
          />
        </div>
      </SettingsRow>
    </SettingsSection>
  );
  const modelSection = (
    <SettingsSection title={gt`Model`} hideTitle>
      <SettingsRow
        title={gt`Model`}
        control={
          selection ? (
            <div className="flex items-center gap-1">
              <ProviderModelPicker
                environmentId={environmentId}
                activeInstanceId={selection.instanceId}
                model={selection.model}
                lockedProvider={null}
                instanceEntries={providers}
                modelOptionsByInstance={models}
                disabled={!editable}
                onInstanceModelChange={(instanceId, model) =>
                  edit({ selection: { instanceId, model } })
                }
              />
              {selectedProvider ? (
                <TraitsPicker
                  provider={selectedProvider.driverKind}
                  instanceId={selection.instanceId}
                  models={selectedProvider.models}
                  model={selection.model}
                  modelOptions={selection.options}
                  disabled={!editable}
                  onPromptEdit={(update) => edit({ instructions: update(instructions) })}
                  onModelOptionsChange={(options) =>
                    edit({
                      selection: {
                        instanceId: selection.instanceId,
                        model: selection.model,
                        ...(options ? { options } : {}),
                      },
                    })
                  }
                  allowPromptInjectedEffort={false}
                />
              ) : null}
            </div>
          ) : (
            <span className="text-sm text-muted-foreground">{gt`Configure a provider first`}</span>
          )
        }
      />
      <SettingsRow
        title={gt`Permissions`}
        description={gt`For the bot's chat and its background tasks.`}
        control={
          <Select
            value={runtimeMode}
            disabled={!editable}
            onValueChange={(value) => {
              if (value) edit({ runtimeMode: value });
            }}
          >
            <SelectTrigger size="sm" aria-label={gt`Permissions`}>
              <PermissionIcon className="size-3.5 shrink-0 text-muted-foreground" />
              <SelectValue>{m(runtimeModeConfig[runtimeMode].label)}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {runtimeModeOptions.map((mode) => {
                const option = runtimeModeConfig[mode];
                const Icon = option.icon;
                return (
                  <SelectItem key={mode} value={mode} className="min-w-64">
                    <div className="grid gap-0.5">
                      <span className="inline-flex items-center gap-1.5 font-medium">
                        <Icon className="size-3.5 shrink-0 text-muted-foreground" />
                        {m(option.label)}
                      </span>
                      <span className="text-xs leading-4 text-muted-foreground">
                        {option.description}
                      </span>
                    </div>
                  </SelectItem>
                );
              })}
            </SelectPopup>
          </Select>
        }
      />
    </SettingsSection>
  );
  const projectSection = (
    <SettingsSection id={PROJECTS_SECTION_ID} title={gt`Project`} hideTitle>
      <SettingsRow
        title={gt`Project`}
        description={gt`Where the bot works. Its chat moves with it, and its memory stays the same.`}
        control={
          <Select
            value={selectedProjectOption?.id ?? projectId ?? ""}
            disabled={!editable || projects.length === 0}
            onValueChange={(value) => {
              const next = projectOptions.find((project) => project.id === value);
              if (next && next !== selectedProjectOption) setProjectId(next.id);
            }}
          >
            <SelectTrigger aria-label={gt`Project`} className="min-w-48">
              <SelectValue>
                {selectedProject ? (
                  <ProjectLabel project={selectedProject} />
                ) : (
                  gt`Choose a project`
                )}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup>
              {projectOptions.map((project) => (
                <SelectItem key={project.id} value={project.id}>
                  <ProjectLabel project={project} />
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      />
    </SettingsSection>
  );

  return (
    <WorkspaceViewLayout
      title={bot ? bot.agent.name : threadId ? gt`Turn into bot` : gt`New bot`}
      onNavigateBack={onBack}
      navigateOnEscape={false}
      inset={false}
      leadingAction={{
        ariaLabel: gt`Back`,
        track: "bots.back",
        icon: <ArrowLeftIcon className="size-4" />,
        onClick: onBack,
      }}
      action={
        bot || isNew
          ? undefined
          : {
              ariaLabel: gt`Create bot`,
              track: "bots.create_save",
              label: busy ? gt`Creating…` : gt`Create bot`,
              hideIcon: true,
              disabled: !editable || draft === null,
              onClick: create,
            }
      }
    >
      <WorkspacePageContainer>
        <BotError error={error} className="px-3 sm:px-4" />
        {bot && archived ? (
          <SettingsSection title={gt`Archived`} hideTitle data-bot-archived-notice="">
            <SettingsRow
              title={
                <span className="inline-flex items-center gap-2">
                  <ArchiveIcon className="size-3.5 text-muted-foreground" />
                  {gt`This bot is archived`}
                </span>
              }
              description={gt`It is hidden from Bots and starts no new work. Its chat, memory and tasks stay as they are.`}
              control={
                <Button
                  size="sm"
                  variant="outline"
                  disabled={!editable}
                  onClick={() => botArchive.unarchive(environmentId, bot)}
                >
                  {gt`Unarchive`}
                </Button>
              }
            />
          </SettingsSection>
        ) : null}
        {bot && restoreNotices.length > 0 ? (
          <SettingsSection title={gt`Problems`} hideTitle>
            {restoreNotices.map((notice) => (
              <SettingsRow
                key={notice.id}
                title={notice.title}
                description={notice.message}
                control={
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={!editable || draft === null}
                    onClick={() => {
                      if (draft) void act(() => client.save(draft));
                    }}
                  >
                    {gt`Save again`}
                  </Button>
                }
              >
                <div className="pb-2">
                  <ErrorDetails detail={notice.detail} />
                </div>
              </SettingsRow>
            ))}
          </SettingsSection>
        ) : null}
        {isNew ? (
          <>
            <NewBotLead
              name={name}
              description={instructions}
              disabled={!editable}
              busy={busy}
              missing={selection === undefined ? "provider" : projectId === null ? "project" : null}
              canCreate={editable && draft !== null}
              onNameChange={(name) => edit({ name })}
              onDescriptionChange={(instructions) => edit({ instructions })}
              onCreate={create}
            />
            <Collapsible>
              <CollapsibleTrigger render={<Button variant="ghost" size="sm" className="group" />}>
                <ChevronRightIcon className="transition-transform group-aria-expanded:rotate-90" />
                {gt`Customize`}
              </CollapsibleTrigger>
              <CollapsiblePanel>
                <div className="flex flex-col gap-6 pt-4">
                  {appearanceSection}
                  {modelSection}
                  {projectSection}
                  <SettingsSection title={gt`Memory`} hideTitle>
                    <MemoryModeRow
                      memoryMode={memoryMode}
                      editable={editable}
                      onMemoryModeChange={(memoryMode) => edit({ memoryMode })}
                    />
                  </SettingsSection>
                </div>
              </CollapsiblePanel>
            </Collapsible>
          </>
        ) : (
          <>
            {appearanceSection}
            {bot ? (
              <BotIntroSection
                bot={bot}
                environmentId={environmentId}
                archived={archived}
                beforeIntroduce={() => autosave.save()}
              />
            ) : null}
            {instructionsSection}
            {modelSection}
            {projectSection}
          </>
        )}

        {bot ? (
          <>
            <BotRoutines bot={bot} environmentId={environmentId} archived={archived} />
            <BotConnectionsSection
              agentId={bot.agent.id}
              projectId={bot.projectId}
              providerInstanceId={selection?.instanceId ?? null}
              environmentId={environmentId}
              canManage={!archived && canManageConnections}
            />
            <MemorySections
              bot={bot}
              environmentId={environmentId}
              memoryMode={memoryMode}
              memoryReview={memoryReview}
              editable={editable}
              onMemoryReviewChange={(memoryReview) => edit({ memoryReview })}
              onMemoryModeChange={(memoryMode) => edit({ memoryMode })}
            />
            <SettingsSection
              title={gt({
                context: "settings section that archives or removes a bot",
              })`Archive and remove`}
              data-bot-archive-section=""
            >
              {archived ? (
                <SettingsRow
                  title={gt`Unarchive bot`}
                  description={gt`Brings it back to Bots as it was. Its waiting tasks start again.`}
                  control={
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={!editable}
                      onClick={() => botArchive.unarchive(environmentId, bot)}
                    >
                      {gt`Unarchive`}
                    </Button>
                  }
                />
              ) : (
                <SettingsRow
                  title={gt`Archive bot`}
                  description={gt`Hides it from Bots, bot pickers and @. Its chat, memory and tasks stay, and you can bring it back from Settings, Archive.`}
                  control={
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={!editable}
                      onClick={() => botArchive.archive(environmentId, bot)}
                    >
                      {gt({ context: "button that archives a bot" })`Archive`}
                    </Button>
                  }
                />
              )}
              <SettingsRow
                title={gt`Remove bot`}
                description={gt`Deletes its memory. Its chat returns to Threads.`}
                control={
                  <Button
                    variant="destructive-outline"
                    size="sm"
                    disabled={!editable}
                    onClick={() => {
                      void client.memory({ agentId: id }).then(
                        (entries) => setRemoval(entries.length),
                        (cause: unknown) => setError(cause),
                      );
                    }}
                  >
                    {gt({ context: "button that removes a bot" })`Remove`}
                  </Button>
                }
              />
            </SettingsSection>
          </>
        ) : (
          <p className="px-3 text-sm text-muted-foreground sm:px-4">
            {gt`Save the bot first to connect apps and MCP servers.`}
          </p>
        )}
      </WorkspacePageContainer>
      {botArchive.dialog}
      <AlertDialog
        open={removal !== null}
        onOpenChange={(open) => {
          if (!open) setRemoval(null);
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>{gt`Delete bot and its memory?`}</AlertDialogTitle>
            <AlertDialogDescription>
              {gt`${{ name: bot?.agent.name ?? "" }} is a bot. Deleting it also deletes its ${plural({ count: removal ?? 0 }, { one: part`${gtN} memory`, other: part`${gtN} memories` })}, and its chat becomes a normal chat.`}{" "}
              {gt`Its routines will be paused.`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>{gt`Cancel`}</AlertDialogClose>
            <Button
              variant="destructive"
              onClick={() => {
                setRemoval(null);
                remove();
              }}
            >
              {gt`Delete`}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
      <AlertDialog
        open={adoptRefusal !== null}
        onOpenChange={(open) => {
          if (!open) setAdoptRefusal(null);
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>{gt`Can't use this chat`}</AlertDialogTitle>
            <AlertDialogDescription>{adoptRefusal}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>{gt`OK`}</AlertDialogClose>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </WorkspaceViewLayout>
  );
}

const PROJECTS_SECTION_ID = "bot-projects";

/** A failed bot action: plain words, with the raw error behind Details. */
function BotError({ error, className }: { readonly error: unknown; readonly className: string }) {
  const gt = useGT();
  if (error === null) return null;
  return (
    <div role="alert" className={cn("grid gap-1", className)}>
      <p className="text-sm text-destructive">{errorText(error, gt)}</p>
      <ErrorDetails detail={describeError(error).detail} />
    </div>
  );
}

function InfoTip({ label, children }: { readonly label: string; readonly children: string }) {
  return (
    <Tooltip>
      <TooltipTrigger
        delay={200}
        render={
          <Button size="icon-micro" variant="ghost-muted" aria-label={label}>
            <InfoIcon className="size-3.5" />
          </Button>
        }
      />
      <TooltipPopup side="top">{children}</TooltipPopup>
    </Tooltip>
  );
}

function ProjectLabel({ project }: { readonly project: TasksWebProject }) {
  return (
    <span className="flex min-w-0 items-center gap-2">
      <ProjectFavicon project={project.favicon} className="size-4 shrink-0" />
      <span className="truncate">{project.name}</span>
    </span>
  );
}

/** The shape character, framed like the portrait button so switching styles does not move the row. */
function CharacterPreview({
  appearance,
  state,
}: {
  readonly appearance: BotAppearance;
  readonly state: BotCharacterState;
}) {
  return (
    <span className="flex size-30 shrink-0 items-center justify-center">
      <ConfigurableBotCharacter appearance={appearance} state={state} size={120} decorative />
    </span>
  );
}

/** A picture option, styled like the project icon picker's tiles. */
function Tile({
  label,
  selected,
  disabled,
  round = false,
  onSelect,
  children,
}: {
  readonly label: string;
  readonly selected: boolean;
  readonly disabled: boolean;
  readonly round?: boolean;
  readonly onSelect: () => void;
  readonly children: ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            aria-label={label}
            aria-pressed={selected}
            disabled={disabled}
            className={cn(
              "flex items-center justify-center border border-transparent outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-40",
              round ? "size-8 rounded-full" : "size-12 rounded-md hover:bg-accent",
              selected && (round ? "border-foreground/64" : "border-border bg-accent"),
            )}
            onClick={onSelect}
          />
        }
      >
        {children}
      </TooltipTrigger>
      <TooltipPopup side="top">{label}</TooltipPopup>
    </Tooltip>
  );
}

function AppearancePicker({
  appearance,
  disabled,
  onAppearanceChange,
}: {
  readonly appearance: BotAppearance;
  readonly disabled: boolean;
  readonly onAppearanceChange: (appearance: BotAppearance) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  return (
    <>
      <SettingsRow title={gt`Shape`}>
        <div role="group" aria-label={gt`Shape`} className="flex flex-wrap gap-1 pt-2 pb-2">
          {botAppearanceCatalog.shapes.map((shape) => (
            <Tile
              key={shape.id}
              label={m(shape.label)}
              selected={appearance.shape === shape.id}
              disabled={disabled}
              onSelect={() => onAppearanceChange({ ...appearance, shape: shape.id })}
            >
              <ConfigurableBotCharacter
                appearance={{ ...appearance, shape: shape.id, accessory: "none" }}
                state="idle"
                size={32}
                decorative
              />
            </Tile>
          ))}
        </div>
      </SettingsRow>
      <SettingsRow title={gt`Color`}>
        <div role="group" aria-label={gt`Color`} className="flex flex-wrap gap-1.5 pt-2 pb-2">
          {botAppearanceCatalog.colors.map((color) => (
            <Tile
              key={color.id}
              label={m(color.label)}
              round
              selected={appearance.color === color.id}
              disabled={disabled}
              onSelect={() => onAppearanceChange({ ...appearance, color: color.id })}
            >
              <span
                className="size-6 rounded-full"
                // Illustration colors from the character catalog, not theme tokens.
                style={{ background: `linear-gradient(135deg, ${color.fill}, ${color.shade})` }}
              />
            </Tile>
          ))}
        </div>
      </SettingsRow>
      <SettingsRow title={gt`Accessories`}>
        <div role="group" aria-label={gt`Accessories`} className="flex flex-wrap gap-1 pt-2 pb-2">
          {botAppearanceCatalog.accessories.map((accessory) => (
            <Tile
              key={accessory.id}
              label={m(accessory.label)}
              selected={appearance.accessory === accessory.id}
              disabled={disabled}
              onSelect={() => onAppearanceChange({ ...appearance, accessory: accessory.id })}
            >
              {accessory.id === "none" ? (
                <BanIcon className="size-6 text-muted-foreground" />
              ) : (
                <BotAccessoryIcon accessory={accessory.id} size={36} />
              )}
            </Tile>
          ))}
        </div>
      </SettingsRow>
    </>
  );
}

function MemoryModeRow({
  memoryMode,
  editable,
  onMemoryModeChange,
}: {
  readonly memoryMode: BotMemoryMode;
  readonly editable: boolean;
  readonly onMemoryModeChange: (mode: BotMemoryMode) => void;
}) {
  const gt = useGT();
  const modes: Record<BotMemoryMode, { label: string; description: string }> = {
    upcomputer: {
      label: gt`Puku memory`,
      description: gt`Puku saves facts and gives them to the bot in every chat.`,
    },
    agent: {
      label: gt`Managed by the agent`,
      description: gt`For agents with a memory of their own. Puku doesn't save or send facts.`,
    },
  };
  return (
    <SettingsRow
      title={gt`Who keeps memory`}
      description={modes[memoryMode].description}
      control={
        <Select
          value={memoryMode}
          disabled={!editable}
          onValueChange={(value) => {
            if (value) onMemoryModeChange(value);
          }}
        >
          <SelectTrigger size="sm" aria-label={gt`Who keeps memory`}>
            <SelectValue>{modes[memoryMode].label}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {(["upcomputer", "agent"] as const).map((mode) => (
              <SelectItem key={mode} value={mode} className="min-w-64">
                <div className="grid gap-0.5">
                  <span className="font-medium">{modes[mode].label}</span>
                  <span className="text-xs leading-4 text-muted-foreground">
                    {modes[mode].description}
                  </span>
                </div>
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}

/** `archived` is null on a server without archived facts, which cannot switch inclusion either. */
async function readBotMemory(environmentId: EnvironmentId, agentId: TaskAgentId) {
  const client = readTasksWebClient(environmentId).bots;
  const [entries, archived] = await Promise.all([
    client.memory({ agentId }),
    client.archivedMemory({ agentId }).catch((cause: unknown) => {
      if (isUnknownMethodError(cause)) return null;
      throw cause;
    }),
  ]);
  return { entries, archived };
}

function MemorySections({
  bot,
  environmentId,
  memoryMode,
  memoryReview,
  editable,
  onMemoryModeChange,
  onMemoryReviewChange,
}: {
  readonly bot: Bot;
  readonly environmentId: EnvironmentId;
  readonly memoryMode: BotMemoryMode;
  /** Undefined on a server that does not review chats. */
  readonly memoryReview: BotMemoryReview | undefined;
  readonly editable: boolean;
  readonly onMemoryModeChange: (mode: BotMemoryMode) => void;
  readonly onMemoryReviewChange: (review: BotMemoryReview) => void;
}) {
  const gt = useGT();
  const managed = memoryMode === "agent";
  const client = readTasksWebClient(environmentId).bots;
  const canWrite = useExperimentalFeatureRpcPermission(environmentId, BOTS_RPC_METHODS.remember);
  const canShare = useExperimentalFeatureRpcPermission(
    environmentId,
    SHARED_MEMORY_RPC_METHODS.save,
  );
  const thread = useThreadShell(scopeThreadRef(environmentId, bot.threadId));
  // Null until the first read returns, so the empty line does not flash before it.
  const [memory, setMemory] = useState<Awaited<ReturnType<typeof readBotMemory>> | null>(null);
  const entries = memory?.entries;
  const archived = memory?.archived ?? null;
  const [error, setError] = useState<unknown>(null);
  const [editing, setEditing] = useState<BotMemory | null>(null);
  const [changed, setChanged] = useState(false);
  const request = useRef(0);
  useEffect(() => {
    const current = ++request.current;
    readBotMemory(environmentId, bot.agent.id).then(
      (loaded) => {
        if (request.current === current) setMemory(loaded);
      },
      (cause: unknown) => {
        if (request.current === current) setError(cause);
      },
    );
    return () => {
      request.current++;
    };
  }, [
    environmentId,
    bot.agent.id,
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- Run changes refresh facts saved through MCP while this page stays open.
    thread?.latestRun?.runId,
    thread?.latestRun?.status,
  ]);
  const mutate = async (run: () => Promise<unknown>, original?: BotMemory) => {
    setError(null);
    setChanged(false);
    try {
      // Older servers ignore expectedUpdatedAt. Check the fact the person saw there too.
      const current = original
        ? (await client.memory({ agentId: bot.agent.id })).find((fact) => fact.id === original.id)
        : undefined;
      let conflict = original !== undefined && (!current || !sameBotFact(current, original));
      if (!conflict) {
        try {
          await run();
        } catch (cause) {
          if (errorCode(cause) !== "bot_memory_conflict") throw cause;
          conflict = true;
        }
      }
      const revision = ++request.current;
      const latest = await readBotMemory(environmentId, bot.agent.id);
      if (request.current === revision) setMemory(latest);
      if (conflict && !editing) setChanged(true);
      return !conflict;
    } catch (cause) {
      setError(cause);
      return false;
    }
  };
  // The same selection the server makes for the bot's chat, so the marks match its context.
  const context = botMemoryContext(entries ?? []);
  // Keep the editor mounted even when the fact was removed elsewhere. It cannot recreate it.
  const removed =
    editing && !context.entries.some((entry) => entry.id === editing.id) ? editing : null;
  const inContext = new Set(context.selected.map((entry) => entry.id));
  const essential = context.entries.filter((entry) => entry.inclusion !== "searchable").length;
  const outside = essential - context.selected.length;
  return (
    <SettingsSection
      title={gt`Memory`}
      titleAction={
        <InfoTip label={gt`About memory`}>
          {gt`Up to 200 facts the bot saves in its chat. The chat's context holds what fits the budget, your facts first, and the bot reads the rest when needed. The bot cannot change or forget facts you edited.`}
        </InfoTip>
      }
    >
      <MemoryModeRow
        memoryMode={memoryMode}
        editable={editable}
        onMemoryModeChange={onMemoryModeChange}
      />
      {managed || memoryReview === undefined ? null : (
        <SettingsRow
          title={gt`Review chats for things to remember`}
          description={gt`Runs in the background after a chat and counts toward the bot's provider usage.`}
          control={
            <Switch
              aria-label={gt`Review chats for things to remember`}
              checked={memoryReview === "on"}
              disabled={!editable}
              onCheckedChange={(checked) => onMemoryReviewChange(checked ? "on" : "off")}
            />
          }
        />
      )}
      {managed ? (
        context.entries.length > 0 ? (
          <p className="px-3 pt-3 pb-1 text-xs text-muted-foreground sm:px-4">
            {gt`The agent manages its own memory. Facts saved before stay here, and the bot gets them again if you switch back to Puku memory.`}
          </p>
        ) : null
      ) : outside > 0 ? (
        <p className="px-3 pt-3 pb-1 text-xs text-muted-foreground sm:px-4">
          {gt`${{ outside }} of ${plural({ count: essential }, { one: part`${gtN} always included fact`, other: part`${gtN} always included facts` })} ${plural({ outside }, { one: "doesn't fit the chat's context. The bot can still look it up.", other: "don't fit the chat's context. The bot can still look them up." })}`}
        </p>
      ) : null}
      {changed && (
        <p role="alert" className="px-3 py-2 text-sm text-destructive sm:px-4">
          {gt`This memory changed or was removed. Check the latest version.`}
        </p>
      )}
      {(removed ? [...context.entries, removed] : context.entries).map((entry) => (
        <MemoryEntry
          key={entry.id}
          entry={entry}
          original={editing?.id === entry.id ? editing : null}
          removed={entry === removed}
          onShare={
            !canShare || entry === removed
              ? undefined
              : async () => {
                  const input = sharedCopy(entry);
                  if (!input) {
                    toastManager.add({
                      type: "error",
                      title: gt`Shorten this memory to 1,000 characters before sharing it.`,
                    });
                    return;
                  }
                  if (
                    !(await ensureLocalApi().dialogs.confirm(
                      gt`Share with all bots and projects on this computer?\n${{ text: entry.text }}`,
                    ))
                  )
                    return;
                  const saved = await saveSharedMemory(
                    environmentId,
                    input,
                    gt`Could not save shared memory`,
                  );
                  if (saved)
                    toastManager.add({ type: "success", title: gt`Copied to Shared Memory` });
                }
          }
          onEdit={setEditing}
          inContext={!managed && inContext.has(entry.id)}
          disabled={!canWrite || (editing !== null && editing.id !== entry.id)}
          onInclusionChange={
            archived === null
              ? undefined
              : (inclusion) =>
                  void mutate(
                    () =>
                      client.setMemoryInclusion({
                        agentId: bot.agent.id,
                        id: entry.id,
                        inclusion,
                        expectedUpdatedAt: entry.updatedAt,
                      }),
                    entry,
                  )
          }
          onSave={(value) =>
            mutate(
              () => client.remember({ ...entry, text: value, expectedUpdatedAt: entry.updatedAt }),
              entry,
            )
          }
          onDelete={() => {
            const text = entry.text.length > 200 ? `${entry.text.slice(0, 199)}…` : entry.text;
            void ensureLocalApi()
              .dialogs.confirm(gt`Delete this memory?\n${{ text }}`, {
                variant: "destructive",
              })
              .then((confirmed) => {
                if (confirmed)
                  void mutate(
                    () =>
                      client.forget({
                        agentId: bot.agent.id,
                        id: entry.id,
                        expectedUpdatedAt: entry.updatedAt,
                      }),
                    entry,
                  );
              });
          }}
        />
      ))}
      {entries?.length === 0 && !managed && !removed ? (
        <p className="px-3 py-3 text-sm text-muted-foreground sm:px-4">
          {gt`No memories yet. Say “Remember: …” in the chat.`}
        </p>
      ) : null}
      {archived?.length ? (
        <Collapsible>
          <CollapsibleTrigger className="flex w-full items-center gap-1.5 px-3 py-2.5 text-left text-sm text-muted-foreground hover:text-foreground sm:px-4 [&[data-panel-open]>svg]:rotate-90">
            <ChevronRightIcon aria-hidden className="size-4 shrink-0" />
            {gt`Archived facts`}
            <span className="tabular-nums">{archived.length}</span>
          </CollapsibleTrigger>
          <CollapsiblePanel>
            {archived.map((entry) => (
              <div key={entry.id} className="flex items-start gap-3 px-3 py-2.5 sm:px-4">
                <div className="grid min-w-0 flex-1 gap-0.5">
                  <p className="whitespace-pre-wrap text-sm text-muted-foreground wrap-anywhere">
                    {entry.text}
                  </p>
                  <p className="truncate text-xs text-muted-foreground">
                    {formatRelativeTimeLabel(entry.updatedAt)}
                  </p>
                </div>
                <Button
                  size="xs"
                  variant="outline"
                  disabled={!canWrite}
                  onClick={() =>
                    void mutate(() => client.restoreMemory({ agentId: bot.agent.id, id: entry.id }))
                  }
                >{gt`Restore`}</Button>
              </div>
            ))}
          </CollapsiblePanel>
        </Collapsible>
      ) : null}
      <BotError error={error} className="px-3 py-3 sm:px-4" />
    </SettingsSection>
  );
}

/** Enter or leaving the field saves; Shift+Enter starts a new line; Escape cancels. */
function handleMemoryKey(
  event: ReactKeyboardEvent<HTMLTextAreaElement>,
  onSave: () => void,
  onCancel: () => void,
) {
  if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    onCancel();
  } else if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
    event.preventDefault();
    onSave();
  }
}

/** One fact: click the text to edit it in place; delete shows on hover. */
function MemoryEntry({
  entry,
  original,
  removed,
  onEdit,
  inContext,
  disabled,
  onInclusionChange,
  onShare,
  onSave,
  onDelete,
}: {
  readonly entry: BotMemory;
  readonly original: BotMemory | null;
  readonly removed: boolean;
  readonly onEdit: (entry: BotMemory | null) => void;
  /** Facts past the context budget reach the bot only when it looks them up. */
  readonly inContext: boolean;
  readonly disabled: boolean;
  readonly onShare: (() => Promise<void>) | undefined;
  /** Undefined on a server that cannot switch it. */
  readonly onInclusionChange: ((inclusion: BotMemoryInclusion) => void) | undefined;
  readonly onSave: (text: string) => Promise<boolean>;
  readonly onDelete: () => void;
}) {
  const gt = useGT();
  const [text, setText] = useState("");
  const [saving, setSaving] = useState(false);
  // Saving or cancelling removes the field, which can blur it once more.
  const open = useRef(false);
  const editing = original !== null;
  const conflict = editing && (removed || !sameBotFact(entry, original));
  const inclusion = entry.inclusion ?? "essential";
  const inclusionLabels = { essential: gt`Always included`, searchable: gt`Found when needed` };
  const edit = () => {
    open.current = true;
    onEdit(entry);
    setText(entry.text);
  };
  const close = (save: boolean, overwrite = false) => {
    if (!open.current || (save && (disabled || removed || (conflict && !overwrite)))) return;
    open.current = false;
    const value = text.trim();
    if (!save || !value || value === entry.text) {
      onEdit(null);
      return;
    }
    setSaving(true);
    void onSave(value).then((saved) => {
      setSaving(false);
      if (saved) onEdit(null);
      else open.current = true;
    });
  };
  return (
    <div
      className={cn(
        "group/memory flex items-start gap-3 px-3 py-2.5 sm:px-4",
        editing && "bg-muted/40",
      )}
    >
      <div className="grid min-w-0 flex-1 gap-0.5">
        {editing ? (
          <div
            className={cn(
              "text-sm text-foreground [&_textarea]:resize-none",
              !conflict && "[&_textarea]:min-h-0 [&_textarea]:p-0",
            )}
          >
            {conflict && (
              <div role="alert" className="mb-2 space-y-1">
                <p className="text-muted-foreground">
                  {removed
                    ? gt`This memory changed or was removed. Check the latest version.`
                    : gt`This memory changed. Compare the saved text with your edit.`}
                </p>
                {!removed && (
                  <>
                    <p className="pt-1 text-xs font-medium text-muted-foreground">{gt`Saved`}</p>
                    <p className="whitespace-pre-wrap wrap-anywhere select-text">{entry.text}</p>
                  </>
                )}
                <p className="pt-1 text-xs font-medium text-muted-foreground">{gt`Draft`}</p>
              </div>
            )}
            <Textarea
              unstyled={!conflict}
              aria-label={gt`Memory text`}
              autoFocus
              maxLength={2000}
              readOnly={saving || disabled || removed}
              value={text}
              onChange={(event) => setText(event.target.value)}
              onBlur={() => close(true)}
              onKeyDown={(event) =>
                handleMemoryKey(
                  event,
                  () => close(true),
                  () => close(false),
                )
              }
            />
            {conflict && (
              <div className="mt-2 flex flex-wrap gap-2">
                {!removed && (
                  <Button
                    size="xs"
                    disabled={saving || disabled || !text.trim() || text.trim() === entry.text}
                    onClick={() => close(true, true)}
                  >{gt`Overwrite`}</Button>
                )}
                <Button size="xs" variant="outline" disabled={saving} onClick={() => close(false)}>
                  {gt`Cancel`}
                </Button>
              </div>
            )}
          </div>
        ) : (
          <button
            type="button"
            disabled={disabled}
            className={cn(
              "cursor-text whitespace-pre-wrap break-words text-left text-sm outline-none",
              !inContext && "text-muted-foreground",
            )}
            onClick={edit}
          >
            {entry.text}
          </button>
        )}
        <div className="flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
          {!conflict && (
            <span className="truncate">
              {editing
                ? gt`Enter to save · Esc to cancel`
                : entry.source === "memory-review" && entry.owner !== "user"
                  ? gt`Saved from a chat review · ${{ time: formatRelativeTimeLabel(entry.updatedAt) }}`
                  : formatRelativeTimeLabel(entry.updatedAt)}
            </span>
          )}
          {onShare && !editing ? (
            <Button
              size="xs"
              variant="ghost"
              disabled={disabled || saving}
              onClick={() => {
                setSaving(true);
                void onShare().finally(() => setSaving(false));
              }}
            >{gt`Copy to Shared Memory`}</Button>
          ) : null}
          {onInclusionChange && !editing ? (
            <Select
              value={inclusion}
              disabled={disabled}
              onValueChange={(value) => {
                if (value !== null && value !== inclusion) onInclusionChange(value);
              }}
            >
              <SelectTrigger size="xs" variant="ghost" aria-label={gt`When the bot sees this fact`}>
                <SelectValue>{inclusionLabels[inclusion]}</SelectValue>
              </SelectTrigger>
              <SelectPopup alignItemWithTrigger={false}>
                <SelectItem value="essential">{inclusionLabels.essential}</SelectItem>
                <SelectItem value="searchable">{inclusionLabels.searchable}</SelectItem>
              </SelectPopup>
            </Select>
          ) : null}
        </div>
      </div>
      {editing ? null : (
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                size="icon-xs"
                variant="ghost-muted"
                aria-label={gt`Delete memory`}
                disabled={disabled}
                className="opacity-0 group-focus-within/memory:opacity-100 group-any-hover/memory:opacity-100 pointer-coarse:opacity-100"
                onClick={onDelete}
              >
                <XIcon />
              </Button>
            }
          />
          <TooltipPopup side="top">{gt`Delete memory`}</TooltipPopup>
        </Tooltip>
      )}
    </div>
  );
}
