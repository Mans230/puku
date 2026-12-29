import { useState } from "react";
import { PLAN_ORCHESTRATOR_RPC_METHODS } from "@t3tools/tasks-contracts/v1";
import { useGT } from "gt-react";
import {
  CheckCircle2Icon,
  CircleAlertIcon,
  LayersIcon,
  PlayIcon,
  RotateCcwIcon,
} from "lucide-react";

import { Badge } from "../../../../apps/web/src/components/ui/badge.tsx";
import { Button } from "../../../../apps/web/src/components/ui/button.tsx";
import { useExperimentalFeatureRpcPermission } from "../../../../apps/web/src/extensionApi.ts";
import type { ExperimentalWebNotificationCardProps } from "../../../../apps/web/src/product/WebFeature.ts";
import { formatShortTimestamp } from "../../../../apps/web/src/timestampFormat.ts";
import {
  approveThreadPlan,
  dismissThreadPlan,
  useThreadPlanOrchestrator,
} from "./orchestratorData.ts";

export function PlanOrchestratorNotificationCard(props: ExperimentalWebNotificationCardProps) {
  const gt = useGT();
  const [busy, setBusy] = useState(false);
  const { notification } = props;
  const threadId = notification.threadId;
  const live = useThreadPlanOrchestrator(props.environmentId, threadId);
  const canWrite = useExperimentalFeatureRpcPermission(
    props.environmentId,
    PLAN_ORCHESTRATOR_RPC_METHODS.approvePlan,
  );
  if (notification.source.kind !== "plan_orchestrator") return null;
  const { source } = notification;
  // The buttons act on the plan this card shows, never on one that replaced it.
  const approvalId =
    source.step === "awaiting_approval" &&
    source.approvalId !== undefined &&
    live.state?.phase === "awaiting_approval" &&
    live.state.pendingApprovalId === source.approvalId
      ? source.approvalId
      : null;

  const Icon =
    notification.outcome === "failed"
      ? CircleAlertIcon
      : source.step === "completed"
        ? CheckCircle2Icon
        : source.step === "handoff_to_executor"
          ? PlayIcon
          : source.step === "handback_to_planner"
            ? RotateCcwIcon
            : LayersIcon;

  const title =
    source.step === "handoff_to_executor"
      ? gt`Handed off to ${{ model: source.executorModel?.model ?? gt`executor` }}`
      : source.step === "awaiting_approval"
        ? gt`Plan ready for approval`
        : source.step === "handback_to_planner"
          ? gt`Handed back to ${{ model: source.plannerModel?.model ?? gt`planner` }} for review`
          : source.step === "completed"
            ? gt`Execution finished`
            : notification.summary;

  return (
    <div
      data-v2-item-type="notification"
      className="flex flex-col gap-2 rounded-md border border-border/70 px-3 py-2"
    >
      <div className="flex min-w-0 items-center gap-2 text-xs">
        <Icon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate font-medium text-foreground">{title}</span>
        <Badge variant="secondary" size="sm">
          {gt`Cycle ${{ cycle: source.cycle }}`}
        </Badge>
        <span className="shrink-0 font-mono text-3xs text-muted-foreground/80">
          {formatShortTimestamp(props.createdAt, props.timestampFormat)}
        </span>
      </div>
      {notification.detail ? (
        <details className="text-xs" open={approvalId !== null}>
          <summary className="cursor-pointer select-none text-muted-foreground">
            {source.step === "handback_to_planner" ? gt`View handback note` : gt`View plan`}
          </summary>
          <div className="mt-1.5 border-t border-border/50 pt-1.5">
            {props.renderMarkdown(notification.detail)}
          </div>
        </details>
      ) : null}
      {approvalId !== null ? (
        <div className="flex items-center gap-2 pt-0.5">
          <Button
            type="button"
            size="sm"
            disabled={!canWrite || busy}
            onClick={() => {
              setBusy(true);
              void approveThreadPlan(
                props.environmentId,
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
            disabled={!canWrite || busy}
            onClick={() => {
              setBusy(true);
              void dismissThreadPlan(
                props.environmentId,
                { threadId, approvalId },
                gt`Could not dismiss plan`,
              ).finally(() => setBusy(false));
            }}
          >
            {gt`Dismiss`}
          </Button>
        </div>
      ) : null}
    </div>
  );
}
