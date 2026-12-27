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

/** Once a refreshed bot acknowledges an edit, later changes on another device should be visible. */
export function pendingBotEdits(edits: BotEdits, saved: BotEdits) {
  const pending = { ...edits };
  for (const key of Object.keys(edits) as Array<keyof BotEdits>) {
    if (JSON.stringify(edits[key]) === JSON.stringify(saved[key])) delete pending[key];
  }
  return pending;
}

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
    name: form.name,
    appearance: form.appearance,
    memoryMode: form.memoryMode,
    ...(form.memoryReview ? { memoryReview: form.memoryReview } : {}),
    ...(form.welcome && !saved && !form.threadId ? { welcome: form.welcome } : {}),
    config: {
      ...saved?.config,
      // Task agents require a role; bots describe themselves through instructions.
      role: saved?.config.role ?? "Personal assistant",
      instructions: form.instructions,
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
