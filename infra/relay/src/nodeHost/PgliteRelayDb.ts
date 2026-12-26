import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlError from "effect/sql/SqlError";

import * as RelayDb from "../db.ts";

export class RelayNodeDatabaseError extends Schema.TaggedError<RelayNodeDatabaseError>()(
  "RelayNodeDatabaseError",
  {
    operation: Schema.Literals(["open", "migrate", "backup", "restore"]),
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Relay database ${this.operation} failed: ${this.detail}`;
  }
}

const toSqlError = (cause: unknown) =>
  SqlError.isSqlError(cause)
    ? cause
    : new SqlError.SqlError({
        reason: new SqlError.UnknownError({
          cause,
          message: cause instanceof Error ? cause.message : String(cause),
        }),
      });

const TxDepth = Context.Reference<number>(
  "effect/sql/SqlClient/TransactionConnection/relayNodePglite",
  { defaultValue: () => 0 },
);

// Not under the `TransactionConnection` prefix: `CloudflareApiPause` strips that prefix to leave
// a transaction, and on the single embedded connection it must still see the lock it holds.
const HoldsLock = Context.Reference<boolean>("t3code-relay/nodeHost/PgliteRelayDb/HoldsLock", {
  defaultValue: () => false,
});

const execSql = (pg: PGlite, sqlText: string) =>
  Effect.tryPromise({ try: () => pg.exec(sqlText), catch: toSqlError }).pipe(Effect.asVoid);

const makeWithTransaction = (pg: PGlite, lock: Semaphore.Semaphore) => {
  let savepointCounter = 0;

  return <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E | SqlError.SqlError, R> =>
    Effect.gen(function* () {
      const depth = yield* TxDepth;
      const holdsLock = yield* HoldsLock;
      if (depth === 0 && !holdsLock) {
        return yield* lock.withPermits(1)(
          Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* () {
              yield* execSql(pg, "BEGIN");
              const exit = yield* Effect.exit(
                restore(effect).pipe(
                  Effect.provideService(TxDepth, 1),
                  Effect.provideService(HoldsLock, true),
                ),
              );
              if (Exit.isSuccess(exit)) {
                yield* execSql(pg, "COMMIT");
                return exit.value;
              }
              yield* execSql(pg, "ROLLBACK").pipe(Effect.ignore);
              return yield* Effect.failCause(exit.cause);
            }),
          ),
        );
      }

      const savepoint = `sp_${++savepointCounter}`;
      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          yield* execSql(pg, `SAVEPOINT ${savepoint}`);
          const exit = yield* Effect.exit(
            restore(effect).pipe(Effect.provideService(TxDepth, depth + 1)),
          );
          if (Exit.isSuccess(exit)) {
            yield* execSql(pg, `RELEASE SAVEPOINT ${savepoint}`);
            return exit.value;
          }
          yield* execSql(pg, `ROLLBACK TO SAVEPOINT ${savepoint}`).pipe(Effect.ignore);
          return yield* Effect.failCause(exit.cause);
        }),
      );
    });
};

// The relay's queries are Effects (drizzle's effect-postgres driver); PGlite's are promises. Each
// thenable builder gets the Effect protocol from a lazy `Effect.tryPromise`, and statements outside
// a transaction share the connection lock so they cannot run inside another fiber's BEGIN.
const asEffects = (
  value: object,
  withTransaction: ReturnType<typeof makeWithTransaction>,
  lock: Semaphore.Semaphore,
): unknown => {
  const isThenable = typeof (value as { readonly then?: unknown }).then === "function";
  let cachedEffect: Effect.Effect<unknown, SqlError.SqlError> | undefined;
  const getEffect = () =>
    (cachedEffect ??= Effect.gen(function* () {
      const holdsLock = yield* HoldsLock;
      const runQuery = Effect.tryPromise({
        try: () => value as PromiseLike<unknown>,
        catch: toSqlError,
      });
      return holdsLock ? yield* runQuery : yield* lock.withPermits(1)(runQuery);
    }));

  return new Proxy(value, {
    has(target, key) {
      if (Reflect.has(target, key)) return true;
      return isThenable && Reflect.has(getEffect(), key);
    },
    get(target, key) {
      if (key === "$client") {
        const rawClient: unknown = Reflect.get(target, key);
        return typeof rawClient === "object" && rawClient !== null
          ? new Proxy(rawClient, {
              get(clientTarget, clientKey) {
                if (clientKey === "withTransaction") return withTransaction;
                return Reflect.get(clientTarget, clientKey);
              },
            })
          : rawClient;
      }
      if (isThenable && !Reflect.has(target, key)) {
        const effect = getEffect();
        if (Reflect.has(effect, key)) {
          const effectMember: unknown = Reflect.get(effect, key, effect);
          return typeof effectMember === "function" ? effectMember.bind(effect) : effectMember;
        }
      }
      const member: unknown = Reflect.get(target, key);
      if (typeof member !== "function") return member;
      return (...args: Array<unknown>) => {
        const result: unknown = member.apply(target, args);
        return typeof result === "object" && result !== null
          ? asEffects(result, withTransaction, lock)
          : result;
      };
    },
  });
};

const MIGRATION_TABLE = "relay_node_schema_migrations";

export interface MigrationSet {
  /** Recorded with each applied migration, so two sets may reuse a folder name. */
  readonly name: string;
  /** Holds one folder per migration with a `migration.sql`, applied in name order. */
  readonly directory: string;
}

/**
 * Applies every migration not yet recorded, each in its own transaction, so a relay that stops
 * half way resumes at the first one missing.
 */
const migrate = Effect.fn("relay.node.database.migrate")(function* (
  pg: PGlite,
  sets: ReadonlyArray<MigrationSet>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const run = <A>(operation: () => Promise<A>, detail: string) =>
    Effect.tryPromise({
      try: operation,
      catch: (cause) => new RelayNodeDatabaseError({ operation: "migrate", detail, cause }),
    });
  yield* run(
    () =>
      pg.exec(
        `CREATE TABLE IF NOT EXISTS ${MIGRATION_TABLE} (
           migration_set text NOT NULL,
           name text NOT NULL,
           applied_at timestamptz NOT NULL DEFAULT now(),
           PRIMARY KEY (migration_set, name)
         )`,
      ),
    "could not create the migration table",
  );
  let applied = 0;
  for (const set of sets) {
    const names = (yield* fs.readDirectory(set.directory).pipe(
      Effect.mapError(
        (cause) =>
          new RelayNodeDatabaseError({
            operation: "migrate",
            detail: `could not list the '${set.name}' migrations`,
            cause,
          }),
      ),
    )).toSorted();
    const done = new Set(
      (yield* run(
        () =>
          pg.query<{ readonly name: string }>(
            `SELECT name FROM ${MIGRATION_TABLE} WHERE migration_set = $1`,
            [set.name],
          ),
        "could not read applied migrations",
      )).rows.map((row) => row.name),
    );
    for (const name of names) {
      if (done.has(name)) continue;
      const file = path.join(set.directory, name, "migration.sql");
      if (!(yield* fs.exists(file).pipe(Effect.orElseSucceed(() => false)))) continue;
      const sqlText = yield* fs.readFileString(file).pipe(
        Effect.mapError(
          (cause) =>
            new RelayNodeDatabaseError({
              operation: "migrate",
              detail: `could not read migration '${set.name}/${name}'`,
              cause,
            }),
        ),
      );
      yield* run(
        () =>
          pg.transaction(async (tx) => {
            await tx.exec(sqlText);
            await tx.query(`INSERT INTO ${MIGRATION_TABLE} (migration_set, name) VALUES ($1, $2)`, [
              set.name,
              name,
            ]);
          }),
        `migration '${set.name}/${name}' did not apply`,
      );
      applied += 1;
    }
  }
  return applied;
});

export interface PgliteRelayDbOptions {
  /** Folder that holds the database files. Omit for a database that lives in memory. */
  readonly dataDir?: string;
  readonly migrations: ReadonlyArray<MigrationSet>;
  /** A dump from `backup`, loaded into an empty `dataDir`. */
  readonly restoreFrom?: Uint8Array;
}

/**
 * The relay's Postgres schema on PGlite, embedded in this process. PGlite has one connection, so
 * statements queue behind a lock and a transaction holds it until it ends. Only one process may
 * open a data folder: the caller owns that guarantee (see `InstanceLock`).
 */
export const make = Effect.fn("relay.node.database.open")(function* (
  options: PgliteRelayDbOptions,
) {
  const pg = yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: () =>
        PGlite.create({
          ...(options.dataDir === undefined ? {} : { dataDir: options.dataDir }),
          ...(options.restoreFrom === undefined
            ? {}
            : { loadDataDir: new Blob([options.restoreFrom as Uint8Array<ArrayBuffer>]) }),
        }),
      catch: (cause) =>
        new RelayNodeDatabaseError({
          operation: options.restoreFrom === undefined ? "open" : "restore",
          detail: "could not open the embedded database",
          cause,
        }),
    }),
    // Closing checkpoints the write-ahead log; a failed close must not hide the shutdown reason.
    (client) => Effect.promise(() => client.close().catch(() => undefined)),
  );
  const appliedMigrations = yield* migrate(pg, options.migrations);

  const lock = Semaphore.makeUnsafe(1);
  const withTransaction = makeWithTransaction(pg, lock);
  const effectDb = asEffects(
    drizzle({ client: pg }),
    withTransaction,
    lock,
  ) as RelayDb.RelayDb["Service"];
  const layerDb = Layer.succeed(RelayDb.RelayDb, effectDb);

  /** One statement on the shared connection, inside the caller's transaction when it has one. */
  const query = Effect.fn("relay.node.db.query")(function* <Row>(
    sqlText: string,
    params: ReadonlyArray<unknown> = [],
  ) {
    const holdsLock = yield* HoldsLock;
    const run = Effect.tryPromise({
      try: () => pg.query<Row>(sqlText, [...params]),
      catch: toSqlError,
    });
    const result = holdsLock ? yield* run : yield* lock.withPermits(1)(run);
    return result.rows;
  });

  /** A gzip tarball of the data folder, taken while no statement runs. */
  const backup = lock.withPermits(1)(
    Effect.tryPromise({
      try: async () => new Uint8Array(await (await pg.dumpDataDir("gzip")).arrayBuffer()),
      catch: (cause) =>
        new RelayNodeDatabaseError({
          operation: "backup",
          detail: "could not dump the embedded database",
          cause,
        }),
    }),
  );

  return {
    appliedMigrations,
    query,
    withTransaction,
    backup,
    layer: Layer.merge(layerDb, RelayDb.RelayTransactions.layer.pipe(Layer.provide(layerDb))),
  };
});

export type PgliteRelayDb = Effect.Success<ReturnType<typeof make>>;

export class RelayNodeDb extends Context.Service<RelayNodeDb, PgliteRelayDb>()(
  "t3code-relay/nodeHost/PgliteRelayDb/RelayNodeDb",
) {}
