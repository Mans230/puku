import type { MessageId, ModelSelection } from "@t3tools/contracts";
import type { PlanOrchestratorApprovalMode } from "@t3tools/tasks-contracts/v1";

export const PLAN_ORCH_EXEC_PREFIX = "plan-orch:exec:";
export const PLAN_ORCH_APPROVE_PREFIX = "plan-orch:approve:";
export const PLAN_ORCH_REVIEW_PREFIX = "plan-orch:review:";

export const isPlanOrchestratorExecMessage = (id: MessageId): boolean =>
  id.startsWith(PLAN_ORCH_EXEC_PREFIX) || id.startsWith(PLAN_ORCH_APPROVE_PREFIX);

export const isPlanOrchestratorReviewMessage = (id: MessageId): boolean =>
  id.startsWith(PLAN_ORCH_REVIEW_PREFIX);

export const isPlanOrchestratorMessage = (id: MessageId): boolean =>
  isPlanOrchestratorExecMessage(id) || isPlanOrchestratorReviewMessage(id);

export const formatModelLabel = (selection: ModelSelection): string => selection.model;

export function planFingerprint(text: string): string {
  let hash = 2166136261;
  for (let index = 0; index < text.length; index++) {
    hash = Math.imul(hash ^ text.charCodeAt(index), 16777619) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

export function extractPlanSummary(plan: string, provided?: string | null): string {
  const trimmed = provided?.trim();
  if (trimmed) return trimmed.length > 160 ? `${trimmed.slice(0, 159)}...` : trimmed;
  for (const rawLine of plan.split(/\r?\n/)) {
    const line = rawLine.replace(/^#+\s*/, "").trim();
    if (line.length > 0) {
      return line.length > 160 ? `${line.slice(0, 159)}...` : line;
    }
  }
  return "Plan ready for execution";
}

export function clipReportText(text: string, max = 6_000): string {
  const trimmed = text.trim();
  if (trimmed.length <= max) return trimmed;
  return `${trimmed.slice(0, max - 3)}...`;
}

export function plannerTurnContextText(input: {
  readonly executorLabel: string;
  readonly approvalMode: PlanOrchestratorApprovalMode;
  readonly cycleCount: number;
  readonly maxCycles: number;
  readonly isReview: boolean;
}): string {
  const handoffBehavior =
    input.approvalMode === "confirm"
      ? "The user will review and approve the plan before execution starts."
      : `Puku will automatically hand the plan to the execution model (${input.executorLabel}) as soon as your turn ends.`;
  if (input.isReview) {
    return [
      `You are the Planning & Review model in a dual-model Plan + Execute session paired with ${input.executorLabel}.`,
      `This is a review turn (cycle ${input.cycleCount} of ${input.maxCycles}). Work read-only: do not edit files or make side-effecting changes.`,
      "Compare what the execution model did and reported against the plan and the user's request.",
      "- If the work is complete and verified, summarize the outcome concisely and end your turn without calling orchestrator_handoff_plan.",
      input.cycleCount < input.maxCycles
        ? `- If fixes, missing steps, or follow-up edits are needed, write a self-contained follow-up plan (exact files, changes, verification commands, and pitfalls), call orchestrator_handoff_plan, and end your turn. ${handoffBehavior}`
        : "- The maximum cycle limit has been reached. Do not call orchestrator_handoff_plan; summarize what is done and what remains for the user.",
    ].join("\n");
  }
  return [
    `You are the Planning model in a dual-model Plan + Execute session paired with ${input.executorLabel}.`,
    "Investigate read-only: do not edit files or perform side-effecting changes during this turn.",
    "- If the user's request is a question, explanation, or requires no changes, answer directly and end your turn without calling orchestrator_handoff_plan.",
    `- If work needs to be carried out (code edits, commands, file changes), write a clear, self-contained plan with ordered steps, exact files and symbols, verification commands, and "Re-plan if:" conditions. Then call orchestrator_handoff_plan with the full plan and a short summary, and immediately end your turn. ${handoffBehavior}`,
  ].join("\n");
}

/** For a planning or review turn still running after the orchestrator was reset or turned off. */
export const detachedPlannerTurnContextText = (): string =>
  [
    "This turn started as a read-only planning turn of a Plan + Execute session that the user has since reset or turned off.",
    "Stay read-only: do not edit files or make side-effecting changes, and do not call orchestrator_handoff_plan.",
    "Tell the user what you found and what remains, then end your turn.",
  ].join("\n");

export function executorTurnContextText(input: {
  readonly plannerLabel: string;
  readonly cycle: number;
  readonly maxCycles: number;
  readonly reviewAfterExecution: boolean;
}): string {
  const afterFinish = input.reviewAfterExecution
    ? `When you finish (or if you hit a blocker), call orchestrator_handback with a concise status and verification report so ${input.plannerLabel} can review your work.`
    : `Call orchestrator_handback only if you hit a blocker, need a design decision, or trigger a "Re-plan if:" condition so ${input.plannerLabel} can revise the plan.`;
  return [
    `You are the Execution model in a dual-model Plan + Execute session paired with ${input.plannerLabel} (cycle ${input.cycle} of ${input.maxCycles}).`,
    "Carry out the handed-off plan carefully and in order, then run the verification steps it specifies.",
    "Do not invent unrequested scope. If something the plan assumed is missing, a verification fails twice, or a design decision is needed, stop instead of guessing.",
    afterFinish,
  ].join("\n");
}

export function formatExecutionPrompt(input: {
  readonly plan: string;
  readonly cycle: number;
  readonly maxCycles: number;
}): string {
  return [
    `Execute the following plan (cycle ${input.cycle} of ${input.maxCycles}):`,
    "",
    input.plan.trim(),
  ].join("\n");
}

export function formatReviewPrompt(input: {
  readonly lastPlan: string | null;
  readonly handbackReason: string | null;
  readonly executorOutput: string;
  readonly cycle: number;
  readonly maxCycles: number;
}): string {
  const parts = [`[plan review] Execution cycle ${input.cycle} of ${input.maxCycles} finished.`];
  if (input.handbackReason) {
    parts.push("", "Handback note from execution model:", input.handbackReason);
  }
  if (input.executorOutput.trim().length > 0) {
    parts.push("", "Execution model summary:", clipReportText(input.executorOutput));
  }
  if (input.lastPlan && input.lastPlan.trim().length > 0) {
    parts.push("", "Plan that was handed off:", clipReportText(input.lastPlan, 8_000));
  }
  parts.push(
    "",
    "Review what was done and verified against the plan. If complete, report the final outcome without calling orchestrator_handoff_plan. Otherwise hand off a corrected follow-up plan.",
  );
  return parts.join("\n");
}
