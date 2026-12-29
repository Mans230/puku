import type { SharedMemoryVersion } from "@t3tools/tasks-contracts/v1";

/** Names the project as well, because two projects can keep a fact under the same topic. */
export const sharedMemoryHeading = (
  slot: string,
  scope: string,
  { subjectKey, versionNumber }: Pick<SharedMemoryVersion, "subjectKey" | "versionNumber">,
) => [slot, scope, subjectKey, `v${versionNumber}`].join(" · ");
