// oxlint-disable-next-line effecttsgo/node-builtin-import -- The synchronous task ID and snapshot builders must reproduce the existing SHA-256 identifiers.
import * as NodeCrypto from "node:crypto";
import type {
  TurnContext,
  TurnContextInput,
} from "../../../../apps/server/src/orchestration-v2/TurnContext.ts";

export const shortHash = (value: string) =>
  NodeCrypto.createHash("sha256").update(value).digest("hex").slice(0, 16);

// Claude Code replaces a hook's text over 10,000 characters with a short preview.
export const RECOVERY_CHARACTERS = 9900;

/** Both ends of a note matter. The last lines often identify a pending message. */
export const cutMiddle = (text: string, length: number, what: string) => {
  if (text.length <= length) return text;
  const marker = `\n[Puku shortened ${what} after a compaction: the middle is missing here.]\n`;
  const half = Math.max(0, Math.floor((length - marker.length) / 2));
  return `${text.slice(0, half).toWellFormed()}${marker}${text.slice(text.length - half).toWellFormed()}`;
};

export const recoveryNote = (note: string) =>
  note === "" ? "" : `${cutMiddle(note.trim(), 3000, "this note")}\n`;

/** Restore from a snapshot. Running the address resolver again could resend a question. */
export function groupTurnContext(
  input: TurnContextInput,
  text: string,
  options: {
    readonly readOnly?: boolean;
    readonly compact?: (budget: number) => string;
    readonly unchanged?: string;
  } = {},
): TurnContext {
  const marker = `group:${shortHash(text)}`;
  return {
    text,
    marker,
    ...(options.readOnly && { readOnly: true }),
    ...(input.deliveredMarker === marker && { update: options.unchanged ?? "" }),
    recovery: (note = "") => {
      const start = recoveryNote(note);
      const budget = RECOVERY_CHARACTERS - start.length;
      const body = text.length > budget && options.compact ? options.compact(budget) : text;
      return start + cutMiddle(body, budget, "the group context");
    },
  };
}
