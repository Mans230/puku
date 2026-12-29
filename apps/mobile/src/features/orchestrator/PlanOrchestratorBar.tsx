import { useNavigation } from "@react-navigation/native";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { SymbolView } from "../../components/ui/AppSymbol";
import { useTasksAccess } from "../tasks/tasksRpc";
import {
  approveThreadPlan,
  dismissThreadPlan,
  useThreadPlanOrchestrator,
} from "./orchestratorData";

export function PlanOrchestratorBar(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly projectId?: ProjectId | null;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const access = useTasksAccess(props.environmentId);
  const snapshot = useThreadPlanOrchestrator(props.environmentId, props.threadId);
  const [busy, setBusy] = useState(false);

  const state = snapshot.state;
  if (!state || !state.enabled || snapshot.unsupported) return null;

  const phaseLabel =
    state.phase === "planning"
      ? gt`Planning`
      : state.phase === "awaiting_approval"
        ? gt`Plan ready`
        : state.phase === "executing"
          ? gt`Executing`
          : state.phase === "reviewing"
            ? gt`Reviewing`
            : gt`Orchestrator`;

  const subtitle =
    state.phase === "idle"
      ? gt`${{ planner: state.plannerModel.model }} -> ${{ executor: state.executorModel.model }}`
      : gt`Cycle ${{ current: Math.max(1, state.cycleCount) }} of ${{ max: state.maxCycles }}`;

  const approvalId = state.phase === "awaiting_approval" ? state.pendingApprovalId : null;
  const canWrite = access?.canMutateAgents === true && !busy;

  return (
    <View className="mx-3 mb-2 rounded-2xl border border-border bg-grouped-card px-3 py-2">
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`Open orchestrator settings`}
        onPress={() =>
          navigation.navigate("PlanOrchestrator", {
            environmentId: String(props.environmentId),
            threadId: String(props.threadId),
            ...(props.projectId ? { projectId: String(props.projectId) } : {}),
          })
        }
        className="flex-row items-center gap-2 active:opacity-70"
      >
        <SymbolView
          name="arrow.triangle.branch"
          size={16}
          tintColorClassName="accent-foreground-muted"
          type="monochrome"
        />
        <View className="min-w-0 flex-1">
          <Text className="text-xs font-t3-semibold text-foreground" numberOfLines={1}>
            {phaseLabel}
          </Text>
          <Text className="text-3xs text-foreground-muted" numberOfLines={1}>
            {subtitle}
          </Text>
        </View>
      </Pressable>
      {approvalId !== null ? (
        <View className="mt-2 flex-row gap-2">
          <Button
            label={gt`Execute plan`}
            disabled={!canWrite}
            onPress={() => {
              setBusy(true);
              void approveThreadPlan(
                props.environmentId,
                { threadId: props.threadId, approvalId },
                gt`Could not start execution`,
              ).finally(() => setBusy(false));
            }}
          />
          <Button
            label={gt`Dismiss`}
            disabled={!canWrite}
            onPress={() => {
              setBusy(true);
              void dismissThreadPlan(
                props.environmentId,
                { threadId: props.threadId, approvalId },
                gt`Could not dismiss plan`,
              ).finally(() => setBusy(false));
            }}
          />
        </View>
      ) : null}
    </View>
  );
}
