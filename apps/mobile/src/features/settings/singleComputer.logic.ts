import type { EnvironmentId } from "@t3tools/contracts";

/** The only computer in view, or the one the person picked while it is still in view. */
export function chosenComputer<Target extends { readonly environmentId: EnvironmentId }>(
  targets: ReadonlyArray<Target>,
  picked: EnvironmentId | null,
): Target | undefined {
  return targets.length === 1
    ? targets[0]
    : targets.find((target) => target.environmentId === picked);
}
