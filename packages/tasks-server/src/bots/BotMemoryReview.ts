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
import { BotService } from "./BotService.ts";

const IDLE_MS = 15 * 60_000;
const MAX_RETRY_MS = 24 * 60 * 60_000;
const eligible = (bot: Bot) =>
  bot.memoryReview === "on" &&
  bot.memoryMode === "upcomputer" &&
  bot.agent.enabled &&
  bot.agent.archivedAt === null;

interface Cursor {
  readonly agentId: string;
  readonly threadId: string;
  readonly through: string;
  readonly ordinal: number;
  readonly savedAt: string;
  readonly failures: number;
}
interface Turn {
  readonly runId: string;
  readonly ordinal: number;
  readonly completedAt: string;
}
type Message = TextGeneration.BotMemoryReviewInput["messages"][number];

// Count delimiters and escaped text too. Never pass a cut-off fact to the model for editing.
function bounded<A>(rows: ReadonlyArray<A>, budget: number) {
  const result: A[] = [];
  let remaining = budget - 1;
  for (const row of rows) {
    const size = JSON.stringify(row).length + 1;
    if (size > remaining) continue;
    remaining -= size;
    result.push(row);
  }
  return result;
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
        if (before || entry || current.size >= 200 || !/^[\w.:-]+$/u.test(id)) continue;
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
      WHERE thread_id = ${cursor.threadId} AND status = 'completed'
      ORDER BY completed_at DESC, ordinal DESC LIMIT 1`;
    if (!end || (end.completedAt === cursor.through && end.ordinal === cursor.ordinal)) return;
    const turns =
      yield* sql<Turn>`SELECT r.run_id AS "runId", r.ordinal, r.completed_at AS "completedAt"
      FROM orchestration_v2_projection_runs r
      JOIN orchestration_v2_projection_messages m ON m.message_id = json_extract(r.payload_json, '$.userMessageId')
      WHERE r.thread_id = ${cursor.threadId} AND m.thread_id = r.thread_id AND r.status = 'completed'
        AND (r.completed_at, r.ordinal) > (${cursor.through}, ${cursor.ordinal})
        AND COALESCE(json_extract(r.payload_json, '$.startedAt'), r.requested_at) > ${cursor.savedAt}
        AND m.role = 'user' AND json_extract(m.payload_json, '$.createdBy') = 'user'
        AND json_extract(m.payload_json, '$.scheduledTaskId') IS NULL
        AND m.message_id NOT GLOB 'scheduled-task-message:*'
        AND m.message_id NOT GLOB 'bot-welcome:*' AND m.message_id NOT GLOB 'bot-peer:*'
      ORDER BY r.completed_at DESC, r.ordinal DESC LIMIT 20`;
    const last = turns[0];
    if (!last) {
      // Routines and peer requests are never reviewed. Pass them, or every sweep reads them again.
      yield* sql`UPDATE bots SET reviewed_through = ${end.completedAt},
        reviewed_ordinal = ${end.ordinal}
        WHERE agent_id = ${agentId} AND thread_id = ${cursor.threadId}`;
      return;
    }
    if (turns.length < 3) return;
    if (turns.length < 20) {
      const [activity] = yield* sql<{ at: string | null }>`SELECT MAX(completed_at) AS at
        FROM orchestration_v2_projection_runs WHERE thread_id = ${cursor.threadId}
        HAVING COUNT(*) = COUNT(completed_at)`;
      if (!activity?.at || (yield* Clock.currentTimeMillis) - Date.parse(activity.at) < IDLE_MS)
        return;
    }
    const rows =
      yield* sql<Message>`SELECT m.role, substr(json_extract(m.payload_json, '$.text'), 1, 2000) AS text
      FROM orchestration_v2_projection_messages m
      JOIN orchestration_v2_projection_runs r ON m.run_id = r.run_id
      WHERE m.thread_id = ${cursor.threadId} AND ${sql.in(
        "m.run_id",
        turns.map((turn) => turn.runId),
      )}
        AND (m.role = 'assistant' OR m.message_id = json_extract(r.payload_json, '$.userMessageId'))
        AND m.streaming = 0 AND json_extract(m.payload_json, '$.notification') IS NULL
      ORDER BY r.completed_at DESC, r.ordinal DESC, m.created_at DESC, m.message_id DESC LIMIT 80`;
    const messages = bounded(
      rows.filter((row) => row.text && !TextGeneration.looksLikeCredential(row.text)),
      16_000,
    ).reverse();
    const snapshot = yield* bots.memory(agentId);
    // Check ownership after both reads. A sweep can outlive the bot whose turns it captured.
    const bot = yield* bots.get(agentId);
    if (!eligible(bot) || bot.threadId !== cursor.threadId) return;
    const project = yield* projects.getShell(bot.projectId);
    if (Option.isNone(project)) return;
    const memories = bounded(
      snapshot
        .map(botMemoryForModel)
        .filter(
          (entry) =>
            !TextGeneration.looksLikeCredential(entry.text) &&
            !TextGeneration.looksLikeCredential(entry.id),
        ),
      12_000,
    );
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
    const [state] = yield* sql<{ savedAt: string }>`SELECT memory_saved_at AS "savedAt"
      FROM bots WHERE agent_id = ${agentId} AND thread_id = ${cursor.threadId}`;
    if (state?.savedAt !== cursor.savedAt) return;
    const visible = new Set(memories.map((entry) => entry.id));
    // A turn may finish while generation runs. Only acknowledge the captured end of the window.
    yield* apply(
      bot,
      cursor,
      snapshot.filter((entry) => visible.has(entry.id)),
      result,
    ).pipe(
      Effect.andThen(sql`UPDATE bots SET reviewed_through = ${last.completedAt},
        reviewed_ordinal = ${last.ordinal}, review_retry_at = 0, review_failures = 0
        WHERE agent_id = ${agentId} AND thread_id = ${cursor.threadId}`),
      Effect.uninterruptible,
    );
  });

  const defer = Effect.fn("BotMemoryReview.defer")(function* (
    cursor: Cursor,
    failures = cursor.failures + 1,
  ) {
    const wait = Math.min(IDLE_MS * 2 ** Math.max(0, failures - 1), MAX_RETRY_MS);
    const retryAt = (yield* Clock.currentTimeMillis) + wait;
    yield* sql`UPDATE bots SET review_retry_at = ${retryAt}, review_failures = ${failures}
      WHERE agent_id = ${cursor.agentId} AND thread_id = ${cursor.threadId}`;
  });

  const sweep = Effect.gen(function* () {
    const cursors = yield* sql<Cursor>`SELECT b.agent_id AS "agentId", b.thread_id AS "threadId",
      b.reviewed_through AS through, b.reviewed_ordinal AS ordinal, b.memory_saved_at AS "savedAt",
      b.review_failures AS failures
      FROM bots b JOIN task_agents a ON a.id = b.agent_id
      WHERE b.memory_review = 'on' AND b.memory_mode = 'upcomputer' AND a.enabled = 1
        AND a.archived_at IS NULL AND b.review_retry_at <= ${yield* Clock.currentTimeMillis}`;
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
