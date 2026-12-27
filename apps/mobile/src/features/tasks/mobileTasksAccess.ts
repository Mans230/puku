import {
  resolveTasksWebAccess,
  type TasksWebAccess,
  type TasksWebAvailability,
} from "@t3tools/tasks-client/rpc";

// The capability probe can succeed for a read-only session. Keep the same snapshot until
// availability or the host's permission changes, including when a device is downgraded.
const access = {
  loading: resolveTasksWebAccess({ availability: "loading" }),
  unavailable: resolveTasksWebAccess({ availability: "unavailable" }),
  enabled: resolveTasksWebAccess({ availability: "enabled" }),
};
const readOnly: TasksWebAccess = {
  ...access.enabled,
  canMutateTasks: false,
  canMutateAgents: false,
  canMutateAutomations: false,
};

export function mobileTasksAccess(
  availability: TasksWebAvailability | null,
  canOperate: boolean,
): TasksWebAccess | null {
  if (availability === null) return null;
  return availability === "enabled" && !canOperate ? readOnly : access[availability];
}
