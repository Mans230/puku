import { type MessageId, type ThreadId } from "@t3tools/contracts";
import type { Bot, BotMessageInput, TaskAgentId, TaskError } from "@t3tools/tasks-contracts/v1";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type { ThreadManagementService } from "../../../../apps/server/src/extensionApi.ts";

type Question = { readonly messageId: MessageId; readonly recipientId: TaskAgentId };
type Dispatch = (
  message: BotMessageInput,
  threadId: ThreadId,
  brief: MessageId,
) => Effect.Effect<unknown, TaskError>;
type QuickReply = (
  sender: Bot,
  id: MessageId,
  budgetMs: number,
) => Effect.Effect<string | undefined>;
const LIMIT = 8;

/** Split one answer's budget among respondents. A short reply gives its
 * unused space to longer ones. Keep receipt order for the actual prompt. */
export function fitGroupAnswers(
  sent: ReadonlyArray<Question>,
  answers: ReadonlyMap<MessageId, string>,
) {
  const lengths = sent
    .flatMap(({ messageId }) => {
      const text = answers.get(messageId);
      return text ? [{ messageId, text }] : [];
    })
    .sort((a, b) => a.text.length - b.text.length);
  let left = 8000;
  const fitted = new Map<MessageId, string>();
  const mark = " … [shortened, use bot_wait for more]";
  for (const [i, { messageId, text }] of lengths.entries()) {
    const share = Math.floor(left / (lengths.length - i));
    const answer =
      text.length <= share ? text : text.slice(0, share - mark.length).toWellFormed() + mark;
    fitted.set(messageId, answer);
    left -= answer.length;
  }
  return sent.map((row) => {
    const answer = fitted.get(row.messageId);
    return { ...row, ...(answer && { answer }) };
  });
}

export function makeGroupQueue(
  sql: SqlClient.SqlClient,
  threads: ThreadManagementService["Service"],
  send: Dispatch,
  quick: QuickReply,
) {
  const register = Effect.fn("BotGroupQueue.register")(function* (
    id: MessageId,
    lead: Bot,
    groupId: string,
    recipients: ReadonlyArray<TaskAgentId>,
  ) {
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const inserted = yield* sql`INSERT OR IGNORE INTO bot_dispatches
        (message_id, fingerprint, project_id, group_id, recipient_id, thread_id, sent, created_at)
        VALUES (${id}, 'group-chat', ${lead.projectId}, ${groupId}, ${lead.agent.id},
          ${lead.threadId}, 1, ${DateTime.formatIso(yield* DateTime.now)}) RETURNING message_id`;
        if (!inserted.length) return false;
        for (const [index, recipient] of recipients.entries()) {
          yield* sql`INSERT INTO bot_group_addresses (brief_id,recipient_id,position,state,reason)
          VALUES (${id},${recipient},${index},${index < LIMIT ? "queued" : "failed"},
            ${index < LIMIT ? null : "Only eight bot messages are allowed per brief."})`;
        }
        return true;
      }),
    );
  });

  const recoverText = Effect.fn("BotGroupQueue.recoverText")(
    function* (threadId: ThreadId, brief: MessageId) {
      const shell = yield* threads.getThreadShell(threadId);
      if (!shell || shell.deletedAt || shell.archivedAt) return;
      const message = (yield* threads.getMessagesById(threadId, [brief])).get(brief);
      if (
        message?.role !== "user" ||
        message.createdBy !== "user" ||
        message.notification ||
        message.senderThreadId ||
        message.linkedSender
      )
        return;
      // Check the original request, even after the user has started a newer turn.
      const { runs } = yield* threads.getThreadRecords(threadId, ["runs"], {
        runForMessageId: brief,
      });
      if (
        runs.some(
          (run) =>
            run.threadId === threadId &&
            run.userMessageId === brief &&
            ["cancelled", "interrupted", "rolled_back"].includes(run.status),
        )
      )
        return;
      return message.text;
    },
    // Keep an unreadable brief queued for recovery without blocking other rooms.
    Effect.catch(() =>
      Effect.logWarning("Could not read a queued group question.").pipe(Effect.as(null)),
    ),
  );

  const drain = Effect.fn("BotGroupQueue.drain")(function* (current?: {
    id: MessageId;
    text: string;
  }) {
    // CROSS JOIN keeps the small partial index first. Without it SQLite starts
    // with every historical group brief even when no questions are queued.
    const queue = yield* sql<{
      brief: MessageId;
      threadId: ThreadId;
      groupId: string;
      senderId: TaskAgentId;
      recipientId: TaskAgentId;
      position: number;
    }>`SELECT q.brief_id AS brief, r.thread_id AS "threadId", r.group_id AS "groupId",
       r.recipient_id AS "senderId",q.recipient_id AS "recipientId",q.position
      FROM bot_group_addresses q INDEXED BY bot_group_address_due
      CROSS JOIN bot_dispatches r ON r.message_id=q.brief_id
      WHERE q.state='queued' AND r.fingerprint='group-chat' AND r.sender_id IS NULL AND r.sent=1
        ${current ? sql`AND q.brief_id=${current.id}` : sql``}
      ORDER BY q.rowid`;
    const full = new Set<ThreadId>();
    for (const [brief, rows] of Map.groupBy(queue, (row) => row.brief)) {
      const { threadId, groupId, senderId } = rows[0]!;
      if (full.has(threadId)) continue;
      const text = current?.text ?? (yield* recoverText(threadId, brief));
      if (text === null) continue;
      for (const { recipientId, position } of rows) {
        // The normal send path serializes capacity, re-checks membership and
        // permissions, and recovers a sent receipt after a crash or concurrent drain.
        const failure =
          text === undefined
            ? { message: "The original user message is no longer available.", code: undefined }
            : yield* send(
                { groupId, senderId, recipientId, requestId: `address-${position}`, text },
                threadId,
                brief,
              ).pipe(Effect.match({ onSuccess: () => null, onFailure: (error) => error }));
        if (failure?.code === "bot_group_busy") {
          full.add(threadId);
          break;
        }
        yield* sql`UPDATE bot_group_addresses SET state=${failure ? "failed" : "sent"},
          reason=${failure?.message.slice(0, 250) ?? null}
          WHERE brief_id=${brief} AND recipient_id=${recipientId} AND state='queued'`;
      }
    }
  });

  const context = Effect.fn("BotGroupQueue.context")(function* (
    brief: MessageId,
    lead: Bot,
    groupId: string,
    first?: { text: string; budgetMs: number },
  ) {
    const read = sql<Question>`SELECT d.message_id AS "messageId",d.recipient_id AS "recipientId"
      FROM bot_dispatches d JOIN bot_dispatches r ON r.message_id=d.root_message_id
      WHERE d.sender_id=${lead.agent.id} AND d.source_message_id=${brief}
        AND d.group_id=${groupId} AND d.sent=1 AND r.thread_id=${lead.threadId}
        AND r.recipient_id=${lead.agent.id} ORDER BY d.rowid LIMIT 8`;
    const replies = new Map<MessageId, string>();
    if (first) {
      const deadline = (yield* Clock.currentTimeMillis) + first.budgetMs;
      const seen = new Set<MessageId>();
      while (seen.size < LIMIT) {
        yield* drain({ id: brief, text: first.text });
        const next = (yield* read).filter(({ messageId }) => !seen.has(messageId));
        const remaining = deadline - (yield* Clock.currentTimeMillis);
        if (!next.length || remaining <= 0) break;
        yield* Effect.forEach(
          next,
          ({ messageId }) =>
            Effect.gen(function* () {
              seen.add(messageId);
              const reply = yield* quick(lead, messageId, remaining);
              if (reply) replies.set(messageId, reply);
            }),
          { concurrency: LIMIT, discard: true },
        );
      }
    }
    const sent = yield* read;
    const addresses = yield* sql<{
      recipientId: TaskAgentId;
      state: string;
      reason: string | null;
    }>`
      SELECT recipient_id AS "recipientId",state,reason FROM bot_group_addresses
      WHERE brief_id=${brief} ORDER BY position`;
    const delivered = new Set(sent.map(({ recipientId }) => recipientId));
    const pending = addresses.filter(
      ({ recipientId, state }) => state !== "sent" && !delivered.has(recipientId),
    );
    return {
      addressed: addresses.map(({ recipientId }) => recipientId),
      receipts: fitGroupAnswers(sent, replies),
      queued: pending.flatMap((row) => (row.state === "queued" ? [row.recipientId] : [])),
      undelivered: pending.flatMap((row) =>
        row.reason ? [{ recipientId: row.recipientId, reason: row.reason }] : [],
      ),
    };
  });
  return { register, drain, context };
}
