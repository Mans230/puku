import {
  type Bot,
  type BotMemory,
  botMemoryForModel,
  TaskAgentId,
} from "@t3tools/tasks-contracts/v1";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import { ProjectStoreV2, TextGeneration } from "../../../../apps/server/src/extensionApi.ts";
import {
  boundedRows,
  packTurns,
  writtenByPerson,
  type TranscriptRow,
} from "../memoryTranscript.ts";
import { BotService } from "./BotService.ts";

const IDLE_MS = 15 * 60_000;
const MAX_RETRY_MS = 24 * 60 * 60_000;
const REVIEW_TURNS = 20;
const REPLIES_PER_TURN = 8;
const eligible = (bot: Bot) =>
  bot.memoryReview === "on" &&
  bot.memoryMode === "upcomputer" &&
  bot.agent.enabled &&
  bot.agent.archivedAt === null;

interface Cursor {
  readonly agentId: string;
  readonly threadId: string;
  readonly providerInstanceId: string;
  readonly through: string;
  readonly ordinal: number;
  /** The last message reviewed of the turn after it, when that turn did not fit in one review. */
  readonly messageId: string | null;
  readonly savedAt: string;
  readonly failures: number;
}
interface Turn {
  readonly runId: string;
  readonly ordinal: number;
  readonly completedAt: string;
}
export class BotMemoryReview extends Context.Service<
  BotMemoryReview,
  {
    readonly sweep: Effect.Effect<void>;
    readonly run: Effect.Effect<void>;
  }
>()("@t3tools/tasks-server/bots/BotMemoryReview") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const bots = yield* BotService;
  const projects = yield* ProjectStoreV2;
  const generate = (yield* TextGeneration.TextGeneration).generateBotMemoryReview;
  const lock = yield* Semaphore.make(1);

  const reviewers = sql`SELECT b.*,
      CASE WHEN json_valid(a.config_json) THEN json_extract(a.config_json, '$.modelSelection.instanceId')
        END AS provider_instance_id
    FROM bots b JOIN task_agents a ON a.id = b.agent_id
    JOIN orchestration_v2_projection_threads t ON t.thread_id = b.thread_id
    WHERE b.memory_review = 'on' AND b.memory_mode = 'upcomputer'
      AND a.enabled = 1 AND a.archived_at IS NULL
      AND (json_extract(t.payload_json, '$.lineage.relationshipToParent') IS NOT 'fork'
        OR json_extract(t.payload_json, '$.createdBy') = 'user')`;

  const saveCursor = (cursor: Cursor, retryAt = 0) => sql`INSERT INTO bot_memory_review_cursors
      (agent_id, thread_id, provider_instance_id, reviewed_through, reviewed_ordinal,
        reviewed_message_id, review_retry_at, review_failures)
    SELECT agent_id, thread_id, ${cursor.providerInstanceId}, ${cursor.through}, ${cursor.ordinal},
      ${cursor.messageId}, ${retryAt}, ${cursor.failures}
    FROM bots WHERE agent_id = ${cursor.agentId} AND thread_id = ${cursor.threadId}
    ON CONFLICT(agent_id, thread_id, provider_instance_id) DO UPDATE SET
      reviewed_through = excluded.reviewed_through, reviewed_ordinal = excluded.reviewed_ordinal,
      reviewed_message_id = excluded.reviewed_message_id, review_retry_at = excluded.review_retry_at,
      review_failures = excluded.review_failures`;

  const apply = Effect.fn("BotMemoryReview.apply")(function* (
    bot: Bot,
    cursor: Cursor,
    snapshot: ReadonlyArray<BotMemory>,
    result: TextGeneration.BotMemoryReviewResult,
  ) {
    const agentId = bot.agent.id;
    const current = new Map((yield* bots.memory(agentId)).map((entry) => [entry.id, entry]));
    const seen = new Set<string>();
    for (const op of result.operations.slice(0, 5)) {
      const id = op.id.trim();
      if (!id || id.length > 128 || seen.has(id) || TextGeneration.looksLikeCredential(id))
        continue;
      seen.add(id);
      const before = snapshot.find((entry) => entry.id === id);
      const entry = current.get(id);
      if (op.type === "save") {
        if (before || entry || !/^[\w.:-]+$/u.test(id)) continue;
      } else if (
        !before ||
        before.owner !== "bot" ||
        entry?.owner !== "bot" ||
        entry.updatedAt !== before.updatedAt ||
        entry.text !== before.text ||
        entry.inclusion !== before.inclusion
      )
        continue;
      if (op.type === "forget") {
        yield* bots.forget(agentId, id, "bot", before, bot.threadId);
        current.delete(id);
        continue;
      }
      const text = op.text.trim();
      if (!text || text.length > 2000 || TextGeneration.looksLikeCredential(text)) continue;
      const written = yield* bots.remember(
        {
          agentId,
          id,
          text,
          inclusion: op.inclusion ?? before?.inclusion ?? "searchable",
          projectId: before?.projectId ?? null,
          source: "memory-review",
        },
        "bot",
        before ?? null,
        bot.threadId,
      );
      if (written) {
        current.set(id, written);
        // A review write must not reset turns that arrived during generation.
        yield* sql`UPDATE bots SET memory_saved_at = ${cursor.savedAt}
          WHERE agent_id = ${agentId} AND thread_id = ${cursor.threadId}
            AND memory_saved_at = ${written.updatedAt}`;
      }
    }
  });

  const review = Effect.fn("BotMemoryReview.review")(function* (cursor: Cursor) {
    if (!generate) return;
    const agentId = TaskAgentId.make(cursor.agentId);
    // Read before the turns, so a turn that ends in between stays after it.
    const [end] = yield* sql<Turn>`SELECT run_id AS "runId", ordinal, completed_at AS "completedAt"
      FROM orchestration_v2_projection_runs
      WHERE thread_id = ${cursor.threadId} AND provider_instance_id = ${cursor.providerInstanceId}
        AND status = 'completed' AND (completed_at, ordinal) > (${cursor.through}, ${cursor.ordinal})
      ORDER BY completed_at DESC, ordinal DESC LIMIT 1`;
    if (!end) return;
    const turns =
      yield* sql<Turn>`SELECT r.run_id AS "runId", r.ordinal, r.completed_at AS "completedAt"
      FROM orchestration_v2_projection_runs r
      JOIN orchestration_v2_projection_messages m ON m.message_id = json_extract(r.payload_json, '$.userMessageId')
      WHERE r.thread_id = ${cursor.threadId} AND m.thread_id = r.thread_id AND r.status = 'completed'
        AND r.provider_instance_id = ${cursor.providerInstanceId}
        AND (r.completed_at, r.ordinal) > (${cursor.through}, ${cursor.ordinal})
        AND r.requested_at > ${cursor.savedAt}
        AND ${writtenByPerson(sql)}
      ORDER BY r.completed_at ASC, r.ordinal ASC LIMIT ${REVIEW_TURNS}`;
    if (turns.length === 0) {
      // Routines and peer requests are never reviewed. Pass them, or every sweep reads them again.
      yield* saveCursor({
        ...cursor,
        through: end.completedAt,
        ordinal: end.ordinal,
        messageId: null,
        failures: 0,
      });
      return;
    }
    if (turns.length < REVIEW_TURNS) {
      const [activity] = yield* sql<{ at: string | null }>`SELECT MAX(completed_at) AS at
        FROM orchestration_v2_projection_runs WHERE thread_id = ${cursor.threadId}
        HAVING COUNT(*) = COUNT(completed_at)`;
      if (!activity?.at || (yield* Clock.currentTimeMillis) - Date.parse(activity.at) < IDLE_MS)
        return;
    }
    // Every message of the person counts, and the last replies of each turn.
    const rows = yield* sql<TranscriptRow>`SELECT run_id AS "runId", message_id AS "messageId",
        role, text FROM (
        SELECT m.run_id, m.role, m.created_at, m.message_id, r.completed_at, r.ordinal,
          substr(json_extract(m.payload_json, '$.text'), 1, 2000) AS text,
          ROW_NUMBER() OVER (PARTITION BY m.run_id, m.role
            ORDER BY m.created_at DESC, m.message_id DESC) AS newest
        FROM orchestration_v2_projection_messages m
        JOIN orchestration_v2_projection_runs r ON m.run_id = r.run_id
        WHERE m.thread_id = ${cursor.threadId} AND ${sql.in(
          "m.run_id",
          turns.map((turn) => turn.runId),
        )}
          AND (m.role = 'assistant' OR (${writtenByPerson(sql)}))
          AND m.streaming = 0 AND json_extract(m.payload_json, '$.notification') IS NULL)
      WHERE role = 'user' OR newest <= ${REPLIES_PER_TURN}
      ORDER BY completed_at, ordinal, created_at, message_id`;
    const { messages, last, readThrough } = packTurns(turns, rows, 16_000, cursor.messageId);
    const snapshot = yield* bots.memory(agentId);
    // Check ownership after both reads. A sweep can outlive the bot whose turns it captured.
    const bot = yield* bots.get(agentId);
    if (
      !eligible(bot) ||
      bot.threadId !== cursor.threadId ||
      bot.agent.config.modelSelection.instanceId !== cursor.providerInstanceId
    )
      return;
    const project = yield* projects.getShell(bot.projectId);
    if (Option.isNone(project)) return yield* defer(cursor);
    const memories = boundedRows(
      snapshot
        .map(botMemoryForModel)
        .filter(
          (entry) =>
            !TextGeneration.looksLikeCredential(entry.text) &&
            !TextGeneration.looksLikeCredential(entry.id),
        ),
      12_000,
    );
    // A bot can leave and rejoin Puku memory while the transcript is being read.
    const stillCurrent = sql`SELECT 1 FROM (${reviewers}) WHERE agent_id = ${agentId}
      AND thread_id = ${cursor.threadId} AND project_id = ${bot.projectId}
      AND provider_instance_id = ${cursor.providerInstanceId} AND memory_saved_at = ${cursor.savedAt}`;
    if (!(yield* stillCurrent).length) return;
    const result = messages.some((message) => message.role === "user")
      ? yield* generate({
          cwd: project.value.workspaceRoot,
          projectId: bot.projectId,
          modelSelection: bot.agent.config.modelSelection,
          messages,
          memories,
        })
      : { operations: [] };
    if (result === null) return yield* defer(cursor, 0);
    const fresh = yield* bots.get(agentId);
    if (
      !eligible(fresh) ||
      fresh.threadId !== bot.threadId ||
      fresh.projectId !== bot.projectId ||
      fresh.agent.config.modelSelection.instanceId !== bot.agent.config.modelSelection.instanceId
    )
      return;
    if (!(yield* stillCurrent).length) return;
    const visible = new Set(memories.map((entry) => entry.id));
    // A turn may finish while generation runs, and long turns may not all fit in one review. Only
    // acknowledge what the model was shown.
    yield* apply(
      bot,
      cursor,
      snapshot.filter((entry) => visible.has(entry.id)),
      result,
    ).pipe(
      Effect.andThen(
        saveCursor({
          ...cursor,
          through: last?.completedAt ?? cursor.through,
          ordinal: last?.ordinal ?? cursor.ordinal,
          messageId: readThrough,
          failures: 0,
        }),
      ),
      Effect.uninterruptible,
    );
  });

  const defer = Effect.fn("BotMemoryReview.defer")(function* (
    cursor: Cursor,
    failures = cursor.failures + 1,
  ) {
    const wait = Math.min(IDLE_MS * 2 ** Math.max(0, failures - 1), MAX_RETRY_MS);
    const retryAt = (yield* Clock.currentTimeMillis) + wait;
    yield* saveCursor({ ...cursor, failures }, retryAt);
  });

  const sweep = Effect.gen(function* () {
    const cursors = yield* sql<Cursor>`SELECT b.agent_id AS "agentId", b.thread_id AS "threadId",
      b.provider_instance_id AS "providerInstanceId",
      COALESCE(c.reviewed_through, b.reviewed_through) AS through,
      COALESCE(c.reviewed_ordinal, b.reviewed_ordinal) AS ordinal,
      CASE WHEN c.agent_id IS NULL THEN b.reviewed_message_id ELSE c.reviewed_message_id END AS "messageId",
      b.memory_saved_at AS "savedAt", COALESCE(c.review_failures, b.review_failures) AS failures
      FROM (${reviewers}) b LEFT JOIN bot_memory_review_cursors c
        ON c.agent_id = b.agent_id AND c.thread_id = b.thread_id AND c.provider_instance_id = b.provider_instance_id
      WHERE b.provider_instance_id IS NOT NULL
        AND COALESCE(c.review_retry_at, b.review_retry_at) <= ${yield* Clock.currentTimeMillis}`;
    yield* Effect.forEach(
      cursors,
      (cursor) => review(cursor).pipe(Effect.catchCause(() => defer(cursor))),
      { concurrency: 2, discard: true },
    );
  }).pipe(lock.withPermits(1), Effect.ignoreCause);
  return BotMemoryReview.of({
    sweep,
    run: sweep.pipe(Effect.repeat(Schedule.spaced("1 minute")), Effect.asVoid),
  });
});

export const layer = Layer.effect(BotMemoryReview, make);
