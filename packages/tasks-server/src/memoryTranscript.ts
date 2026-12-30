import type * as SqlClient from "effect/sql/SqlClient";

import { TextGeneration } from "../../../apps/server/src/extensionApi.ts";

export interface TranscriptMessage {
  readonly role: "user" | "assistant";
  readonly text: string;
}

export interface TranscriptRow extends TranscriptMessage {
  readonly runId: string;
  readonly messageId: string;
}

/**
 * The messages `m` that count as the person's own words. Routines, setup and other bots write
 * user-role messages too, and a guest's message is sent on in the owner's name.
 */
export const writtenByPerson = (sql: SqlClient.SqlClient) => sql`m.role = 'user'
  AND json_extract(m.payload_json, '$.createdBy') = 'user'
  AND json_extract(m.payload_json, '$.context.guest') IS NULL
  AND json_extract(m.payload_json, '$.scheduledTaskId') IS NULL
  AND m.message_id NOT GLOB 'scheduled-task-message:*'
  AND m.message_id NOT GLOB 'bot-welcome:*'
  AND m.message_id NOT GLOB 'bot-inbound:*'
  AND m.message_id NOT GLOB 'bot-peer:*'`;

// Count delimiters and escaped text too.
const size = ({ role, text }: TranscriptMessage) => JSON.stringify({ role, text }).length + 1;

/**
 * Packs turns, oldest first, until one does not fit. Leaves out text that looks like a credential.
 * `last` is the newest turn packed to its end, so every later one is still unread. Only a turn
 * longer than the budget is split. Then `readThrough` is the last message taken from it, and
 * passing that as `from` goes on after it.
 */
export function packTurns<Turn extends { readonly runId: string }, Row extends TranscriptRow>(
  turns: ReadonlyArray<Turn>,
  rows: ReadonlyArray<Row>,
  budget: number,
  from: string | null = null,
) {
  const messages: Array<TranscriptMessage> = [];
  const packedRows: Array<Row> = [];
  // The opening bracket.
  let remaining = budget - 1;
  let last: Turn | undefined;
  let readThrough: string | null = null;
  for (const turn of turns) {
    const written = rows.filter((row) => row.runId === turn.runId);
    const said = written
      .slice(written.findIndex((row) => row.messageId === from) + 1)
      .filter((row) => row.text && !TextGeneration.looksLikeCredential(row.text));
    if (messages.length > 0 && said.reduce((sum, row) => sum + size(row), 0) > remaining) break;
    for (const row of said) {
      // Always take one, so that a message longer than the budget cannot stop the reading.
      if (messages.length > 0 && size(row) > remaining)
        return { messages, packedRows, last, readThrough };
      packedRows.push(row);
      messages.push({ role: row.role, text: row.text });
      remaining -= size(row);
      readThrough = row.messageId;
    }
    last = turn;
    readThrough = null;
  }
  return { messages, packedRows, last, readThrough };
}

/** Whole rows only, skipping any that do not fit. Never give the model a cut fact to edit. */
export function boundedRows<A>(rows: ReadonlyArray<A>, budget: number) {
  const result: A[] = [];
  let remaining = budget - 1;
  for (const row of rows) {
    const added = JSON.stringify(row).length + 1;
    if (added > remaining) continue;
    remaining -= added;
    result.push(row);
  }
  return result;
}
