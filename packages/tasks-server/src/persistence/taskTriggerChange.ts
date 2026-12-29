import type { Task } from "@t3tools/tasks-contracts/v1";

/** Whether a write changes what agent triggers react to (see Task.triggerChangedAt). */
export function triggerFieldsChanged(
  previous: Task,
  next: Pick<
    Task,
    | "title"
    | "description"
    | "status"
    | "tags"
    | "notBefore"
    | "archivedAt"
    | "projectId"
    | "audience"
    | "kind"
  >,
): boolean {
  const previousTags = new Set(previous.tags);
  const nextTags = new Set(next.tags);
  return (
    previous.title !== next.title ||
    previous.projectId !== next.projectId ||
    previous.audience !== next.audience ||
    previous.kind !== next.kind ||
    previous.description !== next.description ||
    previous.status !== next.status ||
    previous.archivedAt !== next.archivedAt ||
    previous.notBefore !== next.notBefore ||
    previousTags.size !== nextTags.size ||
    [...nextTags].some((tag) => !previousTags.has(tag))
  );
}

/** The one bot the task's metadata lets start on it, or undefined when any agent may. */
export const namedBot = ({ metadata }: Pick<Task, "metadata">): unknown =>
  typeof metadata === "object" && metadata !== null && "botId" in metadata
    ? metadata.botId
    : undefined;

/** Whether a write can start an agent that could not start before it. */
export function changesStarts(previous: Task, next: Task): boolean {
  return triggerFieldsChanged(previous, next) || namedBot(previous) !== namedBot(next);
}
