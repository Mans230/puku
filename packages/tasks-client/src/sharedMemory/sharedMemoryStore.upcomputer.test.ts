import { describe, expect, it, vi } from "vite-plus/test";
import { EnvironmentId, IsoDateTime, NonNegativeInt, PositiveInt } from "@t3tools/contracts";
import type {
  SharedMemoryListInput,
  SharedMemoryProfileItem,
  SharedMemoryStatus,
} from "@t3tools/tasks-contracts/v1";

import { gateOnAccess } from "../accessGate.ts";
import type { TasksWebRpcClient } from "../rpc/index.ts";
import {
  createSharedMemoryStore,
  EMPTY_SHARED_MEMORY_SNAPSHOT,
  sharedMemoryHistoryKey,
  sharedMemoryView,
  type SharedMemoryStore,
} from "./sharedMemoryStore.ts";

const envId = EnvironmentId.make("env-1");

const sampleStatus: SharedMemoryStatus = {
  settings: {
    enabled: true,
    autoLearn: true,
    includeOrdinaryChats: true,
    maxPromptChars: PositiveInt.make(4000),
    updatedAt: IsoDateTime.make("2026-12-29T12:00:00.000Z"),
  },
  totalCurrent: NonNegativeInt.make(1),
  totalVersions: NonNegativeInt.make(2),
  lastExtractedAt: IsoDateTime.make("2026-12-29T12:00:00.000Z"),
  lastError: null,
};

const sampleItem: SharedMemoryProfileItem = {
  current: {
    id: "sm:1",
    slot: "design_taste",
    subjectKey: "ui-density",
    projectId: null,
    value: "Prefers minimal high-contrast layouts",
    choseOver: "cluttered cards",
    reason: "Faster to scan",
    owner: "user",
    lockedByUser: true,
    sourceBotId: null,
    sourceThreadId: null,
    versionNumber: PositiveInt.make(2),
    validFrom: IsoDateTime.make("2026-12-29T12:00:00.000Z"),
    validTo: null,
    isCurrent: true,
    status: "active",
  },
  historyCount: NonNegativeInt.make(1),
};

/** A computer whose facts change under the store, as other clients and bots change them. */
function fakeComputer() {
  const computer = {
    status: sampleStatus,
    items: [sampleItem],
    retired: [] as Array<SharedMemoryProfileItem>,
    unsupported: false,
    offline: false,
    streams: new Set<() => void>(),
    lists: [] as Array<SharedMemoryListInput>,
    client: () => ({ sharedMemory: api }),
  };
  const answer = async <T>(value: () => T): Promise<T> => {
    if (computer.unsupported) throw new Error("Unknown request tag: sharedMemory.status");
    if (computer.offline) throw new Error("Offline");
    return value();
  };
  const api: TasksWebRpcClient["sharedMemory"] = {
    status: () => answer(() => computer.status),
    updateSettings: (input) =>
      answer(() => {
        computer.status = {
          ...computer.status,
          settings: { ...computer.status.settings, ...input } as SharedMemoryStatus["settings"],
        };
        return computer.status;
      }),
    list: (input) => {
      computer.lists.push(input);
      return answer(() => ({ items: input.retired ? computer.retired : computer.items }));
    },
    history: () => answer(() => ({ versions: [sampleItem.current] })),
    save: () => answer(() => sampleItem),
    setLocked: () => answer(() => sampleItem),
    forget: () =>
      answer(() => {
        computer.items = [];
        return { forgotten: true };
      }),
    extractNow: () =>
      answer(() => {
        computer.items = [sampleItem, sampleItem];
        return { processedThreads: NonNegativeInt.make(1), changesApplied: NonNegativeInt.make(1) };
      }),
    subscribe: (listener) => {
      const emit = () =>
        listener({
          kind: "changed",
          sequence: NonNegativeInt.make(1),
          reason: "saved",
          occurredAt: IsoDateTime.make("2026-12-29T12:01:00.000Z"),
        });
      computer.streams.add(emit);
      return () => computer.streams.delete(emit);
    },
  };
  return computer;
}

function open() {
  const computer = fakeComputer();
  const store = createSharedMemoryStore({ client: computer.client });
  return { computer, store };
}

const nextChange = (store: SharedMemoryStore) =>
  new Promise<void>((resolve) => {
    const stop = store.subscribe(envId, () => {
      stop();
      resolve();
    });
  });

describe("createSharedMemoryStore", () => {
  it("shows what the computer has after a change event and after each action", async () => {
    const { computer, store } = open();
    await nextChange(store);
    expect(computer.lists).toEqual([
      { allProjects: true, limit: 250 },
      { allProjects: true, retired: true },
    ]);
    expect(store.getSnapshot(envId)).toMatchObject({ loaded: true, items: [sampleItem] });

    const stop = store.subscribe(envId, () => {});
    await store.refresh(envId);
    computer.status = { ...sampleStatus, totalCurrent: NonNegativeInt.make(7) };
    for (const emit of computer.streams) emit();
    await vi.waitFor(() => expect(store.getSnapshot(envId).status?.totalCurrent).toBe(7));

    await store.extractNow(envId);
    await vi.waitFor(() => expect(store.getSnapshot(envId).items).toHaveLength(2));
    await store.forget(envId, { id: sampleItem.current.id });
    await vi.waitFor(() => expect(store.getSnapshot(envId).items).toHaveLength(0));
    await store.updateSettings(envId, { enabled: false });
    expect(store.getSnapshot(envId).status?.settings.enabled).toBe(false);
    stop();
    expect(computer.streams.size).toBe(0);
  });

  it("has nothing to show until the computer answered, and recovers when asked again", async () => {
    const { computer, store } = open();
    expect(sharedMemoryView(store.getSnapshot(envId), "enabled")).toBe("loading");
    computer.offline = true;
    await store.refresh(envId);
    expect(store.getSnapshot(envId).status).toBeNull();
    expect(sharedMemoryView(store.getSnapshot(envId), "enabled")).toBe("failed");
    computer.offline = false;
    await store.refresh(envId);
    expect(sharedMemoryView(store.getSnapshot(envId), "enabled")).toBe("ready");
    expect(sharedMemoryView(store.getSnapshot(envId), "unavailable")).toBe("update-required");
  });

  it("keeps retired facts apart, and knows of none on a server that predates them", async () => {
    const { computer, store } = open();
    const ended: SharedMemoryProfileItem = {
      ...sampleItem,
      current: { ...sampleItem.current, id: "sm:0", isCurrent: false, status: "superseded" },
    };
    computer.retired = [ended];
    await store.refresh(envId);
    expect(store.getSnapshot(envId)).toMatchObject({ items: [sampleItem], retired: [ended] });
    // That server answers every list with the current facts.
    computer.retired = computer.items;
    await store.refresh(envId);
    expect(store.getSnapshot(envId)).toMatchObject({ items: [sampleItem], retired: [] });
  });

  it("keeps the history of computers and versions apart", () => {
    const { id } = sampleItem.current;
    const keys = [
      sharedMemoryHistoryKey(envId, { id, versionNumber: PositiveInt.make(1) }),
      sharedMemoryHistoryKey(envId, { id, versionNumber: PositiveInt.make(2) }),
      sharedMemoryHistoryKey(EnvironmentId.make("env-2"), {
        id,
        versionNumber: PositiveInt.make(1),
      }),
    ];
    expect(new Set(keys).size).toBe(3);
  });

  it("connects when access is granted late, and shows nothing once it is taken away", async () => {
    const { computer, store } = open();
    let canReadAgents = false;
    const accessListeners = new Set<() => void>();
    const setAccess = (next: boolean) => {
      canReadAgents = next;
      for (const listener of accessListeners) listener();
    };
    const gated = gateOnAccess(
      {
        readAccess: () => ({ canReadAgents }),
        subscribe: (listener) => {
          accessListeners.add(listener);
          return () => accessListeners.delete(listener);
        },
      },
      envId,
      store,
      EMPTY_SHARED_MEMORY_SNAPSHOT,
    );
    const changed = vi.fn();
    const stop = gated.subscribe(changed);
    expect(computer.lists).toHaveLength(0);
    expect(computer.streams.size).toBe(0);

    setAccess(true);
    setAccess(true);
    expect(computer.streams.size).toBe(1);
    await vi.waitFor(() => expect(gated.getSnapshot().items).toHaveLength(1));

    changed.mockClear();
    setAccess(false);
    expect(changed).toHaveBeenCalled();
    expect(computer.streams.size).toBe(0);
    expect(gated.getSnapshot()).toBe(EMPTY_SHARED_MEMORY_SNAPSHOT);

    computer.items = [];
    setAccess(true);
    expect(computer.streams.size).toBe(1);
    await vi.waitFor(() => expect(gated.getSnapshot().items).toHaveLength(0));
    stop();
    expect(computer.streams.size).toBe(0);
    expect(accessListeners.size).toBe(0);
  });
});

it("reopens the change stream after an older server upgrades", async () => {
  const { computer, store } = open();
  computer.unsupported = true;
  const stop = store.subscribe(envId, () => {});
  await vi.waitFor(() => expect(store.getSnapshot(envId).unsupported).toBe(true));
  expect(computer.streams.size).toBe(0);
  computer.unsupported = false;
  await store.refresh(envId);
  expect(store.getSnapshot(envId).status).toEqual(sampleStatus);
  expect(computer.streams.size).toBe(1);
  stop();
});
