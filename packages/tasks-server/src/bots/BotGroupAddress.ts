import {
  recipientMentionAt,
  sameComposerRecipientName,
  startsMention,
} from "@t3tools/tasks-contracts/recipientMentions";
import type { TaskAgentId } from "@t3tools/tasks-contracts/v1";

type Member = { readonly id: TaskAgentId; readonly name: string };

export type GroupAddress = {
  readonly kind: "direct" | "hint" | "ambiguous";
  readonly ids: ReadonlyArray<TaskAgentId>;
};

/** Explicit mentions can appear anywhere. A bare name only addresses the
 * opening of a message. The composer uses ids for names shared by two bots. */
export function groupAddress(text: string, roster: ReadonlyArray<Member>): GroupAddress | null {
  const prompt = text.trimStart().normalize("NFC");
  if (!prompt) return null;
  const ambiguous = (member: Member) =>
    roster.some(
      (other) => other.id !== member.id && sameComposerRecipientName(other.name, member.name),
    );
  const ids = new Set<TaskAgentId>();
  let hint: GroupAddress | null = null;
  if (!prompt.startsWith("@") && !prompt.startsWith('"')) {
    const opening = recipientMentionAt(`@${prompt}`, 0, roster);
    if (
      opening &&
      sameComposerRecipientName(prompt.slice(0, opening.end - 1), opening.recipient.name)
    ) {
      const rest = prompt.slice(opening.end - 1);
      if (ambiguous(opening.recipient)) hint = { kind: "ambiguous", ids: [] };
      else if (/^\s*(?:[,，:،?!？]|(?:are|can|could|would|will|did|do|have)\s+you\b)/iu.test(rest))
        ids.add(opening.recipient.id);
      else hint = { kind: "hint", ids: [opening.recipient.id] };
    }
  }
  // Avoid starting calls from pasted examples, quoted replies, addresses and paths.
  const tokens = /^[ \t]*>[^\n]*|```[\s\S]*?(?:```|(?![\s\S]))|`[^`\n]*`|"(?:\\.|[^"\\\n])*"|@/gmu;
  for (let match = tokens.exec(prompt); match; match = tokens.exec(prompt)) {
    const at = match.index;
    if (match[0] !== "@" || !startsMention(prompt, at) || /[/\\@.#]/u.test(prompt.charAt(at - 1)))
      continue;
    if (recipientMentionAt(prompt, at, [{ name: "everyone" }])) {
      return { kind: "direct", ids: roster.map((member) => member.id) };
    }
    const member = recipientMentionAt(prompt, at, roster);
    if (!member) continue;
    if (!member.picked && ambiguous(member.recipient)) return { kind: "ambiguous", ids: [] };
    ids.add(member.recipient.id);
    tokens.lastIndex = member.end;
  }
  return ids.size === 0 ? hint : { kind: "direct", ids: [...ids] };
}
