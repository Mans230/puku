export interface NamedRecipient {
  readonly id?: string | undefined;
  readonly name: string;
}

export const foldRecipientName = (text: string) => text.normalize("NFC").toLowerCase();
const sameName = (left: string, right: string) =>
  foldRecipientName(left) === foldRecipientName(right);

/** Whether two recipients' names read the same to the mention parser. */
export const sameComposerRecipientName = sameName;

const sameId = (recipient: NamedRecipient, key: string) =>
  recipient.id !== undefined && recipient.id.normalize("NFC") === key.normalize("NFC");

/** The recipient a mention names, by id first so duplicate names stay distinct, then by name. */
export const findComposerRecipient = <R extends NamedRecipient>(
  recipients: ReadonlyArray<R>,
  key: string,
) =>
  recipients.find((recipient) => sameId(recipient, key)) ??
  recipients.find((recipient) => sameName(recipient.name, key.normalize("NFC")));

/**
 * The recipient a mention chip shows: only one picked from the `@` menu, which writes its id.
 * A typed `@Name` stays an ordinary mention, since it addresses the bot only at the start.
 */
export const findComposerRecipientChip = <R extends NamedRecipient>(
  recipients: ReadonlyArray<R>,
  key: string,
) => recipients.find((recipient) => sameId(recipient, key));

const QUOTED_NAME = /^"((?:\\.|[^"\\])*)"/u;
const WORD_CHARACTER = /[\p{L}\p{N}\p{M}_]/u;
// Punctuation that ends a sentence after the mention, unless a word follows it, as in a file name.
const JOINING_PUNCTUATION = /[./\\]/u;

export const startsMention = (text: string, at: number) =>
  text.charAt(at) === "@" && (at === 0 || !WORD_CHARACTER.test(text.charAt(at - 1)));

const endsMention = (text: string, at: number) => {
  const next = text.charAt(at);
  if (next === "") return true;
  if (WORD_CHARACTER.test(next) || next === "-") return false;
  return !(JOINING_PUNCTUATION.test(next) && WORD_CHARACTER.test(text.charAt(at + 1)));
};

export interface RecipientMention<R> {
  readonly recipient: R;
  readonly start: number;
  readonly end: number;
  /** Written by the `@` menu as the recipient's id, so it shows as a chip. */
  readonly picked: boolean;
}

/** The recipient mentioned at `at`, quoted or not; unquoted, the longest NFC token wins. */
export function recipientMentionAt<R extends NamedRecipient>(
  text: string,
  at: number,
  recipients: ReadonlyArray<R>,
): RecipientMention<R> | null {
  const quoted = QUOTED_NAME.exec(text.slice(at + 1));
  if (quoted) {
    const end = at + 1 + quoted[0].length;
    const key = quoted[1]!.replace(/\\(.)/gu, "$1");
    const recipient = findComposerRecipient(recipients, key);
    return recipient === undefined || !endsMention(text, end)
      ? null
      : { recipient, start: at, end, picked: sameId(recipient, key) };
  }
  const matches: Array<{ readonly recipient: R; readonly length: number; readonly byId: boolean }> =
    [];
  for (const candidate of recipients) {
    if (candidate.id !== undefined) {
      const normalizedId = candidate.id.normalize("NFC");
      const idEnd = at + 1 + normalizedId.length;
      if (text.slice(at + 1, idEnd) === normalizedId && endsMention(text, idEnd)) {
        matches.push({ recipient: candidate, length: normalizedId.length, byId: true });
        continue;
      }
    }
    const normalizedName = candidate.name.normalize("NFC");
    const nameEnd = at + 1 + normalizedName.length;
    if (sameName(text.slice(at + 1, nameEnd), normalizedName) && endsMention(text, nameEnd)) {
      matches.push({ recipient: candidate, length: normalizedName.length, byId: false });
    }
  }
  // The phone runs this too, and Hermes has no `toSorted`.
  const best = matches.sort(
    (left, right) => right.length - left.length || Number(right.byId) - Number(left.byId),
  )[0];
  return best === undefined
    ? null
    : { recipient: best.recipient, start: at, end: at + 1 + best.length, picked: best.byId };
}
