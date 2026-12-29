import {
  recipientMentionAt,
  sameComposerRecipientName,
} from "@t3tools/tasks-contracts/recipientMentions";
import type { TaskAgentId } from "@t3tools/tasks-contracts/v1";

type Member = { readonly id: TaskAgentId; readonly name: string };

export type GroupAddress = {
  readonly kind: "direct" | "hint" | "ambiguous";
  readonly ids: ReadonlyArray<TaskAgentId>;
  /** Opening mentions that name no active member, for the Chief bot to answer for. */
  readonly unresolved?: ReadonlyArray<string>;
};

/** One mention as the composer writes it, whoever it names: quoted, or up to a separator. */
const ANY_MENTION = /^@(?:"((?:\\.|[^"\\])*)"|([^\s,，、،&"]+))/u;

const afterMention = (text: string) => text.replace(/^(?:[\s,，、،&]|and\b)+/iu, "");

/** Match only the opening address. A name elsewhere can just be a topic.
 * The composer quotes multi-word names and uses the id for duplicate names. */
export function groupAddress(text: string, roster: ReadonlyArray<Member>): GroupAddress | null {
  const prompt = text.trimStart().normalize("NFC");
  if (!prompt || prompt.startsWith('"')) return null;
  const explicit = prompt.startsWith("@");
  let rest = explicit ? prompt : `@${prompt}`;
  const ids = new Set<TaskAgentId>();
  const unresolved: Array<string> = [];
  const direct = (members: ReadonlyArray<TaskAgentId>): GroupAddress => ({
    kind: "direct",
    ids: members,
    ...(unresolved.length > 0 && { unresolved }),
  });
  while (rest.startsWith("@")) {
    if (explicit && recipientMentionAt(rest, 0, [{ name: "everyone" }])) {
      return direct(roster.map((member) => member.id));
    }
    const match = recipientMentionAt(rest, 0, roster);
    if (
      !match ||
      (!explicit && !sameComposerRecipientName(rest.slice(1, match.end), match.recipient.name))
    ) {
      const unknown = explicit ? ANY_MENTION.exec(rest) : null;
      if (unknown === null) break;
      unresolved.push(unknown[1]?.replace(/\\(.)/gu, "$1") ?? unknown[2]!);
      rest = afterMention(rest.slice(unknown[0].length));
      continue;
    }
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
    // it” might only be about that member, so leave it to the Chief bot.
    if (!explicit) {
      const addressed =
        /^\s*(?:[,，、،:?!？]|(?:are|can|could|would|will|did|do|have)\s+you\b)/iu.test(rest);
      return { kind: addressed ? "direct" : "hint", ids: [...ids] };
    }
    rest = afterMention(rest);
  }
  return ids.size === 0 ? null : direct([...ids]);
}
