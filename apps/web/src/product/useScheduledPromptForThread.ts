import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useState } from "react";

import type { DraftState } from "../components/settings/scheduledTasksSettings.logic";
import { useThreadShell } from "../state/entities";

/**
 * A `threadId` link, such as a bot's "Add routine", opens the editor once for a new scheduled
 * prompt that continues that chat in its project.
 */
export function useScheduledPromptForThread(
  target: {
    readonly environmentId?: EnvironmentId | undefined;
    readonly threadId?: ThreadId | undefined;
  },
  permittedEnvironments: ReadonlyArray<{ readonly environmentId: EnvironmentId }>,
  open: (environmentId: EnvironmentId, template: Partial<DraftState>) => void,
) {
  const { environmentId, threadId } = target;
  const thread = useThreadShell(
    environmentId && threadId ? scopeThreadRef(environmentId, threadId) : null,
  );
  const [opened, setOpened] = useState<ThreadId | undefined>();
  if (threadId === undefined && opened !== undefined) setOpened(undefined);
  if (
    thread !== null &&
    environmentId !== undefined &&
    opened !== threadId &&
    permittedEnvironments.some((entry) => entry.environmentId === environmentId)
  ) {
    setOpened(threadId);
    open(environmentId, {
      projectId: thread.projectId,
      threadId: thread.id,
      threadMode: "continue",
      modelSelection: thread.modelSelection,
      runtimeMode: thread.runtimeMode,
    });
  }
}
