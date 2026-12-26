import type * as Cloudflare from "@alchemy.run/cloudflare";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";

import type { PgliteRelayDb } from "./PgliteRelayDb.ts";

export interface QueueSettings {
  readonly name: string;
  readonly batchSize: number;
  /** Deliveries after the first before a job goes to the dead letters, as on Cloudflare Queues. */
  readonly maxRetries: number;
  readonly retryDelay: Duration.Input;
  /** Dead letters are kept for inspection, then deleted: push jobs carry tokens and titles. */
  readonly deadLetterRetention: Duration.Input;
}

export type QueueMessage = Cloudflare.Queues.Message<unknown>;

/** Runs after a batch: a job the consumer neither acked nor retried counts as acked. */
export type QueueConsumer<E, R> = (
  messages: ReadonlyArray<QueueMessage>,
) => Effect.Effect<unknown, E, R>;

interface JobRow {
  readonly id: string;
  readonly body: unknown;
  readonly attempts: number;
  readonly created_at_ms: number;
}

type Decision =
  | { readonly _tag: "ack" }
  | { readonly _tag: "retry"; readonly delaySeconds: number | undefined };

const POLL_INTERVAL = Duration.seconds(5);
const encodeBodies = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.Unknown)));

/**
 * The relay's queues without Cloudflare Queues: jobs are rows in the relay database, so one
 * survives a restart until a consumer acks it. Delivery is at least once, like Cloudflare's.
 */
export const make = (db: PgliteRelayDb) => {
  const wakeups = new Map<string, Queue.Queue<void>>();
  const wakeupFor = (queue: string) => {
    let wakeup = wakeups.get(queue);
    if (wakeup === undefined) {
      wakeup = Effect.runSync(Queue.sliding<void>(1));
      wakeups.set(queue, wakeup);
    }
    return wakeup;
  };

  const send = Effect.fn("relay.node.queue.send")(function* (
    queue: string,
    bodies: ReadonlyArray<unknown>,
  ) {
    if (bodies.length === 0) return;
    const now = yield* Clock.currentTimeMillis;
    const encoded = yield* encodeBodies(bodies);
    yield* db.query(
      `INSERT INTO relay_node_queue_jobs (queue, body, available_at_ms, created_at_ms)
       SELECT $1, value, $2, $2 FROM jsonb_array_elements($3::jsonb)`,
      [queue, now, encoded],
    );
    Queue.offerUnsafe(wakeupFor(queue), undefined);
  });

  const pending = (queue: string) =>
    db
      .query<JobRow>(
        `SELECT id::text AS id, body, attempts, created_at_ms::float8 AS created_at_ms
         FROM relay_node_queue_jobs
         WHERE queue = $1 AND dead_at_ms IS NULL ORDER BY id`,
        [queue],
      )
      .pipe(Effect.map((rows) => rows.map((row) => row.body)));

  const deadLetters = (queue: string) =>
    db
      .query<{ readonly n: number }>(
        `SELECT count(*)::int AS n FROM relay_node_queue_jobs
         WHERE queue = $1 AND dead_at_ms IS NOT NULL`,
        [queue],
      )
      .pipe(Effect.map((rows) => rows[0]?.n ?? 0));

  /** Hands every job that is due to `consumer` once, in batches, and records its decisions. */
  const processDue = Effect.fn("relay.node.queue.process_due")(function* <E, R>(
    settings: QueueSettings,
    consumer: QueueConsumer<E, R>,
  ) {
    const totals = { received: 0, acked: 0, retried: 0, dead: 0 };
    const startedAt = yield* Clock.currentTimeMillis;
    while (true) {
      const now = yield* Clock.currentTimeMillis;
      // Jobs retried in this pass become due again only later, even with no delay, so one
      // pass cannot spend all of a job's retries.
      const rows = yield* db.query<JobRow>(
        `SELECT id::text AS id, body, attempts, created_at_ms::float8 AS created_at_ms
         FROM relay_node_queue_jobs
         WHERE queue = $1 AND dead_at_ms IS NULL AND available_at_ms <= $2
         ORDER BY id LIMIT $3`,
        [settings.name, Math.min(now, startedAt), settings.batchSize],
      );
      if (rows.length === 0) return totals;
      const decisions = new Map<string, Decision>();
      const messages = rows.map((row): QueueMessage => ({
        id: `${settings.name}-${row.id}`,
        // oxlint-disable-next-line effecttsgo/global-date -- Cloudflare's queue message carries a Date.
        timestamp: new Date(row.created_at_ms),
        body: row.body,
        attempts: row.attempts + 1,
        ack: () => {
          if (!decisions.has(row.id)) decisions.set(row.id, { _tag: "ack" });
        },
        retry: (options) => {
          if (!decisions.has(row.id)) {
            decisions.set(row.id, { _tag: "retry", delaySeconds: options?.delaySeconds });
          }
        },
      }));
      const exit = yield* Effect.exit(consumer(messages));
      if (exit._tag === "Failure") {
        if (Cause.hasInterrupts(exit.cause)) return yield* Effect.failCause(exit.cause);
        yield* Effect.logWarning("Queue consumer failed; retrying its undecided jobs", {
          queue: settings.name,
          cause: exit.cause,
        });
      }
      const fallback: Decision =
        exit._tag === "Success" ? { _tag: "ack" } : { _tag: "retry", delaySeconds: undefined };
      const decidedAt = yield* Clock.currentTimeMillis;
      const retryDelayMs = Duration.toMillis(Duration.fromInputUnsafe(settings.retryDelay));
      yield* db.withTransaction(
        Effect.forEach(
          rows,
          (row) => {
            const decision = decisions.get(row.id) ?? fallback;
            if (decision._tag === "ack") {
              totals.acked += 1;
              return db.query(`DELETE FROM relay_node_queue_jobs WHERE id = $1`, [row.id]);
            }
            if (row.attempts + 1 > settings.maxRetries) {
              totals.dead += 1;
              return db.query(
                `UPDATE relay_node_queue_jobs SET attempts = attempts + 1, dead_at_ms = $2
                 WHERE id = $1`,
                [row.id, decidedAt],
              );
            }
            totals.retried += 1;
            const delayMs =
              decision.delaySeconds === undefined ? retryDelayMs : decision.delaySeconds * 1_000;
            return db.query(
              `UPDATE relay_node_queue_jobs
               SET attempts = attempts + 1, available_at_ms = $2 WHERE id = $1`,
              [row.id, decidedAt + Math.max(delayMs, 1)],
            );
          },
          { discard: true },
        ),
      );
      totals.received += rows.length;
    }
  });

  const pruneDeadLetters = Effect.fn("relay.node.queue.prune_dead_letters")(function* (
    settings: QueueSettings,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const retentionMs = Duration.toMillis(Duration.fromInputUnsafe(settings.deadLetterRetention));
    yield* db.query(`DELETE FROM relay_node_queue_jobs WHERE queue = $1 AND dead_at_ms < $2`, [
      settings.name,
      now - retentionMs,
    ]);
  });

  /**
   * Runs `pass` (a `processDue` bound to its consumer) whenever jobs arrive or a delayed one
   * may be due, until interrupted. A failing pass is logged and tried again.
   */
  const runWith = Effect.fn("relay.node.queue.run")(function* <A, E, R>(
    settings: QueueSettings,
    pass: Effect.Effect<A, E, R>,
  ) {
    const wakeup = wakeupFor(settings.name);
    while (true) {
      yield* pass.pipe(
        Effect.andThen(pruneDeadLetters(settings)),
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterrupts(cause),
          (cause) => Effect.logWarning("Queue pass failed", { queue: settings.name, cause }),
        ),
      );
      yield* Queue.take(wakeup).pipe(Effect.timeoutOption(POLL_INTERVAL));
    }
  });

  return { send, pending, deadLetters, processDue, runWith };
};

export type DurableQueues = ReturnType<typeof make>;
