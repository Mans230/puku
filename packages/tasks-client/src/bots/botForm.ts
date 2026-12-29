import type { ModelSelection, ProjectId, RuntimeMode, ThreadId } from "@t3tools/contracts";
import {
  BotAppearance,
  type Bot,
  type BotMemoryMode,
  type BotMemoryReview,
  type BotWriteInput,
  type TaskAgentId,
} from "@t3tools/tasks-contracts/v1";

/** What a new bot is told to do until the user writes its instructions. */
export const DEFAULT_BOT_INSTRUCTIONS =
  "Help the user, remember useful facts, and keep them informed about your work.";

/** The bot settings page's fields, as the desktop and the phone edit them. */
export interface BotForm {
  readonly id: TaskAgentId;
  /** The chat a new bot adopts; absent for a bot that gets a new chat. */
  readonly threadId?: ThreadId;
  readonly name: string;
  readonly appearance: BotAppearance;
  readonly instructions: string;
  readonly projectId: ProjectId | null;
  readonly selection: ModelSelection | undefined;
  readonly runtimeMode: RuntimeMode;
  readonly memoryMode: BotMemoryMode;
  readonly memoryReview?: BotMemoryReview | undefined;
  /** For a new bot only: how it introduces itself. */
  readonly welcome?: BotWriteInput["welcome"];
}

type BotEdits = Partial<Omit<BotForm, "id" | "threadId" | "welcome">>;

/** A delayed autosave must not replace fields another device edited after our last refresh. */
export function botSettingsEdit(
  input: BotWriteInput,
  threadId: ThreadId,
  edits: BotEdits,
): BotWriteInput {
  const fields = Object.keys(edits) as Array<keyof BotEdits>;
  return { ...input, settingsEdit: { threadId, fields } };
}

// The server trims a bot's name and instructions, so it never shows the spaces typed around them.
const sameSetting = (key: keyof BotEdits, left: unknown, right: unknown) =>
  (key === "name" || key === "instructions") &&
  typeof left === "string" &&
  typeof right === "string"
    ? left.trim() === right.trim()
    : JSON.stringify(left) === JSON.stringify(right);

/** Once a refreshed bot acknowledges an edit, later changes on another device should be visible. */
export function pendingBotEdits(edits: BotEdits, saved: BotEdits) {
  const pending = { ...edits };
  for (const key of Object.keys(edits) as Array<keyof BotEdits>) {
    if (sameSetting(key, edits[key], saved[key])) delete pending[key];
  }
  return pending;
}

/** Sent changes await a list refresh. A second save can still fail independently. */
export interface BotEditState {
  readonly changes: BotEdits;
  readonly saved?: BotEdits;
  readonly savedAt?: string | undefined;
  readonly sent: BotEdits;
  readonly sentAt?: string | undefined;
  readonly writing?: BotEdits | undefined;
  /** Settings that appeared in a list before the save RPC returned. */
  readonly observed?: BotEdits | undefined;
}

/** Drop an undo only when no outstanding save of that field can still change its value. */
export function reconcileBotEdits(
  state: BotEditState,
  refreshed?: BotEdits,
  savedAt = state.savedAt,
): BotEditState {
  const saved = refreshed ?? state.saved;
  if (!saved) return state;
  const newer = savedAt !== undefined && state.sentAt !== undefined && savedAt > state.sentAt;
  const sent = newer ? {} : refreshed ? pendingBotEdits(state.sent, saved) : state.sent;
  let observed = state.observed;
  if (refreshed && state.writing) {
    const confirmed = { ...state.writing };
    for (const key of Object.keys(state.writing) as Array<keyof BotEdits>) {
      // Repeating the snapshot from before a pending undo does not acknowledge the undo.
      if (
        sameSetting(key, state.saved?.[key], saved[key]) ||
        !sameSetting(key, state.writing[key], saved[key])
      ) {
        delete confirmed[key];
      }
    }
    if (Object.keys(confirmed).length) observed = { ...observed, ...confirmed };
  }
  const changes = { ...state.changes };
  let dropped = false;
  for (const key of Object.keys(changes) as Array<keyof BotEdits>) {
    if (key in sent || (state.writing && key in state.writing)) continue;
    if (
      sameSetting(key, changes[key], saved[key]) ||
      (newer && key in state.sent && sameSetting(key, changes[key], state.sent[key]))
    ) {
      delete changes[key];
      dropped = true;
    }
  }
  return { ...state, saved, savedAt, sent, observed, changes: dropped ? changes : state.changes };
}

export interface BotSaveReceipt {
  readonly writing: BotEdits;
  readonly updatedAt: string;
}

/** A field still displayed while awaiting a refresh need not be sent again. */
export function botEditsToWrite(state: BotEditState, completed?: BotSaveReceipt | null): BotEdits {
  // A queued write can run before React has rendered the preceding save's result.
  const { changes, sent } = completed
    ? endBotEditSave(state, completed.writing, true, completed.updatedAt)
    : state;
  const fields = { ...changes };
  for (const key of Object.keys(sent) as Array<keyof BotEdits>) {
    if (sameSetting(key, fields[key], sent[key])) delete fields[key];
  }
  return fields;
}

export function endBotEditSave(
  state: BotEditState,
  writing: BotEdits,
  succeeded: boolean,
  updatedAt?: string,
): BotEditState {
  if (state.writing !== writing) return state;
  const sent = { ...state.sent, ...(succeeded ? writing : {}) };
  let changes = state.changes;
  if (succeeded && state.observed) {
    // The list may already show a different device's edit after acknowledging ours.
    for (const key of Object.keys(state.observed) as Array<keyof BotEdits>) {
      delete sent[key];
    }
    changes = pendingBotEdits(changes, state.observed);
  }
  return reconcileBotEdits({
    ...state,
    changes,
    writing: undefined,
    observed: undefined,
    sent,
    sentAt: succeeded ? updatedAt : state.sentAt,
  });
}

/**
 * What a text field shows for a form that drops the spaces around its text: the text as typed,
 * so the space before the next word stays, until the form holds another text.
 */
export const shownBotText = (typed: string, text: string) =>
  typed.trim() === text.trim() ? typed : text;

/** Shown until a bot the person did not name picks its own name: the description's first words. */
export function placeholderBotName(description: string): string {
  const line = description.trim().split(/\s+/u).slice(0, 5).join(" ");
  return [...line].slice(0, 40).join("").trim();
}

/** The save request for a form, or null while a required field is empty. */
export function botWriteInput(
  form: BotForm,
  saved?: Pick<Bot["agent"], "config">,
): BotWriteInput | null {
  if (
    form.name.trim() === "" ||
    form.instructions.trim() === "" ||
    form.selection === undefined ||
    form.projectId === null
  )
    return null;
  return {
    id: form.id,
    ...(form.threadId ? { threadId: form.threadId } : {}),
    projectId: form.projectId,
    // The bot lives in one project; its memory is global or that project's.
    allowedProjectIds: [form.projectId],
    name: form.name.trim(),
    appearance: form.appearance,
    memoryMode: form.memoryMode,
    ...(form.memoryReview ? { memoryReview: form.memoryReview } : {}),
    ...(form.welcome && !saved && !form.threadId ? { welcome: form.welcome } : {}),
    config: {
      ...saved?.config,
      // Task agents require a role; bots describe themselves through instructions.
      role: saved?.config.role ?? "Personal assistant",
      instructions: form.instructions.trim(),
      modelSelection: form.selection,
      runtimeMode: form.runtimeMode,
    },
  };
}

const pick = <T>(values: ReadonlyArray<T>, random: () => number): T =>
  values[Math.min(values.length - 1, Math.floor(random() * values.length))]!;

/** Randomize appearance: any shape, color and accessory. */
export function randomBotAppearance(random: () => number = Math.random): BotAppearance {
  const { shape, color, accessory } = BotAppearance.fields;
  return {
    shape: pick(shape.literals, random),
    color: pick(color.literals, random),
    accessory: pick(accessory.literals, random),
  };
}

/**
 * The bot's project as the settings form last saw it, the projects the form has sent since
 * then that the bot has not shown yet, and whether a save is running.
 */
export interface BotProjectSync {
  readonly saved: ProjectId | undefined;
  readonly sent: ReadonlyArray<ProjectId>;
  readonly saving: boolean;
}

/** Records a save starting; one that moves the bot to another project is remembered. */
export function botProjectSent(sync: BotProjectSync, projectId: ProjectId): BotProjectSync {
  // Against the last project sent, not the last one shown: a save sent back to the shown
  // project while another save is on its way still moves the bot.
  const moves = projectId !== (sync.sent.at(-1) ?? sync.saved);
  return { ...sync, sent: moves ? [...sync.sent, projectId] : sync.sent, saving: true };
}

/** Records a save ending. A refused one moved nothing, so no list will show it. */
export function botProjectSaveEnded(
  sync: BotProjectSync,
  projectId: ProjectId,
  succeeded: boolean,
): BotProjectSync {
  const refused = !succeeded && sync.sent.at(-1) === projectId;
  return { ...sync, sent: refused ? sync.sent.slice(0, -1) : sync.sent, saving: false };
}

/**
 * Takes in a newly loaded list. A move made elsewhere replaces an unchanged pick; the form's
 * own save coming back leaves the pick alone. A list arriving while no save runs may have been
 * fetched before the last save ended, so that save stays remembered until a list shows it.
 */
export function botProjectSynced(
  sync: BotProjectSync,
  current: ProjectId,
  picked: ProjectId | null,
): { readonly sync: BotProjectSync; readonly picked: ProjectId | null } {
  const changed = current !== sync.saved;
  const own = changed ? sync.sent.indexOf(current) : -1;
  const sent = own === -1 ? sync.sent : sync.sent.slice(own + 1);
  return {
    sync: {
      saved: current,
      sent: sync.saving ? sent : sent.at(-1) === current ? [] : sent.slice(-1),
      saving: sync.saving,
    },
    picked: changed && own === -1 && picked === sync.saved ? current : picked,
  };
}
