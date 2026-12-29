import { useNavigation } from "@react-navigation/native";
import type { EnvironmentId, ModelSelection } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { EmptyState } from "../../components/ui/EmptyState";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListRow } from "../../components/ui/ListRow";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { useEnvironmentServerConfig } from "../../state/entities";
import { buildModelOptions } from "../../lib/modelOptions";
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
  refreshPlanOrchestratorDefaults,
  updatePlanOrchestratorDefaults,
  usePlanOrchestratorDefaults,
} from "./orchestratorData";
import { registerOrchestratorModelTarget } from "./orchestratorModelStore";

const CYCLE_OPTIONS = [1, 2, 3, 4, 6, 8, 10] as const;

export function SettingsOrchestratorRouteScreen() {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const environmentMenu = useSettingsEnvironmentMenu();
  return (
    <View className="flex-1 bg-screen">
      <SettingsScreen title={gt`Orchestrator`} menus={[environmentMenu]}>
        <ScrollView
          contentInsetAdjustmentBehavior="automatic"
          showsVerticalScrollIndicator={false}
          className="flex-1 bg-screen"
          contentContainerClassName="gap-4 px-5 pt-4"
          contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
        >
          <SingleComputerSettings
            emptyDetail={gt`Connect a computer to configure dual-model orchestration.`}
            content={OrchestratorSettings}
          />
        </ScrollView>
      </SettingsScreen>
    </View>
  );
}

function OrchestratorSettings({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const navigation = useNavigation();
  const access = useTasksAccess(environmentId);
  const snapshot = usePlanOrchestratorDefaults(environmentId);
  const serverConfig = useEnvironmentServerConfig(environmentId);
  const [saving, setSaving] = useState(false);
  const [retrying, setRetrying] = useState(false);

  const defaults = snapshot.defaults;
  const plannerModel = defaults?.plannerModel ?? null;
  const executorModel = defaults?.executorModel ?? null;
  const modelOptions = buildModelOptions(
    serverConfig,
    plannerModel ?? executorModel,
    undefined,
    null,
  );
  const labelFor = (selection: ModelSelection | null) => {
    if (!selection) return gt`Not set`;
    const match = modelOptions.find(
      (option) =>
        option.selection.instanceId === selection.instanceId &&
        option.selection.model === selection.model,
    );
    return match ? match.label : selection.model;
  };

  const editable =
    defaults !== null && access?.canMutateAgents === true && !snapshot.unsupported && !saving;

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

  const openModelPicker = (role: "planner" | "executor", current: ModelSelection | null) => {
    if (!editable) return;
    const targetKey = registerOrchestratorModelTarget({
      kind: "defaults",
      environmentId,
      role,
      onSelect: (selection) => {
        void save(role === "planner" ? { plannerModel: selection } : { executorModel: selection });
      },
    });
    navigation.navigate("OrchestratorModel", {
      targetKey,
      environmentId: String(environmentId),
      ...(current === null ? {} : { selection: current }),
    });
  };

  const retry = async () => {
    setRetrying(true);
    await refreshPlanOrchestratorDefaults(environmentId);
    setRetrying(false);
  };

  if (snapshot.unsupported || access?.availability === "unavailable")
    return (
      <EmptyState
        variant="plain"
        title={gt`Update required`}
        detail={gt`Update this computer's Puku server to use the Plan and Execute orchestrator.`}
      />
    );
  if (defaults === null) {
    return snapshot.failed ? (
      <EmptyState
        variant="plain"
        title={gt`Couldn't load orchestrator settings`}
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
    ) : (
      <LoadingSettings />
    );
  }

  return (
    <>
      <Text textRole="footnote" className="px-1 text-foreground-muted">
        {gt`Pair a strong planning model with a faster execution model. The planner investigates read-only, writes a plan, hands execution to the executor, and reviews the result.`}
      </Text>

      <SettingsSection title={gt`Models`}>
        <ListRow
          label={gt`Planner model`}
          description={gt`Plans read-only and reviews completed cycles.`}
          detail={labelFor(plannerModel)}
          disabled={!editable}
          onPress={() => openModelPicker("planner", plannerModel)}
        />
        <View className="ml-4 h-px bg-border-subtle" />
        <ListRow
          label={gt`Executor model`}
          description={gt`Executes handed-off plans and runs checks.`}
          detail={labelFor(executorModel)}
          disabled={!editable}
          onPress={() => openModelPicker("executor", executorModel)}
        />
      </SettingsSection>

      <SettingsSection title={gt`Plan approval`}>
        <ListChoiceRow
          label={gt`Auto-execute`}
          description={gt`Start the executor as soon as the planner hands off a plan.`}
          selected={defaults.approvalMode === "auto"}
          disabled={!editable}
          onPress={() => void save({ approvalMode: "auto" })}
        />
        <ListChoiceRow
          label={gt`Ask before executing`}
          description={gt`Pause with an approval card before running the executor.`}
          selected={defaults.approvalMode === "confirm"}
          separated
          disabled={!editable}
          onPress={() => void save({ approvalMode: "confirm" })}
        />
      </SettingsSection>

      <SettingsSection title={gt`Execution flow`}>
        <SettingsSwitchRow
          label={gt`Review after execution`}
          subtitle={gt`Send execution results back to the planner for review.`}
          value={defaults.reviewAfterExecution}
          disabled={!editable}
          onValueChange={(value) => void save({ reviewAfterExecution: value })}
        />
        <SettingsSwitchRow
          label={gt`Enable by default for new chats`}
          subtitle={gt`Automatically pair planner and executor on new ordinary chats.`}
          value={defaults.defaultEnabled}
          disabled={!editable || plannerModel === null || executorModel === null}
          onValueChange={(value) => void save({ defaultEnabled: value })}
        />
      </SettingsSection>

      <SettingsSection title={gt`Max cycles per message`}>
        {CYCLE_OPTIONS.map((count, index) => (
          <ListChoiceRow
            key={count}
            label={String(count)}
            selected={defaults.maxCycles === count}
            separated={index > 0}
            disabled={!editable}
            onPress={() => void save({ maxCycles: count })}
          />
        ))}
      </SettingsSection>
    </>
  );
}
