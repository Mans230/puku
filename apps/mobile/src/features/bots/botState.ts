import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { englishLanguageName } from "@t3tools/client-runtime/locales";
import { isBotWelcomeRun, personHasWrittenInThread } from "@t3tools/client-runtime/user-message";
import type {
  EnvironmentId,
  ScopedProjectRef,
  ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import type { BotList } from "@t3tools/tasks-client/bots/botList";
import { placeholderBotName } from "@t3tools/tasks-client/bots/botForm";
import {
  activeBots,
  addressableBots,
  isBotArchived,
  sameBotFact,
} from "@t3tools/tasks-client/bots/bots";
import { isUnknownMethodError, type TasksWebRpcClient } from "@t3tools/tasks-client/rpc";
import {
  botTaskRunRequest,
  botTaskRunRequestStatus,
  botTaskStatus,
  topBotStatus,
  type BotStatusCandidate,
} from "@t3tools/tasks-client/bots/botStatus";
import {
  composerRecipientMention,
  matchComposerRecipients,
  parseComposerRecipientMessage,
  sameComposerRecipientName,
} from "@t3tools/tasks-client/composerRecipients";
import {
  botMemoryContext,
  type Bot,
  type BotMemory,
  type TaskAgentId,
} from "@t3tools/tasks-contracts/v1";
import { Atom } from "effect/reactivity";

import { scopedThreadKey } from "../../lib/scopedEntities";
import { resolveThreadListRowStatus, threadHasUnseenCompletion } from "../threads/threadList";

export function newBotIdentity(name: string, instructions: string, locale: string) {
  return {
    name: name.trim() || placeholderBotName(instructions),
    welcome: { language: englishLanguageName(locale), chooseName: !name.trim() },
  };
}

// A lost response retries the same welcome. After confirmation the next one is intentional.
export function createBotIntroduction(uuid: () => string) {
  let requestId = uuid();
  return async (
    client: Pick<TasksWebRpcClient["bots"], "introduce">,
    agentId: TaskAgentId,
    locale: string,
  ) => {
    await client.introduce({ agentId, requestId, language: englishLanguageName(locale) });
    requestId = uuid();
  };
}

const UNFINISHED_RUN = new Set(["preparing", "queued", "starting", "running", "waiting"]);

export function botOpening(
  shell: Pick<EnvironmentThreadShell, "latestUserAuthoredMessageAt">,
  detail: {
    readonly visibleTurnItems: Parameters<typeof personHasWrittenInThread>[1];
    readonly runs: readonly { readonly status: string; readonly userMessageId: string }[];
  } | null,
  pending: boolean,
) {
  if (!detail || pending || personHasWrittenInThread(shell, detail.visibleTurnItems)) return null;
  const last = detail.runs.at(-1);
  // A starter sent during a turn would steer it, and the welcome turn does no work.
  if (last && UNFINISHED_RUN.has(last.status)) return null;
  if (!last || !isBotWelcomeRun(last)) return "starters";
  return last.status === "failed" ? "retry" : "welcomed";
}

/** One computer's bots, or where its list stands. */
export type BotSection =
  | { readonly environmentId: EnvironmentId; readonly state: "loading" }
  | { readonly environmentId: EnvironmentId; readonly state: "failed" }
  | {
      readonly environmentId: EnvironmentId;
      readonly state: "ready";
      readonly bots: ReadonlyArray<Bot>;
      /** Shown from the phone's saved copy until the computer's list loads; not to edit from. */
      readonly saved?: true;
    };

/**
 * A computer's part of the Bots section. A computer without Tasks, or whose server predates
 * bots, has none; a list that loaded once keeps showing through a later failure. Until the list
 * loads, and while the computer is away, the bots saved on the phone stand in for it; a computer
 * away with none saved has no section.
 */
export function botSectionOf(
  environmentId: EnvironmentId,
  availability: "loading" | "unavailable" | "enabled",
  list: BotList,
  known: { readonly saved?: ReadonlyArray<Bot> | null; readonly connected?: boolean } = {},
): BotSection | null {
  if (availability === "unavailable" || list.unsupported) return null;
  if (list.loaded) return { environmentId, state: "ready", bots: list.bots };
  if (known.saved) return { environmentId, state: "ready", bots: known.saved, saved: true };
  if (known.connected === false) return null;
  if (availability === "enabled" && list.failed) return { environmentId, state: "failed" };
  return { environmentId, state: "loading" };
}

/**
 * Offer the first connected computer the device can write to. When every computer is
 * offline the first form explains how to reconnect.
 */
export function newBotEnvironmentId(
  sections: ReadonlyArray<BotSection>,
  environments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly connectionState: string;
  }>,
  writable: ReadonlySet<EnvironmentId>,
): EnvironmentId | null {
  const online = new Set(
    environments
      .filter((environment) => environment.connectionState === "connected")
      .map((environment) => environment.environmentId),
  );
  const connected = sections.filter((section) => online.has(section.environmentId));
  if (connected.length === 0) return sections[0]?.environmentId ?? null;
  return connected.find((section) => writable.has(section.environmentId))?.environmentId ?? null;
}

export interface ShownBot {
  readonly environmentId: EnvironmentId;
  readonly bot: Bot;
}

export function archivedBots(
  sections: ReadonlyArray<BotSection>,
  search: string,
  order: "newest" | "oldest",
): ShownBot[] {
  const query = search.trim().toLocaleLowerCase();
  return sections
    .flatMap((section) =>
      section.state === "ready"
        ? section.bots
            .filter(
              (bot) => isBotArchived(bot) && bot.agent.name.toLocaleLowerCase().includes(query),
            )
            .map((bot) => ({ environmentId: section.environmentId, bot }))
        : [],
    )
    .sort((left, right) => {
      const byDate = (left.bot.agent.archivedAt ?? "").localeCompare(
        right.bot.agent.archivedAt ?? "",
      );
      return order === "newest" ? -byDate : byDate;
    });
}

export function botRoutines<T extends { readonly threadId: ThreadId | null }>(
  bot: Pick<Bot, "threadId">,
  tasks: readonly T[],
) {
  return tasks.filter((task) => task.threadId === bot.threadId);
}

/**
 * The bots the Chats list shows: those not archived, in the chosen project when one is chosen,
 * whose name matches the search.
 */
export function shownBots(
  sections: ReadonlyArray<BotSection>,
  filter: {
    readonly projectRefs: ReadonlyArray<ScopedProjectRef> | null;
    readonly query: string;
  },
): ReadonlyArray<ShownBot> {
  const query = filter.query.trim().toLocaleLowerCase();
  return sections.flatMap((section) =>
    section.state !== "ready"
      ? []
      : activeBots(section.bots)
          .filter(
            (bot) =>
              (filter.projectRefs === null ||
                filter.projectRefs.some(
                  (ref) =>
                    ref.environmentId === section.environmentId && ref.projectId === bot.projectId,
                )) &&
              (query === "" || bot.agent.name.toLocaleLowerCase().includes(query)),
          )
          .map((bot) => ({ environmentId: section.environmentId, bot })),
  );
}

/** The bot chats of the loaded lists, which Chats leaves to the Bots section as the desktop does. */
export function botChatKeys(sections: ReadonlyArray<BotSection>): ReadonlySet<string> {
  return new Set(
    sections.flatMap((section) =>
      section.state === "ready"
        ? section.bots.map((bot) => scopedThreadKey(section.environmentId, bot.threadId))
        : [],
    ),
  );
}

type BotChatShell = Parameters<typeof resolveThreadListRowStatus>[0] &
  Pick<EnvironmentThreadShell, "interactionMode" | "hasActionableProposedPlan">;

/** The bot chat's status as its thread row shows it; a reply reads Completed until it is opened. */
export function botChatStatus(chat: BotChatShell | null): BotStatusCandidate | null {
  if (!chat) return null;
  const status = resolveThreadListRowStatus(chat);
  // A connection state is the environment's, not the bot's.
  if (status === "connecting" || status === "reconnecting" || status === "offline") return null;
  if (status !== "ready") return { kind: status, detail: null };
  if (chat.interactionMode === "plan" && chat.hasActionableProposedPlan)
    return { kind: "input", detail: "planReview" };
  return threadHasUnseenCompletion(chat) ? { kind: "done", detail: null } : null;
}

type BotStatusThreads = Pick<Bot, "threadId" | "activeTaskRunThreadIds" | "latestTaskRun">;

/**
 * The bot's one status, as the desktop's Bots section decides it: its chat, its latest
 * background task, and any task from its chat that waits for the user.
 */
export function botStatusOf(
  bot: BotStatusThreads,
  shell: (threadId: ThreadId) => EnvironmentThreadShell | null,
): BotStatusCandidate | null {
  const chat = shell(bot.threadId);
  const run = bot.latestTaskRun;
  return topBotStatus(
    botChatStatus(chat),
    botTaskStatus(run?.status, run ? shell(run.threadId) : null, {
      completedAt: run?.completedAt,
      lastVisitedAt: chat?.lastVisitedAt,
    }),
    botTaskRunRequestStatus(botTaskRunRequest((bot.activeTaskRunThreadIds ?? []).map(shell))),
  );
}

type ShellAtom = (ref: ScopedThreadRef) => Atom.Atom<EnvironmentThreadShell | null>;

// Visits clear the unread badge, so a bot needs live shells, but only its own and its tasks'.
export function botRowStatusAtom(
  environmentId: EnvironmentId,
  bot: BotStatusThreads,
  shell: ShellAtom,
) {
  return Atom.make((get) =>
    botStatusOf(bot, (threadId) => get(shell({ environmentId, threadId }))),
  ).pipe(
    Atom.withEquality<BotStatusCandidate | null>(
      (a, b) => a?.kind === b?.kind && a?.detail === b?.detail,
    ),
  );
}

/** Re-read the group on changes to members' turns and requests, not on each streaming tick. */
export function groupTurnsAtom(
  environmentId: EnvironmentId,
  members: ReadonlyArray<Pick<Bot, "threadId">>,
  shell: ShellAtom,
) {
  return Atom.make((get) =>
    JSON.stringify(
      members.map(({ threadId }) => {
        const chat = get(shell({ environmentId, threadId }));
        return [
          threadId,
          chat?.latestRun?.runId,
          chat?.latestRun?.status,
          chat?.hasPendingUserInput,
          chat?.hasPendingApprovals,
        ];
      }),
    ),
  );
}

interface MentionableBot {
  readonly id: string;
  readonly name: string;
  readonly bot: Bot;
}

/** Group rooms and their hidden member sessions never route a mention to a private chat. */
export const isBotGroupThread = (id: ThreadId) =>
  id.startsWith("bot-group:") || id.startsWith("bot-member:");

const mentionable = (bots: ReadonlyArray<Bot>, threadId: ThreadId): MentionableBot[] =>
  threadId.startsWith("bot-member:")
    ? []
    : addressableBots(bots, threadId).map((bot) => ({
        id: bot.agent.id,
        name: bot.agent.name,
        bot,
      }));

/** The bots an `@` query in this thread's composer offers, best match first. */
export function matchMentionBots(
  bots: ReadonlyArray<Bot>,
  threadId: ThreadId,
  query: string,
): ReadonlyArray<Bot> {
  return matchComposerRecipients(mentionable(bots, threadId), query).map(({ bot }) => bot);
}

/** The other bots this thread's `@Name` could mean, since bot names need not be unique. */
export const botsSharingName = (bot: Bot, bots: ReadonlyArray<Bot>, threadId: ThreadId) =>
  addressableBots(bots, threadId).filter(
    (other) =>
      other.agent.id !== bot.agent.id &&
      sameComposerRecipientName(other.agent.name, bot.agent.name),
  );

/**
 * What the composer writes for a bot picked from the `@` menu: its name, or its id when another
 * bot here shares the name, so the message reaches the bot that was picked.
 */
export const botMentionText = (bot: Bot, bots: ReadonlyArray<Bot>, threadId: ThreadId) =>
  composerRecipientMention(
    botsSharingName(bot, bots, threadId).length > 0 ? bot.agent.id : bot.agent.name,
  );

const mentionsById = (draft: string, bot: Bot) => {
  const text = draft.normalize("NFC");
  return [bot.agent.id, `"${bot.agent.id}"`].some((key) => text.includes(`@${key}`));
};

export type BotMentionMessage =
  | { readonly kind: "send"; readonly bot: Bot; readonly text: string }
  | { readonly kind: "empty"; readonly bot: Bot }
  | { readonly kind: "attachments"; readonly bot: Bot }
  | { readonly kind: "several"; readonly bots: ReadonlyArray<Bot> }
  /** A typed `@Name` that more than one bot answers to. */
  | { readonly kind: "ambiguous"; readonly bot: Bot };

/**
 * Where a draft goes: to the bot whose `@Name` opens it, as on the desktop, or to this thread
 * (null). A message to a bot is text only and names one bot.
 */
export function botMentionMessage(input: {
  readonly draft: string;
  readonly hasAttachments: boolean;
  readonly bots: ReadonlyArray<Bot>;
  readonly threadId: ThreadId;
}): BotMentionMessage | null {
  if (isBotGroupThread(input.threadId)) return null;
  const message = parseComposerRecipientMessage(
    input.draft,
    mentionable(input.bots, input.threadId),
  );
  if (message === null) return null;
  if ("recipients" in message)
    return { kind: "several", bots: message.recipients.map(({ bot }) => bot) };
  const { bot } = message.recipient;
  if (
    botsSharingName(bot, input.bots, input.threadId).length > 0 &&
    !mentionsById(input.draft, bot)
  )
    return { kind: "ambiguous", bot };
  if (input.hasAttachments) return { kind: "attachments", bot };
  if (message.text === "") return { kind: "empty", bot };
  return { kind: "send", bot, text: message.text };
}

export async function loadBotMemory(
  client: Pick<TasksWebRpcClient["bots"], "memory" | "archivedMemory">,
  agentId: TaskAgentId,
) {
  const [active, archived] = await Promise.all([
    client.memory({ agentId }),
    client.archivedMemory({ agentId }).catch((cause: unknown) => {
      if (isUnknownMethodError(cause)) return null;
      throw cause;
    }),
  ]);
  return { entries: botMemoryContext(active).entries, archived };
}

export type BotMemoryPage = Awaited<ReturnType<typeof loadBotMemory>>;

export { sameBotFact };

/** The version shown to the person, including the comparison shown before Overwrite. */
export function reviewedBotFact({ agentId, id, updatedAt }: BotMemory) {
  return { agentId, id, expectedUpdatedAt: updatedAt };
}

export async function changeBotFact(
  client: Pick<TasksWebRpcClient["bots"], "memory" | "remember" | "forget">,
  original: BotMemory,
  text: string | null,
) {
  const { agentId, id } = original;
  // Keep the preflight for older hosts. The revision also protects against a race after the read.
  const current = await client.memory({ agentId });
  const entry = current.find((fact) => fact.id === id);
  if (!entry || !sameBotFact(entry, original)) {
    return { conflict: true, entries: botMemoryContext(current).entries };
  }
  const next = current.filter((fact) => fact.id !== id);
  if (text === null) await client.forget(reviewedBotFact(original));
  else {
    const { projectId, source, inclusion } = entry;
    next.push(
      await client.remember({
        ...reviewedBotFact(original),
        projectId,
        source,
        ...(inclusion ? { inclusion } : {}),
        text: text.trim(),
      }),
    );
  }
  return { conflict: false, entries: botMemoryContext(next).entries };
}

export function applyBotMemoryChange(page: BotMemoryPage, saved: BotMemory): BotMemoryPage {
  const other = page.entries.filter((entry) => entry.id !== saved.id);
  return {
    entries: botMemoryContext([...other, saved]).entries,
    archived: page.archived?.filter((entry) => entry.id !== saved.id) ?? null,
  };
}
