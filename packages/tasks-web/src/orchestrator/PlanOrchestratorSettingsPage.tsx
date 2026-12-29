import { useMemo, useState } from "react";
import type { ModelSelection } from "@t3tools/contracts";
import { PLAN_ORCHESTRATOR_RPC_METHODS } from "@t3tools/tasks-contracts/v1";
import { useGT } from "gt-react";

import { ProviderModelPicker } from "../../../../apps/web/src/components/chat/ProviderModelPicker.tsx";
import { TraitsPicker } from "../../../../apps/web/src/components/chat/TraitsPicker.tsx";
import { useSettingsScope } from "../../../../apps/web/src/components/settings/SettingsScopeContext.tsx";
import {
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "../../../../apps/web/src/components/settings/settingsLayout.tsx";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../../../../apps/web/src/components/ui/select.tsx";
import { Switch } from "../../../../apps/web/src/components/ui/switch.tsx";
import { useExperimentalFeatureRpcPermission } from "../../../../apps/web/src/extensionApi.ts";
import { usePrimarySettings } from "../../../../apps/web/src/hooks/useSettings.ts";
import { getAppModelOptionsForInstance } from "../../../../apps/web/src/modelSelection.ts";
import {
  deriveProviderInstanceEntries,
  getDefaultProviderInstanceModel,
  resolveDefaultProviderModelSelection,
} from "../../../../apps/web/src/providerInstances.ts";
import { useEnvironmentProviders } from "../../../../apps/web/src/state/environments.ts";
import { useTasksWebAccess } from "../environmentApi.ts";
import { updatePlanOrchestratorDefaults, usePlanOrchestratorDefaults } from "./orchestratorData.ts";

const CYCLE_OPTIONS = [1, 2, 3, 4, 6, 8, 10] as const;
const NO_SERVER_PROVIDERS = [] as const;

export function PlanOrchestratorSettingsPage() {
  const gt = useGT();
  const { environment } = useSettingsScope();
  const environmentId = environment?.environmentId ?? null;
  if (environmentId === null) {
    return (
      <SettingsPageContainer>
        <p className="px-3 text-sm text-muted-foreground sm:px-4">
          {gt`Connect a computer to configure dual-model orchestration.`}
        </p>
      </SettingsPageContainer>
    );
  }
  return <PlanOrchestratorSettingsContent key={environmentId} environmentId={environmentId} />;
}

function PlanOrchestratorSettingsContent({
  environmentId,
}: {
  readonly environmentId: NonNullable<
    ReturnType<typeof useSettingsScope>["environment"]
  >["environmentId"];
}) {
  const gt = useGT();
  const access = useTasksWebAccess(environmentId);
  const snapshot = usePlanOrchestratorDefaults(environmentId);
  const canWrite = useExperimentalFeatureRpcPermission(
    environmentId,
    PLAN_ORCHESTRATOR_RPC_METHODS.updateDefaults,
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
  const [saving, setSaving] = useState(false);

  const fallbackSelection = useMemo<ModelSelection | null>(() => {
    const resolved = resolveDefaultProviderModelSelection(serverProviders, null);
    if (resolved) return resolved;
    const first = providers.find((entry) => entry.enabled);
    if (!first) return null;
    const model = getDefaultProviderInstanceModel(serverProviders, first.instanceId);
    return model ? { instanceId: first.instanceId, model } : null;
  }, [providers, serverProviders]);

  const defaults = snapshot.defaults;
  const plannerModel = defaults?.plannerModel ?? null;
  const executorModel = defaults?.executorModel ?? null;
  const effectivePlanner = plannerModel ?? fallbackSelection;
  const effectiveExecutor = executorModel ?? fallbackSelection;
  const editable =
    access.availability === "enabled" &&
    !snapshot.unsupported &&
    defaults !== null &&
    canWrite &&
    !saving;

  const save = async (patch: Parameters<typeof updatePlanOrchestratorDefaults>[1]) => {
    setSaving(true);
    try {
      await updatePlanOrchestratorDefaults(
        environmentId,
        patch,
        gt`Could not save orchestrator settings`,
      );
    } finally {
      setSaving(false);
    }
  };

  const renderModelPicker = (
    role: "planner" | "executor",
    current: ModelSelection | null,
    configured: boolean,
  ) => {
    if (!current) {
      return (
        <span className="text-sm text-muted-foreground">{gt`Configure a provider first`}</span>
      );
    }
    const provider = providers.find((entry) => entry.instanceId === current.instanceId);
    const onChange = (next: ModelSelection) =>
      void save(role === "planner" ? { plannerModel: next } : { executorModel: next });
    return (
      <div className="flex items-center gap-1">
        {!configured ? (
          <span className="me-1 text-xs text-muted-foreground">{gt`Not set`}</span>
        ) : null}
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
          />
        ) : null}
      </div>
    );
  };

  return (
    <SettingsPageContainer>
      {snapshot.unsupported ? (
        <p className="px-3 text-sm text-muted-foreground sm:px-4">
          {gt`Update this computer's Puku server to use the Plan and Execute orchestrator.`}
        </p>
      ) : (
        <div className="flex flex-col gap-6">
          <p className="max-w-2xl px-3 text-xs leading-normal text-muted-foreground/80 sm:px-4">
            {gt`Pair a strong planning model with a faster execution model. The planner investigates read-only, writes a self-contained plan, hands execution to the executor, and reviews the result.`}
          </p>

          <SettingsSection title={gt`Models`}>
            <SettingsRow
              title={gt`Planner model`}
              description={gt`Plans tasks read-only and reviews completed execution cycles.`}
              control={renderModelPicker("planner", effectivePlanner, plannerModel !== null)}
            />
            <SettingsRow
              title={gt`Executor model`}
              description={gt`Carries out handed-off plans and runs verification checks.`}
              control={renderModelPicker("executor", effectiveExecutor, executorModel !== null)}
            />
          </SettingsSection>

          <SettingsSection title={gt`Execution flow`}>
            <SettingsRow
              title={gt`Plan approval`}
              description={gt`Choose whether plans run immediately or wait for your approval first.`}
              control={
                <Select
                  value={defaults?.approvalMode ?? "auto"}
                  disabled={!editable}
                  onValueChange={(value) => {
                    if (value === "auto" || value === "confirm") {
                      void save({ approvalMode: value });
                    }
                  }}
                >
                  <SelectTrigger size="sm" aria-label={gt`Plan approval`}>
                    <SelectValue>
                      {defaults?.approvalMode === "confirm"
                        ? gt`Ask before executing`
                        : gt`Auto-execute`}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup align="end" alignItemWithTrigger={false}>
                    <SelectItem value="auto">{gt`Auto-execute`}</SelectItem>
                    <SelectItem value="confirm">{gt`Ask before executing`}</SelectItem>
                  </SelectPopup>
                </Select>
              }
            />
            <SettingsRow
              title={gt`Review after execution`}
              description={gt`Send execution results back to the planner for verification and follow-up plans.`}
              control={
                <Switch
                  checked={defaults?.reviewAfterExecution ?? false}
                  disabled={!editable}
                  aria-label={gt`Review after execution`}
                  onCheckedChange={(checked) => void save({ reviewAfterExecution: checked })}
                />
              }
            />
            <SettingsRow
              title={gt`Max cycles per message`}
              description={gt`Maximum plan and execute rounds before stopping automatically.`}
              control={
                <Select
                  value={String(defaults?.maxCycles ?? 4)}
                  disabled={!editable}
                  onValueChange={(value) => {
                    const parsed = Number(value);
                    if (Number.isInteger(parsed)) void save({ maxCycles: parsed });
                  }}
                >
                  <SelectTrigger size="sm" aria-label={gt`Max cycles per message`}>
                    <SelectValue>{String(defaults?.maxCycles ?? 4)}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup align="end" alignItemWithTrigger={false}>
                    {CYCLE_OPTIONS.map((count) => (
                      <SelectItem key={count} value={String(count)}>
                        {String(count)}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              }
            />
            <SettingsRow
              title={gt`Enable by default for new chats`}
              description={gt`Automatically pair the planner and executor on new ordinary chats.`}
              control={
                <Switch
                  checked={defaults?.defaultEnabled ?? false}
                  disabled={!editable || plannerModel === null || executorModel === null}
                  aria-label={gt`Enable by default for new chats`}
                  onCheckedChange={(checked) => void save({ defaultEnabled: checked })}
                />
              }
            />
          </SettingsSection>
        </div>
      )}
    </SettingsPageContainer>
  );
}

export default PlanOrchestratorSettingsPage;
