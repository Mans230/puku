import type { EnvironmentId } from "@t3tools/contracts";
import { createBotListCache } from "@t3tools/tasks-client/bots/botList";
import { Bot } from "@t3tools/tasks-contracts/v1";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const SavedBotList = Schema.fromJsonString(
  Schema.Struct({ environmentId: Schema.String, bots: Schema.Array(Bot) }),
);
const decodeSavedBotList = Schema.decodeUnknownOption(SavedBotList);
const encodeSavedBotList = Schema.encodeSync(SavedBotList);

export interface SavedBotStorage {
  /** Every computer's saved list, as stored. */
  readonly loadAll: () => Promise<ReadonlyArray<string>>;
  readonly save: (environmentId: EnvironmentId, payload: string) => Promise<void>;
}

interface Entry {
  readonly bots: ReadonlyArray<Bot> | null;
  readonly payload: string | null;
  readonly version: number;
}

/**
 * Each computer's last bot list, kept on the phone so Chats can group bot chats at launch and
 * while the computer is away. A list loaded from the computer replaces it.
 */
export function createSavedBotLists(storage: SavedBotStorage) {
  const live = createBotListCache();
  const entries = new Map<EnvironmentId, Entry>();
  const pendingWrites = new Map<EnvironmentId, Promise<void>>();
  const listeners = new Map<EnvironmentId, Set<() => void>>();

  const notify = (environmentId: EnvironmentId) => {
    for (const listener of listeners.get(environmentId) ?? []) listener();
  };

  // Read once at launch, ahead of the first Chats render; a list saved or forgotten since wins.
  storage.loadAll().then(
    (payloads) => {
      const loaded = new Set<() => void>();
      for (const payload of payloads) {
        const saved = Option.getOrNull(decodeSavedBotList(payload));
        const environmentId = saved?.environmentId as EnvironmentId | undefined;
        if (!saved || !environmentId || entries.has(environmentId)) continue;
        entries.set(environmentId, { bots: saved.bots, payload, version: 1 });
        for (const listener of listeners.get(environmentId) ?? []) loaded.add(listener);
      }
      for (const listener of loaded) listener();
    },
    () => {},
  );

  return {
    live,
    /** The saved bots, or null while none are known. */
    read: (environmentId: EnvironmentId): ReadonlyArray<Bot> | null =>
      entries.get(environmentId)?.bots ?? null,
    save: (environmentId: EnvironmentId, bots: ReadonlyArray<Bot>) => {
      const previous = entries.get(environmentId);
      const payload = encodeSavedBotList({ environmentId, bots });
      if (payload === previous?.payload) return;
      entries.set(environmentId, { bots, payload, version: (previous?.version ?? 0) + 1 });
      const previousWrite = pendingWrites.get(environmentId);
      const save = () => storage.save(environmentId, payload).catch(() => {});
      const write = previousWrite ? previousWrite.then(save) : save();
      pendingWrites.set(environmentId, write);
      void write.then(() => {
        if (pendingWrites.get(environmentId) === write) pendingWrites.delete(environmentId);
      });
      // The live load publishes immediately after this save. Subscribers already
      // following its result don't need a second render for the offline copy.
      notify(environmentId);
    },
    /** Invalidate reads now and let all earlier writes finish before deleting the stored copy. */
    forget: (environmentId: EnvironmentId) => {
      const version = (entries.get(environmentId)?.version ?? 0) + 1;
      entries.set(environmentId, { bots: null, payload: null, version });
      live.forget(environmentId);
      notify(environmentId);
      return pendingWrites.get(environmentId) ?? Promise.resolve();
    },
    version: (environmentId: EnvironmentId) => entries.get(environmentId)?.version ?? 0,
    subscribe: (ids: ReadonlyArray<EnvironmentId>, listener: () => void) => {
      for (const id of ids) {
        let current = listeners.get(id);
        if (!current) listeners.set(id, (current = new Set()));
        current.add(listener);
      }
      return () => {
        for (const id of ids) {
          const current = listeners.get(id);
          current?.delete(listener);
          if (current?.size === 0) listeners.delete(id);
        }
      };
    },
  };
}

export type SavedBotLists = ReturnType<typeof createSavedBotLists>;

// Loaded on first use, so this module stays free of the app runtime for the cleanup that imports it.
const runDatabase = async <A, E>(
  use: (
    database: import("../../persistence/mobile-database").MobileDatabase["Service"],
  ) => Effect.Effect<A, E>,
) => {
  const [{ runtime }, { MobileDatabase }] = await Promise.all([
    import("../../lib/runtime"),
    import("../../persistence/mobile-database"),
  ]);
  return runtime.runPromise(MobileDatabase.pipe(Effect.flatMap(use)));
};

export const savedBotLists = createSavedBotLists({
  loadAll: () => runDatabase((database) => database.listCache("bot-list")),
  save: (environmentId, payload) =>
    runDatabase((database) => database.saveCache(environmentId, "bot-list", "v1", 1, payload)),
});
