import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { EnvironmentId, ThreadId, type ModelSelection } from "@t3tools/contracts";
import {
  orchestratorSetInput,
  orchestratorSettingsView,
  type OrchestratorChange,
} from "@t3tools/tasks-client/orchestrator/orchestratorSettings";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { EmptyState } from "../../components/ui/EmptyState";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListRow } from "../../components/ui/ListRow";
import { ListSection } from "../../components/ui/ListSection";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { SheetScrollView } from "../../components/ui/SheetScrollView";
import { buildModelOptions, resolveNewTaskModelSelection } from "../../lib/modelOptions";
import { useEnvironmentServerConfig } from "../../state/entities";
import { LoadingSettings } from "../settings/components/SingleComputerSettings";
import { useTasksAccess } from "../tasks/tasksRpc";
import {
  approveThreadPlan,
  dismissThreadPlan,
  refreshPlanOrchestrator,
  resetThreadPlanOrchestrator,
  setThreadPlanOrchestrator,
  usePlanOrchestratorDefaults,
  useThreadPlanOrchestrator,
} from "./orchestratorData";
import { registerOrchestratorModelTarget } from "./orchestratorModelStore";

export type PlanOrchestratorParams = {
  readonly environmentId: string;
  readonly threadId: string;
  readonly projectId?: string;
};

export function PlanOrchestratorSheet({ route }: StaticScreenProps<PlanOrchestratorParams>) {
  const gt = useGT();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const environmentId = EnvironmentId.make(route.params.environmentId);
  const threadId = ThreadId.make(route.params.threadId);
  const access = useTasksAccess(environmentId);
  const defaultsSnapshot = usePlanOrchestratorDefaults(environmentId);
  const threadSnapshot = useThreadPlanOrchestrator(environmentId, threadId);
  const serverConfig = useEnvironmentServerConfig(environmentId);
  const [busy, setBusy] = useState(false);

  const state = threadSnapshot.state;
  const defaults = defaultsSnapshot.defaults;
  const modelOptions = buildModelOptions(
    serverConfig,
    state?.plannerModel ?? defaults?.plannerModel ?? null,
    undefined,
    null,
  );
  const fallback = resolveNewTaskModelSelection({
    draftSelection: null,
    projectDefaultSelection: null,
    stickySelection: null,
    modelOptions,
  });
  const plannerModel = state?.plannerModel ?? defaults?.plannerModel ?? fallback;
  const executorModel = state?.executorModel ?? defaults?.executorModel ?? fallback;
  const enabled = state?.enabled ?? false;
  const phase = state?.phase ?? "idle";
  const approvalId = state?.phase === "awaiting_approval" ? state.pendingApprovalId : null;
  const approvalMode = state?.approvalMode ?? defaults?.approvalMode ?? "auto";
  const reviewAfterExecution =
    state?.reviewAfterExecution ?? defaults?.reviewAfterExecution ?? true;

  const labelFor = (selection: ModelSelection | null) => {
    if (!selection) return gt`Not set`;
    const match = modelOptions.find(
      (option) =>
        option.selection.instanceId === selection.instanceId &&
        option.selection.model === selection.model,
    );
    return match ? match.label : selection.model;
  };

  const view = orchestratorSettingsView(threadSnapshot, defaultsSnapshot);
  const canWrite =
    view === "ready" && access?.canMutateAgents === true && !threadSnapshot.unsupported;
  const editable = canWrite && !busy && plannerModel !== null && executorModel !== null;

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
          fallback,
        ),
        gt`Could not update orchestrator`,
      );
    } finally {
      setBusy(false);
    }
  };

  const openPicker = (role: "planner" | "executor", current: ModelSelection | null) => {
    if (!editable) return;
    const targetKey = registerOrchestratorModelTarget({
      kind: "thread",
      environmentId,
      threadId,
      role,
      onSelect: (selection) => {
        void apply(role === "planner" ? { plannerModel: selection } : { executorModel: selection });
      },
    });
    navigation.navigate("OrchestratorModel", {
      targetKey,
      environmentId: String(environmentId),
      ...(route.params.projectId ? { projectId: route.params.projectId } : {}),
      ...(current ? { selection: current } : {}),
    });
  };

  const phaseText =
    phase === "planning"
      ? gt`Planning`
      : phase === "awaiting_approval"
        ? gt`Waiting for approval`
        : phase === "executing"
          ? gt`Executing`
          : phase === "reviewing"
            ? gt`Reviewing`
            : gt`Idle`;

  return (
    <SheetScrollView
      contentContainerClassName="gap-4 px-5 pt-4"
      contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
    >
      {threadSnapshot.unsupported ? (
        <EmptyState
          variant="plain"
          title={gt`Update required`}
          detail={gt`Update this computer's Puku server to use the Plan and Execute orchestrator.`}
        />
      ) : view === "failed" ? (
        <EmptyState
          variant="plain"
          title={gt`Couldn't load orchestrator settings`}
          detail={gt`Check the connection to this computer and try again.`}
          action={
            <Button
              tone="primary"
              label={gt`Try again`}
              loading={busy}
              onPress={() => {
                setBusy(true);
                void refreshPlanOrchestrator(environmentId, threadId).finally(() => setBusy(false));
              }}
            />
          }
        />
      ) : view === "loading" ? (
        <LoadingSettings />
      ) : (
        <>
          <ListSection>
            <ListToggleRow
              label={gt`Plan and Execute`}
              description={
                enabled && state && phase !== "idle"
                  ? gt`${{ phase: phaseText }} · Cycle ${{ current: Math.max(1, state.cycleCount) }} of ${{ max: state.maxCycles }}`
                  : gt`Route each message through planner and executor.`
              }
              value={enabled}
              disabled={!editable}
              onValueChange={(next) => void apply({ enabled: next })}
            />
          </ListSection>

          <ListSection title={gt`Models`}>
            <ListRow
              label={gt`Planner`}
              detail={labelFor(plannerModel)}
              disabled={!editable}
              onPress={() => openPicker("planner", plannerModel)}
            />
            <View className="ml-4 h-px bg-border-subtle" />
            <ListRow
              label={gt`Executor`}
              detail={labelFor(executorModel)}
              disabled={!editable}
              onPress={() => openPicker("executor", executorModel)}
            />
          </ListSection>

          <ListSection title={gt`Plan approval`}>
            <ListChoiceRow
              label={gt`Auto-execute`}
              selected={approvalMode === "auto"}
              disabled={!editable}
              onPress={() => void apply({ approvalMode: "auto" })}
            />
            <ListChoiceRow
              label={gt`Ask before executing`}
              selected={approvalMode === "confirm"}
              separated
              disabled={!editable}
              onPress={() => void apply({ approvalMode: "confirm" })}
            />
          </ListSection>

          <ListSection>
            <ListToggleRow
              label={gt`Review after execution`}
              value={reviewAfterExecution}
              disabled={!editable}
              onValueChange={(next) => void apply({ reviewAfterExecution: next })}
            />
          </ListSection>

          {enabled && state && approvalId !== null ? (
            <ListSection title={gt`Pending plan`}>
              <View className="gap-3 p-4">
                <Text className="text-sm text-foreground">
                  {state.pendingPlanSummary ?? gt`A plan is ready to execute.`}
                </Text>
                <View className="flex-row gap-2">
                  <Button
                    label={gt`Execute plan`}
                    disabled={!canWrite || busy}
                    onPress={() => {
                      setBusy(true);
                      void approveThreadPlan(
                        environmentId,
                        { threadId, approvalId },
                        gt`Could not start execution`,
                      ).finally(() => setBusy(false));
                    }}
                  />
                  <Button
                    label={gt`Dismiss`}
                    disabled={!canWrite || busy}
                    onPress={() => {
                      setBusy(true);
                      void dismissThreadPlan(
                        environmentId,
                        { threadId, approvalId },
                        gt`Could not dismiss plan`,
                      ).finally(() => setBusy(false));
                    }}
                  />
                </View>
              </View>
            </ListSection>
          ) : null}

          {enabled && state && phase !== "idle" ? (
            <Button
              label={gt`Reset cycle`}
              disabled={!canWrite || busy}
              onPress={() => {
                setBusy(true);
                void resetThreadPlanOrchestrator(
                  environmentId,
                  threadId,
                  gt`Could not reset orchestrator`,
                ).finally(() => setBusy(false));
              }}
            />
          ) : null}
        </>
      )}
    </SheetScrollView>
  );
}
