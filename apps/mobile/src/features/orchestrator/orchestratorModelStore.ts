import type { EnvironmentId, ModelSelection, ThreadId } from "@t3tools/contracts";

export type OrchestratorModelTarget =
  | {
      readonly kind: "defaults";
      readonly environmentId: EnvironmentId;
      readonly role: "planner" | "executor";
      readonly onSelect: (selection: ModelSelection) => void;
    }
  | {
      readonly kind: "thread";
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
      readonly role: "planner" | "executor";
      readonly onSelect: (selection: ModelSelection) => void;
    };

const targets = new Map<string, OrchestratorModelTarget>();
let nextId = 1;

export function registerOrchestratorModelTarget(target: OrchestratorModelTarget): string {
  const key = `orch-model-${nextId++}`;
  targets.set(key, target);
  return key;
}

export function getOrchestratorModelTarget(key: string): OrchestratorModelTarget | undefined {
  return targets.get(key);
}

export function forgetOrchestratorModelTarget(key: string): void {
  targets.delete(key);
}
