import { EnvironmentId, IsoDateTime, PositiveInt, ProjectId } from "@t3tools/contracts";
import { TaskAgentId, type SharedMemoryVersion } from "@t3tools/tasks-contracts/v1";
import { expect, it } from "vite-plus/test";

import {
  editSharedMemoryDraft,
  filterSharedMemory,
  newSharedMemoryDraft,
  sharedCopy,
  sharedMemoryProjectName,
  sharedMemorySaveInput,
} from "./sharedMemorySettings.ts";

const version = (fields: Partial<SharedMemoryVersion> = {}): SharedMemoryVersion => ({
  id: "sm:2",
  slot: "design_taste",
  subjectKey: "density",
  projectId: null,
  value: "Dense",
  choseOver: null,
  reason: null,
  owner: "system",
  lockedByUser: false,
  sourceBotId: null,
  sourceThreadId: null,
  versionNumber: PositiveInt.make(2),
  validFrom: IsoDateTime.make("2026-12-29T12:00:00.000Z"),
  validTo: null,
  isCurrent: true,
  status: "active",
  ...fields,
});

it("an edit names the version it started from, and a new memory names none", () => {
  const projectId = ProjectId.make("shop");
  const draft = editSharedMemoryDraft(version({ projectId, reason: "Fits more" }));
  expect(sharedMemorySaveInput({ ...draft, value: " Denser ", reason: " " })).toEqual({
    slot: "design_taste",
    subjectKey: "density",
    projectId,
    value: "Denser",
    choseOver: null,
    reason: null,
    lockedByUser: true,
    expectedVersionId: "sm:2",
  });

  const empty = newSharedMemoryDraft("guardrails");
  expect(sharedMemorySaveInput({ ...empty, subjectKey: "tests" })).toBeNull();
  const input = sharedMemorySaveInput({ ...empty, subjectKey: "tests", value: "Always run them" });
  expect(input).toMatchObject({ slot: "guardrails", projectId: null });
  expect(input).not.toHaveProperty("expectedVersionId");
});

it("names a fact's project on its own computer, and keeps retired facts to their filter", () => {
  const [here, elsewhere] = [EnvironmentId.make("here"), EnvironmentId.make("elsewhere")];
  const id = ProjectId.make("shop");
  const projects = [
    { environmentId: elsewhere, id, title: "Another shop" },
    { environmentId: here, id, title: "Web shop" },
  ];
  const name = (projectId: string | null) =>
    sharedMemoryProjectName(projects, here, version({ projectId: projectId as ProjectId | null }));
  expect([name("shop"), name("removed"), name(null)]).toEqual(["Web shop", "removed", null]);

  const item = (fields: Partial<SharedMemoryVersion>) => ({
    current: version(fields),
    historyCount: 0 as never,
  });
  const [design, quirk, ended] = [
    item({ id: "design" }),
    item({ id: "quirk", slot: "quirks" }),
    item({ id: "ended", isCurrent: false, status: "superseded" }),
  ];
  const snapshot = { items: [design, quirk], retired: [ended] };
  expect(filterSharedMemory(snapshot, "all")).toEqual([design, quirk]);
  expect(filterSharedMemory(snapshot, "design_taste")).toEqual([design]);
  expect(filterSharedMemory(snapshot, "retired")).toEqual([ended]);
});

it("copies a private note to a stable, global pinned topic without truncating it", () => {
  const note = { agentId: TaskAgentId.make("bot:1"), id: "note-1", text: "  Use gh  " };
  const copy = sharedCopy(note);
  expect(copy).toMatchObject({ value: "Use gh", projectId: null, lockedByUser: true });
  expect(sharedCopy({ ...note, text: "Use the CLI" })?.subjectKey).toBe(copy?.subjectKey);
  expect(sharedCopy({ ...note, agentId: TaskAgentId.make("bot:2") })?.subjectKey).not.toBe(
    copy?.subjectKey,
  );
  expect(sharedCopy({ ...note, text: "x".repeat(1001) })).toBeNull();
});
