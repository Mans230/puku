import type { TaskAgent } from "@t3tools/tasks-contracts/v1";
import {
  DEFAULT_PROVIDER_INTERACTION_MODE,
  DEFAULT_RUNTIME_MODE,
  ProviderInteractionMode,
  RuntimeMode,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

const RUNTIME_MODE_RANK: Record<RuntimeMode, number> = {
  "approval-required": 0,
  "auto-accept-edits": 1,
  auto: 2,
  "full-access": 3,
};
const INTERACTION_MODE_RANK: Record<ProviderInteractionMode, number> = { plan: 0, default: 1 };

/** The modes a run works in. */
export const RunModes = Schema.Struct({
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
});
export type RunModes = typeof RunModes.Type;

export function agentRunModes(config: TaskAgent["config"]): RunModes {
  return {
    runtimeMode: config.runtimeMode ?? DEFAULT_RUNTIME_MODE,
    interactionMode: config.interactionMode ?? DEFAULT_PROVIDER_INTERACTION_MODE,
  };
}

/** Keep the stricter choice on each axis, even if neither pair is strictly narrower. */
export function intersectRunModes(a: RunModes, b: RunModes): RunModes {
  return {
    runtimeMode:
      RUNTIME_MODE_RANK[a.runtimeMode] <= RUNTIME_MODE_RANK[b.runtimeMode]
        ? a.runtimeMode
        : b.runtimeMode,
    interactionMode:
      INTERACTION_MODE_RANK[a.interactionMode] <= INTERACTION_MODE_RANK[b.interactionMode]
        ? a.interactionMode
        : b.interactionMode,
  };
}

/** Which of the target's modes is broader than the ceiling's, or null when it fits. */
export function broaderRunMode(
  target: RunModes,
  ceiling: RunModes,
): "runtimeMode" | "interactionMode" | null {
  if (RUNTIME_MODE_RANK[target.runtimeMode] > RUNTIME_MODE_RANK[ceiling.runtimeMode]) {
    return "runtimeMode";
  }
  if (
    INTERACTION_MODE_RANK[target.interactionMode] > INTERACTION_MODE_RANK[ceiling.interactionMode]
  ) {
    return "interactionMode";
  }
  return null;
}
