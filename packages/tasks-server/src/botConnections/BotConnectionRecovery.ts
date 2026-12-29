import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as SqlClient from "effect/sql/SqlClient";

import type { BotConnectionDelivery } from "./BotConnectionDelivery.ts";
import type { BotConnectionOutbox } from "./BotConnectionOutbox.ts";
import type { BotConnectionRepository } from "./BotConnectionRepository.ts";
import type { BotConnectionSecrets } from "./BotConnectionSecrets.ts";

interface RecoveryDependencies {
  readonly repository: Pick<
    BotConnectionRepository["Service"],
    "listPendingSecretGc" | "completeSecretGc" | "markSecretGcAttempt"
  >;
  readonly secrets: Pick<BotConnectionSecrets["Service"], "deleteStoreKey">;
  readonly delivery: BotConnectionDelivery["Service"];
  readonly outbox: BotConnectionOutbox["Service"];
}

export class BotConnectionRecovery extends Context.Service<
  BotConnectionRecovery,
  {
    /** Await this once before admitting new writes, then park run until server activation. */
    readonly startup: Effect.Effect<void>;
    readonly sweep: Effect.Effect<void>;
    readonly run: Effect.Effect<void>;
  }
>()("@t3tools/tasks-server/botConnections/BotConnectionRecovery") {}

export const makeBotConnectionRecovery = Effect.fn("BotConnectionRecovery.make")(function* ({
  repository,
  secrets,
  delivery,
  outbox,
}: RecoveryDependencies) {
  const sql = yield* SqlClient.SqlClient;

  const reclaim = Effect.gen(function* () {
    const now = DateTime.formatIso(yield* DateTime.now);
    // Keep message_id and attempts. Dispatch reconciles the command receipt before sending again.
    yield* sql`UPDATE bot_connection_deliveries
      SET state = 'queued', lease_until = NULL, next_attempt_at = NULL
      WHERE state = 'running' AND lease_until < ${now}`;
  });

  const collectSecrets = Effect.gen(function* () {
    for (const { storeKey } of yield* repository.listPendingSecretGc(100)) {
      const deleted = yield* secrets
        .deleteStoreKey(storeKey)
        .pipe(Effect.timeout("15 seconds"), Effect.result);
      if (Result.isFailure(deleted)) yield* repository.markSecretGcAttempt(storeKey);
      else yield* repository.completeSecretGc(storeKey);
    }
  }).pipe(Effect.withSpan("BotConnectionRecovery.collectSecrets"));

  const jobs = [
    reclaim.pipe(
      Effect.andThen(delivery.drain),
      Effect.catchCause(() => Effect.logWarning("Could not recover bot webhook deliveries.")),
    ),
    outbox.drain.pipe(
      Effect.catchCause(() => Effect.logWarning("Could not drain the bot connection outbox.")),
    ),
    collectSecrets.pipe(
      Effect.catchCause(() => Effect.logWarning("Could not clean up bot connection credentials.")),
    ),
  ];
  const sweep = Effect.all(jobs, { concurrency: "unbounded", discard: true }).pipe(
    Effect.withSpan("BotConnectionRecovery.sweep"),
  );

  // Only startup can infer that every sender has stopped. Restarting a background
  // worker within the same process must not quarantine a live transmission.
  const startup = yield* Effect.cached(
    Effect.gen(function* () {
      const now = DateTime.formatIso(yield* DateTime.now);
      yield* sql`UPDATE bot_connection_outbox
      SET status = 'ambiguous', next_attempt_at = NULL, updated_at = ${now}
      WHERE status = 'sending'`.pipe(
        Effect.catch(() =>
          Effect.logWarning("Could not reconcile interrupted bot connection writes."),
        ),
      );
    }),
  );
  // A backlog of deliveries must not postpone outbox retries or secret deletion.
  const run = startup.pipe(
    Effect.andThen(
      Effect.forEach(jobs, (job) => job.pipe(Effect.repeat(Schedule.spaced("15 seconds"))), {
        concurrency: "unbounded",
        discard: true,
      }),
    ),
  );
  return BotConnectionRecovery.of({ startup, sweep, run });
});
