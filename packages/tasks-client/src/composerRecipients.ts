import {
  foldRecipientName as fold,
  recipientMentionAt,
  startsMention,
  type NamedRecipient,
  type RecipientMention,
} from "@t3tools/tasks-contracts/recipientMentions";

export {
  findComposerRecipient,
  findComposerRecipientChip,
  sameComposerRecipientName,
} from "@t3tools/tasks-contracts/recipientMentions";

const MAX_MENU_RECIPIENTS = 8;

/**
 * The recipients an `@` query names, best first: names that start with it, then names with a
 * word that does, then names that contain it. Ties keep the given order.
 */
export function matchComposerRecipients<R extends NamedRecipient>(
  recipients: ReadonlyArray<R>,
  query: string,
): R[] {
  const needle = fold(query.trim());
  const rank = (name: string) => {
    const lower = fold(name);
    if (lower.startsWith(needle)) return 0;
    if (lower.split(/\s+/u).some((word) => word.startsWith(needle))) return 1;
    return lower.includes(needle) ? 2 : null;
  };
  return (
    recipients
      .flatMap((recipient, index) => {
        const score = rank(recipient.name);
        return score === null ? [] : [{ recipient, score, index }];
      })
      // `flatMap` returned a new array; Hermes has no `toSorted`.
      .sort((left, right) => left.score - right.score || left.index - right.index)
      .slice(0, MAX_MENU_RECIPIENTS)
      .map(({ recipient }) => recipient)
  );
}

/**
 * Leaves out the environment's threads that are a recipient's own chat, so the `@` menu offers
 * that name once, as the recipient, and never as a thread to attach.
 */
export function withoutComposerRecipientChats<
  S extends { readonly environmentId: string; readonly id: string },
>(
  shells: ReadonlyArray<S>,
  environmentId: string,
  recipients: ReadonlyArray<{ readonly chatThreadId?: string | undefined }>,
): ReadonlyArray<S> {
  const chats = new Set(recipients.flatMap((recipient) => recipient.chatThreadId ?? []));
  if (chats.size === 0) return shells;
  return shells.filter((shell) => shell.environmentId !== environmentId || !chats.has(shell.id));
}

/**
 * What the composer writes for a chosen recipient: quoted when the token has a space, slash, or
 * quote, as the editor's `@"…"` mention, so the whole token shows as one chip.
 */
export const composerRecipientMention = (value: string) =>
  /^[^\s@"/]+$/u.test(value) ? `@${value} ` : `@"${value.replace(/["\\]/gu, "\\$&")}" `;

// What follows a mention that opens the message, such as "@Nova, check the build".
const LEADING_SEPARATOR = /^[\s,;:.!?]*/u;

export type ComposerRecipientMessage<R> =
  | { readonly recipient: R; readonly text: string }
  /** More than one recipient is addressed, so the message goes to none of them. */
  | { readonly recipients: ReadonlyArray<R> };

/**
 * The recipient a prompt is addressed to: a chip picked from the `@` menu anywhere, or an `@Name`
 * that opens the message; any other `@Name` is ordinary text. The opening mention is dropped with
 * the punctuation after it; a chip elsewhere becomes the plain name.
 */
export function parseComposerRecipientMessage<R extends NamedRecipient>(
  prompt: string,
  recipients: ReadonlyArray<R>,
): ComposerRecipientMessage<R> | null {
  if (recipients.length === 0) return null;
  const text = prompt.normalize("NFC");
  const mentions: Array<RecipientMention<R>> = [];
  for (let at = text.indexOf("@"); at !== -1; at = text.indexOf("@", at + 1)) {
    if (!startsMention(text, at)) continue;
    const mention = recipientMentionAt(text, at, recipients);
    if (mention === null) continue;
    mentions.push(mention);
    at = mention.end - 1;
  }
  const opening =
    mentions[0] !== undefined && text.slice(0, mentions[0].start).trim() === ""
      ? mentions[0]
      : null;
  const addressing = mentions.filter((mention) => mention === opening || mention.picked);
  const named = [...new Set(addressing.map((mention) => mention.recipient))];
  if (named.length === 0) return null;
  if (named.length > 1) return { recipients: named };
  const recipient = named[0]!;
  let message = "";
  let from = 0;
  for (const mention of addressing) {
    message += text.slice(from, mention.start);
    if (mention === opening) {
      from = mention.end + LEADING_SEPARATOR.exec(text.slice(mention.end))![0].length;
    } else {
      message += recipient.name;
      from = mention.end;
    }
  }
  return { recipient, text: (message + text.slice(from)).trim() };
}
