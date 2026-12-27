import {
  recipientMentionAt,
  sameComposerRecipientName,
} from "@t3tools/tasks-contracts/recipientMentions";
import type { TaskAgentId } from "@t3tools/tasks-contracts/v1";

type Member = { readonly id: TaskAgentId; readonly name: string };

export type GroupAddress = {
  readonly kind: "direct" | "hint" | "ambiguous";
  readonly ids: ReadonlyArray<TaskAgentId>;
};

/** Match only the opening address. A name elsewhere can just be a topic.
 * The composer quotes multi-word names and uses the id for duplicate names. */
export function groupAddress(text: string, roster: ReadonlyArray<Member>): GroupAddress | null {
  const prompt = text.trimStart().normalize("NFC");
  if (!prompt || prompt.startsWith('"')) return null;
  const explicit = prompt.startsWith("@");
  let rest = explicit ? prompt : `@${prompt}`;
  const ids = new Set<TaskAgentId>();
  while (rest.startsWith("@")) {
    if (explicit && recipientMentionAt(rest, 0, [{ name: "everyone" }])) {
      return { kind: "direct", ids: roster.map((member) => member.id) };
    }
    const match = recipientMentionAt(rest, 0, roster);
    if (
      !match ||
      (!explicit && !sameComposerRecipientName(rest.slice(1, match.end), match.recipient.name))
    )
      break;
    if (
      (!match.picked || !explicit) &&
      roster.some(
        (other) =>
          other.id !== match.recipient.id &&
          sameComposerRecipientName(other.name, match.recipient.name),
      )
    )
      return { kind: "ambiguous", ids: [] };
    ids.add(match.recipient.id);
    rest = rest.slice(match.end);
    // “Puku, …” and “puku are you …” address the member. “Puku reviewed
    // it” might only be about that member, so leave it to the lead.
    if (!explicit) {
      const addressed =
        /^\s*(?:[,，:،?!？]|(?:are|can|could|would|will|did|do|have)\s+you\b)/iu.test(rest);
      return { kind: addressed ? "direct" : "hint", ids: [...ids] };
    }
    rest = rest.replace(/^(?:[\s,&]|and\b)+/iu, "");
  }
  return ids.size === 0 ? null : { kind: "direct", ids: [...ids] };
}
