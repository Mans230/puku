import {
  NonNegativeInt,
  ProviderInstanceId,
  TextGenerationError,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import {
  TaskError,
  type SharedMemoryExtractNowInput,
  type SharedMemoryExtractNowResult,
} from "@t3tools/tasks-contracts/v1";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import {
  ProjectStoreV2,
  TextGeneration,
  type ThreadManagementService,
} from "../../../../apps/server/src/extensionApi.ts";
import {
  boundedRows,
  packTurns,
  writtenByPerson,
  type TranscriptRow,
} from "../memoryTranscript.ts";
import {
  SharedMemoryService,
  type ApplyExtractionInput,
  type ExtractionSource,
} from "./SharedMemoryService.ts";
import { recordParticipation, sharedMemoryThreads } from "./threadEligibility.ts";

const RETRY_MS = 5 * 60_000;
const UNAVAILABLE_MS = 15 * 60_000;
const UNSUPPORTED_MS = 60 * 60_000;
const MAX_RETRY_MS = 6 * 60 * 60_000;
const REVIEW_TURNS = 16;
const REPLIES_PER_TURN = 8;
const TRANSCRIPT_CHARACTERS = 14_000;
/** Model calls per sweep. Chats that need none, or cannot make one, do not count. */
const MAX_CALLS_PER_SWEEP = 4;
const PAGE = 25;

/** What one account answered in one chat and nobody read yet. A chat can use several. */
interface Candidate {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly providerInstanceId: string;
  readonly selectedInstanceId: string | null;
  readonly participation: string;
  readonly botId: string | null;
  /** Turns sent before this are not read. */
  readonly since: string;
  readonly projectAfterOrdinal: number;
  readonly cursorOrdinal: number;
  readonly cursorCompletedAt: string;
  readonly cursorMessageId: string | null;
  readonly failures: number;
  readonly deferred: number;
  readonly latestCompletedAt: string;
}

interface Pass {
  readonly automatic: boolean;
  readonly revision: number;
}

interface TurnRow {
  readonly runId: string;
  readonly ordinal: number;
  readonly completedAt: string;
  readonly requestedAt: string;
  readonly model: string | null;
}

type Outcome =
  | { readonly kind: "applied"; readonly changes: number }
  | { readonly kind: "skipped" | "failed" | "unavailable" | "unsupported" | "settings-changed" };

type ReadFailure =
  | TaskError
  | TextGenerationError
  | SqlError.SqlError
  | Effect.Error<ReturnType<ProjectStoreV2["Service"]["getShell"]>>;

const isTaskError = Schema.is(TaskError);
const isTextGenerationError = Schema.is(TextGenerationError);

const failureMessage = (cause: Cause.Cause<unknown>) => {
  const error = Cause.squash(cause);
  // The message of a generation error speaks about commit text. Its detail says what failed.
  if (isTextGenerationError(error)) return error.detail;
  return isTaskError(error) ? error.message : "Could not learn from a chat.";
};

export class SharedMemoryExtractor extends Context.Service<
  SharedMemoryExtractor,
  {
    readonly sweep: Effect.Effect<SharedMemoryExtractNowResult>;
    readonly extractNow: (
      input?: SharedMemoryExtractNowInput,
    ) => Effect.Effect<SharedMemoryExtractNowResult, TaskError>;
    readonly run: (
      events: ThreadManagementService["Service"]["streamDomainEvents"],
    ) => Effect.Effect<void>;
  }
>()("@t3tools/tasks-server/sharedMemory/SharedMemoryExtractor") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const sharedMemory = yield* SharedMemoryService;
  const projects = yield* ProjectStoreV2;
  const generate = (yield* TextGeneration.TextGeneration).generateSharedMemoryExtract;
  const lock = yield* Semaphore.make(1);

  /** Tries the chat again later, from the same place. An earlier error stands until it works. */
  const defer = Effect.fn("SharedMemoryExtractor.defer")(function* (
    candidate: Candidate,
    waitMs: number,
    failures = candidate.failures,
    error: string | null = null,
  ) {
    const now = yield* DateTime.now;
    yield* sql`INSERT INTO shared_memory_cursors
      (thread_id, provider_instance_id, failures, next_attempt_at, last_error, updated_at)
      VALUES (${candidate.threadId}, ${candidate.providerInstanceId}, ${failures},
        ${DateTime.toEpochMillis(now) + waitMs}, ${error}, ${DateTime.formatIso(now)})
      ON CONFLICT(thread_id, provider_instance_id) DO UPDATE SET failures = excluded.failures,
        next_attempt_at = excluded.next_attempt_at,
        last_error = COALESCE(excluded.last_error, last_error), updated_at = excluded.updated_at`;
  });

  const processThread = Effect.fn("SharedMemoryExtractor.processThread")(function* (
    candidate: Candidate,
    pass: Pass,
  ): Effect.fn.Return<Outcome, ReadFailure> {
    const { threadId, projectId, providerInstanceId } = candidate;

    // Read before the turns, so a turn that ends in between stays after it.
    const [end] = yield* sql<Pick<TurnRow, "ordinal" | "completedAt">>`SELECT ordinal,
        completed_at AS "completedAt"
      FROM orchestration_v2_projection_runs
      WHERE thread_id = ${threadId} AND provider_instance_id = ${providerInstanceId}
        AND status = 'completed' AND ordinal > ${candidate.projectAfterOrdinal}
        AND requested_at >= ${candidate.since}
      ORDER BY completed_at DESC, ordinal DESC LIMIT 1`;
    if (!end) return { kind: "skipped" };
    const turns = yield* sql<TurnRow>`SELECT r.run_id AS "runId", r.ordinal,
        r.completed_at AS "completedAt", r.requested_at AS "requestedAt",
        json_extract(r.payload_json, '$.modelSelection.model') AS "model"
      FROM orchestration_v2_projection_runs r
      JOIN orchestration_v2_projection_messages m
        ON m.message_id = json_extract(r.payload_json, '$.userMessageId')
      WHERE r.thread_id = ${threadId}
        AND r.provider_instance_id = ${providerInstanceId}
        AND m.thread_id = r.thread_id
        AND r.status = 'completed'
        AND r.ordinal > ${candidate.projectAfterOrdinal}
        AND r.requested_at >= ${candidate.since}
        AND (r.completed_at, r.ordinal)
          > (${candidate.cursorCompletedAt}, ${candidate.cursorOrdinal})
        AND ${writtenByPerson(sql)}
      ORDER BY r.completed_at ASC, r.ordinal ASC
      LIMIT ${REVIEW_TURNS}`;

    const source: ExtractionSource = {
      revision: pass.revision,
      automatic: pass.automatic,
      threadId,
      projectId,
      providerInstanceId,
      selectedInstanceId: candidate.selectedInstanceId,
      participation: candidate.participation,
    };
    const finish = (
      operations: ApplyExtractionInput["operations"],
      cursor: ApplyExtractionInput["cursor"],
      evidence: ApplyExtractionInput["evidence"],
    ) =>
      sharedMemory.applyExtraction({
        source,
        botId: candidate.botId,
        evidence,
        operations,
        cursor,
      });

    if (turns.length === 0) {
      // Only routines and other agents wrote here. Pass them, or every sweep reads them again.
      const { check } = yield* finish([], { ...end, messageId: null }, []);
      return { kind: check === "settings-changed" ? check : "skipped" };
    }

    // Every message of the person counts, and the last replies of each turn.
    const rows = yield* sql<
      TranscriptRow & { createdAt: string }
    >`SELECT run_id AS "runId", message_id AS "messageId", created_at AS "createdAt",
        role, text FROM (
        SELECT m.run_id, m.role, m.created_at, m.message_id, r.completed_at, r.ordinal,
          substr(json_extract(m.payload_json, '$.text'), 1, 1800) AS text,
          ROW_NUMBER() OVER (PARTITION BY m.run_id, m.role
            ORDER BY m.created_at DESC, m.message_id DESC) AS newest
        FROM orchestration_v2_projection_messages m
        JOIN orchestration_v2_projection_runs r ON m.run_id = r.run_id
        WHERE m.thread_id = ${threadId}
          AND ${sql.in(
            "m.run_id",
            turns.map((turn) => turn.runId),
          )}
          AND (m.role = 'assistant' OR (${writtenByPerson(sql)}))
          AND m.streaming = 0
          AND json_extract(m.payload_json, '$.notification') IS NULL)
      WHERE role = 'user' OR newest <= ${REPLIES_PER_TURN}
      ORDER BY completed_at, ordinal, created_at, message_id`;
    const { messages, packedRows, last, readThrough } = packTurns(
      turns,
      rows,
      TRANSCRIPT_CHARACTERS,
      candidate.cursorMessageId,
    );
    const cursor = {
      ordinal: last?.ordinal ?? candidate.cursorOrdinal,
      completedAt: last?.completedAt ?? candidate.cursorCompletedAt,
      messageId: readThrough,
    };
    const evidence = packedRows.map((row) => (row.role === "user" ? row.createdAt : null));
    if (!messages.some((message) => message.role === "user")) {
      const { check } = yield* finish([], cursor, evidence);
      return { kind: check === "settings-changed" ? check : "skipped" };
    }

    const project = yield* projects.getShell(projectId);
    if (Option.isNone(project)) {
      yield* defer(candidate, UNAVAILABLE_MS);
      return { kind: "unavailable" };
    }
    const { items } = yield* sharedMemory.list({ projectId, includeGlobal: true });
    const currentProfile = boundedRows(
      items.map(({ current }) => ({
        slot: current.slot,
        subjectKey: current.subjectKey,
        scope: current.projectId === null ? ("global" as const) : ("project" as const),
        value: current.value,
        choseOver: current.choseOver,
        reason: current.reason,
        lockedByUser: current.lockedByUser,
      })),
      10_000,
    );

    // The person can turn learning off, or the chat can move, while an earlier chat was read.
    const before = yield* sharedMemory.checkExtraction(source);
    if (before !== "ready") return { kind: before === "settings-changed" ? before : "skipped" };
    const extracted = generate
      ? yield* generate({
          cwd: project.value.workspaceRoot,
          projectId,
          // Only the account that answered these turns in this project.
          modelSelection: {
            instanceId: ProviderInstanceId.make(providerInstanceId),
            model: (last ?? turns[0])?.model ?? "default",
          },
          messages,
          currentProfile,
        })
      : "unsupported";
    if (extracted === null || extracted === "unsupported") {
      const kind = extracted === null ? "unavailable" : "unsupported";
      yield* defer(candidate, kind === "unavailable" ? UNAVAILABLE_MS : UNSUPPORTED_MS);
      return { kind };
    }

    const { check, changes } = yield* finish(extracted.operations, cursor, evidence);
    if (check !== "ready") return { kind: check === "settings-changed" ? check : "skipped" };
    return { kind: "applied", changes };
  });

  /** The next unread turns, oldest first, after the last candidate of the page before. */
  const candidates = (pass: Pass, threadId: ThreadId | undefined, now: number, from?: Candidate) =>
    sql<Candidate>`SELECT * FROM (
        SELECT t.thread_id AS "threadId", t.project_id AS "projectId",
          r.provider_instance_id AS "providerInstanceId",
          json_extract(t.payload_json, '$.modelSelection.instanceId') AS "selectedInstanceId",
          t.revision AS "participation", t.bot_id AS "botId", t.read_from AS "since",
          t.project_after_ordinal AS "projectAfterOrdinal",
          COALESCE(c.last_ordinal, 0) AS "cursorOrdinal",
          COALESCE(c.last_completed_at, '') AS "cursorCompletedAt",
          c.last_message_id AS "cursorMessageId",
          COALESCE(c.failures, 0) AS "failures",
          COALESCE(c.next_attempt_at, 0) > ${now} AS "deferred",
          MAX(r.completed_at) AS "latestCompletedAt"
        FROM (SELECT *, ${sql(pass.automatic ? "auto_since" : "since")} AS read_from
          FROM (${sharedMemoryThreads(sql)})) t
        JOIN orchestration_v2_projection_runs r ON r.thread_id = t.thread_id
          AND r.provider_instance_id IS NOT NULL
          AND r.status = 'completed'
          AND r.ordinal > t.project_after_ordinal
          AND r.requested_at >= t.read_from
        LEFT JOIN shared_memory_cursors c ON c.thread_id = r.thread_id
          AND c.provider_instance_id = r.provider_instance_id
        WHERE (r.completed_at, r.ordinal)
            > (COALESCE(c.last_completed_at, ''), COALESCE(c.last_ordinal, 0))
          AND (${threadId ?? null} IS NULL AND t.archived_at IS NULL OR t.thread_id = ${threadId ?? null})
          AND (${pass.automatic ? 0 : 1} OR COALESCE(c.next_attempt_at, 0) <= ${now})
        GROUP BY t.thread_id, r.provider_instance_id)
      WHERE ("deferred", "latestCompletedAt", "threadId", "providerInstanceId")
        > (${from?.deferred ?? -1}, ${from?.latestCompletedAt ?? ""}, ${from?.threadId ?? ""},
          ${from?.providerInstanceId ?? ""})
      ORDER BY "deferred", "latestCompletedAt", "threadId", "providerInstanceId"
      LIMIT ${PAGE}`;

  const runPass = Effect.fn("SharedMemoryExtractor.runPass")(function* (options: {
    readonly automatic: boolean;
    readonly threadId?: ThreadId | undefined;
  }) {
    yield* recordParticipation(sql);
    const settings = yield* sharedMemory.extractionSettings;
    const chats = {
      applied: new Set<ThreadId>(),
      failed: new Set<ThreadId>(),
      unavailable: new Set<ThreadId>(),
      unsupported: new Set<ThreadId>(),
    };
    let calls = 0;
    let changes = 0;
    if (settings.enabled && (!options.automatic || settings.autoLearn)) {
      const pass: Pass = { automatic: options.automatic, revision: settings.revision };
      const now = yield* Clock.currentTimeMillis;
      // A turn that ends during the sweep can move its chat to a later page.
      const seen = new Set<string>();
      let from: Candidate | undefined;
      sweep: while (true) {
        const page: ReadonlyArray<Candidate> = yield* candidates(pass, options.threadId, now, from);
        for (const candidate of page) {
          if (calls >= MAX_CALLS_PER_SWEEP) break sweep;
          from = candidate;
          const key = `${candidate.threadId}\n${candidate.providerInstanceId}`;
          if (seen.has(key)) continue;
          seen.add(key);
          const outcome = yield* processThread(candidate, pass).pipe(
            Effect.catchCause((cause) => {
              const failures = candidate.failures + 1;
              const waitMs = Math.min(RETRY_MS * 2 ** (failures - 1), MAX_RETRY_MS);
              return Effect.logWarning("Shared memory could not learn from a chat", {
                threadId: candidate.threadId,
                cause,
              }).pipe(
                Effect.andThen(defer(candidate, waitMs, failures, failureMessage(cause))),
                Effect.ignore,
                Effect.as<Outcome>({ kind: "failed" }),
              );
            }),
          );
          if (outcome.kind === "settings-changed") break sweep;
          if (outcome.kind === "skipped") continue;
          chats[outcome.kind].add(candidate.threadId);
          if (outcome.kind === "applied") changes += outcome.changes;
          if (outcome.kind === "applied" || outcome.kind === "failed") calls += 1;
        }
        if (page.length < PAGE) break;
      }
    }
    if (calls > 0) {
      yield* sharedMemory.recordExtraction(
        chats.applied.size > 0 ? DateTime.formatIso(yield* DateTime.now) : undefined,
      );
    }
    return {
      processedThreads: NonNegativeInt.make(chats.applied.size),
      changesApplied: NonNegativeInt.make(changes),
      failedThreads: NonNegativeInt.make(chats.failed.size),
      unavailableThreads: NonNegativeInt.make(chats.unavailable.size),
      unsupportedThreads: NonNegativeInt.make(chats.unsupported.size),
    } satisfies SharedMemoryExtractNowResult;
  }, lock.withPermits(1));

  const sweep = runPass({ automatic: true }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Shared memory sweep failed", { cause }).pipe(
        Effect.as({
          processedThreads: NonNegativeInt.make(0),
          changesApplied: NonNegativeInt.make(0),
        } satisfies SharedMemoryExtractNowResult),
      ),
    ),
  );

  const extractNow = (input: SharedMemoryExtractNowInput = {}) =>
    runPass({ automatic: false, threadId: input.threadId }).pipe(
      Effect.mapError((cause) =>
        isTaskError(cause) ? cause : new TaskError({ message: "Could not learn from your chats." }),
      ),
    );

  return SharedMemoryExtractor.of({
    sweep,
    extractNow,
    run: Effect.fn("SharedMemoryExtractor.run")(
      (events: ThreadManagementService["Service"]["streamDomainEvents"]) =>
        Effect.all(
          [
            sweep.pipe(Effect.repeat(Schedule.spaced("2 minutes"))),
            events.pipe(
              Stream.filter(
                (event) => event.type === "run.updated" && event.payload.status === "completed",
              ),
              Stream.filterEffect((event) => {
                if (event.type !== "run.updated") return Effect.succeed(false);
                const run = event.payload;
                return sql`SELECT 1 FROM (${sharedMemoryThreads(sql)}) t
              JOIN orchestration_v2_projection_messages m ON m.thread_id = t.thread_id
              JOIN shared_memory_settings settings ON settings.id = 1
              WHERE t.thread_id = ${run.threadId} AND t.archived_at IS NULL
                AND settings.enabled AND settings.auto_learn
                AND m.message_id = ${run.userMessageId} AND ${writtenByPerson(sql)}`.pipe(
                  Effect.map((rows) => rows.length > 0),
                  Effect.orElseSucceed(() => false),
                );
              }),
              Stream.debounce("12 seconds"),
              Stream.runForEach(() => sweep),
              Effect.catch((cause) =>
                Effect.logWarning("Shared Memory will continue on its periodic sweep", { cause }),
              ),
            ),
          ],
          { concurrency: "unbounded", discard: true },
        ),
    ),
  });
});

export const layer = Layer.effect(SharedMemoryExtractor, make);
