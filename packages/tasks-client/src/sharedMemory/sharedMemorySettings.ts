import * as Hash from "effect/Hash";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import type {
  BotMemory,
  SharedMemoryProfileItem,
  SharedMemorySaveInput,
  SharedMemorySlot,
  SharedMemoryVersion,
} from "@t3tools/tasks-contracts/v1";

import type { SharedMemorySnapshot } from "./sharedMemoryStore.ts";

export type SharedMemoryFilter = SharedMemorySlot | "all" | "retired";

export const filterSharedMemory = (
  snapshot: Pick<SharedMemorySnapshot, "items" | "retired">,
  filter: SharedMemoryFilter,
): ReadonlyArray<SharedMemoryProfileItem> => {
  if (filter === "retired") return snapshot.retired;
  if (filter === "all") return snapshot.items;
  return snapshot.items.filter(({ current }) => current.slot === filter);
};

/** The project a fact is about, or its id once the project is gone. Null when it applies in all. */
export const sharedMemoryProjectName = (
  projects: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly id: ProjectId;
    readonly title: string;
  }>,
  environmentId: EnvironmentId,
  { projectId }: Pick<SharedMemoryVersion, "projectId">,
): string | null =>
  projectId &&
  (projects.find((project) => project.environmentId === environmentId && project.id === projectId)
    ?.title ??
    projectId);

/** What the form for one fact holds. */
export interface SharedMemoryDraft {
  /** The version being edited, or null for a new memory. */
  readonly editing: string | null;
  readonly slot: SharedMemorySlot;
  readonly subjectKey: string;
  readonly projectId: SharedMemoryVersion["projectId"];
  readonly value: string;
  readonly choseOver: string;
  readonly reason: string;
}

export const newSharedMemoryDraft = (filter: SharedMemoryFilter): SharedMemoryDraft => ({
  editing: null,
  slot: filter === "all" || filter === "retired" ? "design_taste" : filter,
  subjectKey: "",
  projectId: null,
  value: "",
  choseOver: "",
  reason: "",
});

export const editSharedMemoryDraft = (version: SharedMemoryVersion): SharedMemoryDraft => ({
  editing: version.id,
  slot: version.slot,
  subjectKey: version.subjectKey,
  projectId: version.projectId,
  value: version.value,
  choseOver: version.choseOver ?? "",
  reason: version.reason ?? "",
});

/** Null until the required fields are filled in. An edit names the version it started from. */
export const sharedMemorySaveInput = (draft: SharedMemoryDraft): SharedMemorySaveInput | null => {
  const subjectKey = draft.subjectKey.trim();
  const value = draft.value.trim();
  if (!subjectKey || !value) return null;
  return {
    slot: draft.slot,
    subjectKey,
    projectId: draft.projectId,
    value,
    choseOver: draft.choseOver.trim() || null,
    reason: draft.reason.trim() || null,
    lockedByUser: true,
    ...(draft.editing !== null && { expectedVersionId: draft.editing }),
  };
};

/** A repeat copy uses the same topic. The private memory stays with its bot. */
export function sharedCopy(
  entry: Pick<BotMemory, "id" | "agentId" | "text">,
): SharedMemorySaveInput | null {
  const value = entry.text.trim();
  if (!value || value.length > 1000) return null;
  const id = Hash.string(JSON.stringify([entry.agentId, entry.id])).toString(36);
  return {
    slot: "quirks",
    subjectKey: `bot-note-${id}`,
    projectId: null,
    value,
    lockedByUser: true,
  };
}
