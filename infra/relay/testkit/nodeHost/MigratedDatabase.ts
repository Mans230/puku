import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";

import * as Host from "../../src/nodeHost/host.ts";
import * as PgliteRelayDb from "../../src/nodeHost/PgliteRelayDb.ts";

let migratedDump: Promise<Uint8Array> | undefined;

/**
 * A dump of an empty database with every migration applied, made once per test process.
 * Starting the embedded database and migrating it takes many seconds; restoring this takes few.
 */
export const loadMigratedDump = Effect.promise(() => {
  migratedDump ??= Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const db = yield* PgliteRelayDb.make({ migrations: Host.migrationSets() });
        return yield* db.backup;
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );
  return migratedDump;
});
