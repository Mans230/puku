import { useMemo, useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import type { ModelSelection } from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  isPlanOrchestratorThread,
  PLAN_ORCHESTRATOR_RPC_METHODS,
  type PlanOrchestratorPhase,
} from "@t3tools/tasks-contracts/v1";
import {
  orchestratorSetInput,
  orchestratorSettingsView,
  type OrchestratorChange,
} from "@t3tools/tasks-client/orchestrator/orchestratorSettings";
import { useGT } from "gt-react";
import { LayersIcon, RotateCcwIcon, SettingsIcon } from "lucide-react";

import { ProviderModelPicker } from "../../../../apps/web/src/components/chat/ProviderModelPicker.tsx";
import { TraitsPicker } from "../../../../apps/web/src/components/chat/TraitsPicker.tsx";
import { Badge } from "../../../../apps/web/src/components/ui/badge.tsx";
import { Button } from "../../../../apps/web/src/components/ui/button.tsx";
import {
  Popover,
  PopoverPopup,
  PopoverTrigger,
} from "../../../../apps/web/src/components/ui/popover.tsx";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../../../../apps/web/src/components/ui/select.tsx";
import { Switch } from "../../../../apps/web/src/components/ui/switch.tsx";
import {
  Tooltip,
  TooltipPopup,
  TooltipTrigger,
} from "../../../../apps/web/src/components/ui/tooltip.tsx";
import { useExperimentalFeatureRpcPermission } from "../../../../apps/web/src/extensionApi.ts";
import { usePrimarySettings } from "../../../../apps/web/src/hooks/useSettings.ts";
import { getAppModelOptionsForInstance } from "../../../../apps/web/src/modelSelection.ts";
import {
  deriveProviderInstanceEntries,
  getDefaultProviderInstanceModel,
  resolveDefaultProviderModelSelection,
} from "../../../../apps/web/src/providerInstances.ts";
import type { ExperimentalWebThreadAccessoryProps } from "../../../../apps/web/src/product/WebFeature.ts";
import { useThreadShell } from "../../../../apps/web/src/state/entities.ts";
import { useEnvironmentProviders } from "../../../../apps/web/src/state/environments.ts";
import { isBotChat } from "../bots/botMenu.ts";
import { useTasksWebAccess } from "../environmentApi.ts";
import {
  approveThreadPlan,
  dismissThreadPlan,
  refreshPlanOrchestrator,
  resetThreadPlanOrchestrator,
  setThreadPlanOrchestrator,
  usePlanOrchestratorDefaults,
  useThreadPlanOrchestrator,
} from "./orchestratorData.ts";

const NO_SERVER_PROVIDERS = [] as const;

function phaseBadgeVariant(
  phase: PlanOrchestratorPhase,
): "info" | "warning" | "success" | "secondary" {
  switch (phase) {
    case "planning":
    case "reviewing":
      return "info";
    case "awaiting_approval":
      return "warning";
    case "executing":
      return "success";
    case "idle":
      return "secondary";
  }
}

export function PlanOrchestratorHeader({
  environmentId,
  threadId,
}: ExperimentalWebThreadAccessoryProps) {
  const gt = useGT();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const access = useTasksWebAccess(environmentId);
  const thread = useThreadShell(scopeThreadRef(environmentId, threadId));
  const defaultsSnapshot = usePlanOrchestratorDefaults(environmentId);
  const threadSnapshot = useThreadPlanOrchestrator(environmentId, threadId);
  const canWrite = useExperimentalFeatureRpcPermission(
    environmentId,
    PLAN_ORCHESTRATOR_RPC_METHODS.setThread,
  );
  const providersByEnvironment = useEnvironmentProviders();
  const settings = usePrimarySettings();
  const serverProviders = providersByEnvironment.get(environmentId) ?? NO_SERVER_PROVIDERS;
  const providers = useMemo(
    () => deriveProviderInstanceEntries(serverProviders),
    [serverProviders],
  );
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

  const fallbackSelection = useMemo<ModelSelection | null>(() => {
    const resolved = resolveDefaultProviderModelSelection(serverProviders, null);
    if (resolved) return resolved;
    const first = providers.find((entry) => entry.enabled);
    if (!first) return null;
    const model = getDefaultProviderInstanceModel(serverProviders, first.instanceId);
    return model ? { instanceId: first.instanceId, model } : null;
  }, [providers, serverProviders]);

  if (
    access.availability !== "enabled" ||
    threadSnapshot.unsupported ||
    defaultsSnapshot.unsupported ||
    !thread ||
    isBotChat({ environmentId, threadId }) ||
    !isPlanOrchestratorThread(thread)
  ) {
    return null;
  }

  const state = threadSnapshot.state;
  const defaults = defaultsSnapshot.defaults;
  const enabled = state?.enabled ?? false;
  const phase = state?.phase ?? "idle";
  const approvalId = state?.phase === "awaiting_approval" ? state.pendingApprovalId : null;
  const plannerModel = state?.plannerModel ?? defaults?.plannerModel ?? fallbackSelection;
  const executorModel = state?.executorModel ?? defaults?.executorModel ?? fallbackSelection;
  const approvalMode = state?.approvalMode ?? defaults?.approvalMode ?? "auto";
  const reviewAfterExecution =
    state?.reviewAfterExecution ?? defaults?.reviewAfterExecution ?? true;
  const view = orchestratorSettingsView(threadSnapshot, defaultsSnapshot);
  const canAct = view === "ready" && canWrite && !busy;
  const editable = canAct && plannerModel !== null && executorModel !== null;

  const phaseLabel =
    phase === "planning"
      ? gt`Planning`
      : phase === "awaiting_approval"
        ? gt`Plan ready`
        : phase === "executing"
          ? gt`Executing`
          : phase === "reviewing"
            ? gt`Reviewing`
            : gt`Orchestrator`;

  const apply = async (change: OrchestratorChange) => {
    if (!editable) return;
    setBusy(true);
    try {
      await setThreadPlanOrchestrator(
        environmentId,
        orchestratorSetInput(
          threadId,
          change,
          { thread: threadSnapshot, defaults: defaultsSnapshot },
          fallbackSelection,
        ),
        gt`Could not update orchestrator`,
      );
    } finally {
      setBusy(false);
    }
  };

  const renderPicker = (role: "planner" | "executor", current: ModelSelection | null) => {
    if (!current) {
      return <span className="text-xs text-muted-foreground">{gt`Configure a provider`}</span>;
    }
    const provider = providers.find((entry) => entry.instanceId === current.instanceId);
    const onChange = (next: ModelSelection) =>
      void apply(role === "planner" ? { plannerModel: next } : { executorModel: next });
    return (
      <div className="flex min-w-0 items-center gap-1">
        <ProviderModelPicker
          environmentId={environmentId}
          activeInstanceId={current.instanceId}
          model={current.model}
          lockedProvider={null}
          instanceEntries={providers}
          modelOptionsByInstance={models}
          disabled={!editable}
          onInstanceModelChange={(instanceId, model) => onChange({ instanceId, model })}
        />
        {provider ? (
          <TraitsPicker
            provider={provider.driverKind}
            instanceId={current.instanceId}
            models={provider.models}
            model={current.model}
            modelOptions={current.options}
            onModelOptionsChange={(options) =>
              onChange({
                instanceId: current.instanceId,
                model: current.model,
                ...(options ? { options } : {}),
              })
            }
            allowPromptInjectedEffort={false}
            disabled={!editable}
          />
        ) : null}
      </div>
    );
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Tooltip>
        <TooltipTrigger
          render={
            <PopoverTrigger
              render={
                enabled ? (
                  <button
                    type="button"
                    aria-label={gt`Orchestrator: ${{ phase: phaseLabel }}`}
                    className="inline-flex shrink-0 items-center gap-1 rounded-sm focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <Badge variant={phaseBadgeVariant(phase)} size="sm">
                      <LayersIcon aria-hidden="true" className="size-3" />
                      {phaseLabel}
                    </Badge>
                  </button>
                ) : (
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    aria-label={gt`Orchestrator settings`}
                  >
                    <LayersIcon aria-hidden="true" className="size-3.5 text-muted-foreground" />
                  </Button>
                )
              }
            />
          }
        />
        <TooltipPopup>
          {enabled && plannerModel && executorModel
            ? gt`${{ planner: plannerModel.model }} -> ${{ executor: executorModel.model }}`
            : gt`Orchestrator: off`}
        </TooltipPopup>
      </Tooltip>
      <PopoverPopup align="start" width="lg" className="max-w-sm">
        <div className="flex flex-col gap-3 px-4">
          <div className="flex items-center justify-between gap-2">
            <div className="min-w-0">
              <div className="text-sm font-medium text-foreground">{gt`Plan and Execute`}</div>
              <div className="text-xs text-muted-foreground">
                {enabled && state && phase !== "idle"
                  ? gt`Cycle ${{ current: Math.max(1, state.cycleCount) }} of ${{ max: state.maxCycles }}`
                  : gt`Route each message through planner and executor.`}
              </div>
            </div>
            <Switch
              checked={enabled}
              disabled={!editable}
              aria-label={gt`Enable orchestrator for this chat`}
              onCheckedChange={(checked) => void apply({ enabled: checked })}
            />
          </div>

          {view === "failed" ? (
            <div role="alert" className="flex items-center justify-between gap-2">
              <span className="text-xs text-destructive-foreground">
                {gt`Couldn't load orchestrator settings`}
              </span>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={() => {
                  setBusy(true);
                  void refreshPlanOrchestrator(environmentId, threadId).finally(() =>
                    setBusy(false),
                  );
                }}
              >
                {gt`Try again`}
              </Button>
            </div>
          ) : null}

          <div className="flex flex-col gap-2 border-t border-border/60 pt-3">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-muted-foreground">{gt`Planner`}</span>
              {renderPicker("planner", plannerModel)}
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-muted-foreground">{gt`Executor`}</span>
              {renderPicker("executor", executorModel)}
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-muted-foreground">{gt`Approval`}</span>
              <Select
                value={approvalMode}
                disabled={!editable}
                onValueChange={(value) => {
                  if (value === "auto" || value === "confirm") {
                    void apply({ approvalMode: value });
                  }
                }}
              >
                <SelectTrigger size="sm" aria-label={gt`Plan approval`}>
                  <SelectValue>
                    {approvalMode === "confirm" ? gt`Ask first` : gt`Auto-execute`}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup align="end" alignItemWithTrigger={false}>
                  <SelectItem value="auto">{gt`Auto-execute`}</SelectItem>
                  <SelectItem value="confirm">{gt`Ask before executing`}</SelectItem>
                </SelectPopup>
              </Select>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-muted-foreground">
                {gt`Review after execution`}
              </span>
              <Switch
                checked={reviewAfterExecution}
                disabled={!editable}
                aria-label={gt`Review after execution`}
                onCheckedChange={(checked) => void apply({ reviewAfterExecution: checked })}
              />
            </div>
          </div>

          {enabled && state && approvalId !== null ? (
            <div className="flex flex-col gap-2 border-t border-border/60 pt-3">
              <p className="text-xs text-foreground">
                {state.pendingPlanSummary ?? gt`A plan is ready to execute.`}
              </p>
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  disabled={!canAct}
                  onClick={() => {
                    setBusy(true);
                    void approveThreadPlan(
                      environmentId,
                      { threadId, approvalId },
                      gt`Could not start execution`,
                    ).finally(() => setBusy(false));
                  }}
                >
                  {gt`Execute plan`}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={!canAct}
                  onClick={() => {
                    setBusy(true);
                    void dismissThreadPlan(
                      environmentId,
                      { threadId, approvalId },
                      gt`Could not dismiss plan`,
                    ).finally(() => setBusy(false));
                  }}
                >
                  {gt`Dismiss`}
                </Button>
              </div>
            </div>
          ) : null}

          <div className="flex items-center justify-between gap-2 border-t border-border/60 pt-3">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => {
                setOpen(false);
                void navigate({ to: "/settings/$section", params: { section: "orchestrator" } });
              }}
            >
              <SettingsIcon aria-hidden="true" className="size-3.5" />
              {gt`Default settings`}
            </Button>
            {enabled && state && phase !== "idle" ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={!canAct}
                onClick={() => {
                  setBusy(true);
                  void resetThreadPlanOrchestrator(
                    environmentId,
                    threadId,
                    gt`Could not reset orchestrator`,
                  ).finally(() => setBusy(false));
                }}
              >
                <RotateCcwIcon aria-hidden="true" className="size-3.5" />
                {gt`Reset`}
              </Button>
            ) : null}
          </div>
        </div>
      </PopoverPopup>
    </Popover>
  );
}
