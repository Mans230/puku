import {
  IsoDateTime,
  MessageId,
  ModelSelection,
  ProjectId,
  ProviderInteractionMode,
  RuntimeMode,
  ScheduledTaskId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import { TaskAgent, TaskAgentConfig, TaskAgentId } from "./agents.ts";
import { TaskError, TaskResponse } from "./tasks.ts";

/** Attribution retained on a tracked routine's task and its source report. */
export const BotRoutineOccurrence = Schema.Struct({
  scheduledTaskId: ScheduledTaskId,
  occurrenceId: MessageId,
  trigger: Schema.Literals(["interval", "once", "fixed_time", "webhook", "monitor"]),
});
export type BotRoutineOccurrence = typeof BotRoutineOccurrence.Type;

const botColorIds = [
  "gray",
  "blue",
  "orange",
  "black",
  "green",
  "brown",
  "purple",
  "red",
  "teal",
  "yellow",
  "coral",
  "navy",
] as const;

// Keep this order stable: bots that never picked a portrait derive theirs from their id.
export const botPortraitIds = [
  "vermeer-girl",
  "leonardo",
  "mona-lisa",
  "venus",
  "rembrandt",
  "beethoven",
  "ada",
  "socrates",
  "frida",
  "van-gogh",
  "mozart",
  "newton",
  "shakespeare",
  "napoleon",
  "cleopatra",
  "athena",
  "the-scream",
  "american-gothic",
  "the-fifer",
  "son-of-man",
  "the-milkmaid",
  "lady-with-an-ermine",
  "girl-with-peaches",
  "the-blue-boy",
  "infanta",
  "the-swing",
  "the-astronomer",
  "the-sleeping-gypsy",
] as const;
export const BotPortraitId = Schema.Literals(botPortraitIds);
export type BotPortraitId = typeof BotPortraitId.Type;

/** The portrait of a bot that never picked one, an FNV-1a hash of its id. */
export const defaultBotPortrait = (id: string): BotPortraitId => {
  let hash = 2166136261;
  for (const char of id) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619) >>> 0;
  return botPortraitIds[hash % botPortraitIds.length]!;
};

export const BotAppearanceStyle = Schema.Literals(["portrait", "character"]);

export const BotAppearance = Schema.Struct({
  /** Which face the UI draws. Missing draws the portrait; both configs stay either way. */
  style: Schema.optional(BotAppearanceStyle),
  /** The picked portrait. Missing draws `defaultBotPortrait`. */
  portrait: Schema.optional(BotPortraitId),
  // The shape character, drawn when `style` is "character"; older clients always draw it.
  shape: Schema.Literals([
    "drop",
    "triangle",
    "cloud",
    "circle",
    "capsule",
    "peanut",
    "diamond",
    "bean",
    "dome",
    "squircle",
    "star",
    "blob",
  ]),
  color: Schema.Literals(botColorIds),
  accessory: Schema.Literals([
    "none",
    "bowtie",
    "gentleman",
    "detective",
    "chef",
    "builder",
    "artist",
    "graduate",
    "cowboy",
    "wizard",
    "professor",
    "headphones",
    "crown",
    "pirate",
    "firefighter",
    "police",
    "nurse",
    "scientist",
    "pilot",
    "santa",
    "winter",
    "summer",
    "photographer",
    "bunny",
  ]),
});
export type BotAppearance = typeof BotAppearance.Type;

/** The look of a bot that never chose one: a capsule in a color derived from its id. */
export const defaultBotAppearance = (id: string): BotAppearance => ({
  shape: "capsule",
  color:
    botColorIds[
      [...id].reduce((sum, char) => (sum * 31 + char.charCodeAt(0)) >>> 0, 0) % botColorIds.length
    ]!,
  accessory: "none",
});

/**
 * Who keeps the bot's memory. "agent": an agent with a memory of its own keeps it, and
 * Puku neither captures, sends nor offers memory tools; saved facts stay for a switch back.
 */
export const BotMemoryMode = Schema.Literals(["upcomputer", "agent"]);
export type BotMemoryMode = typeof BotMemoryMode.Type;

const shortText = (max: number) => TrimmedNonEmptyString.check(Schema.isMaxLength(max));

/** A first task the person can start with one tap; `prompt` is sent as their own message. */
export const BotStarter = Schema.Struct({ title: shortText(80), prompt: shortText(1000) });
export type BotStarter = typeof BotStarter.Type;

/** What the bot says it does, written by the bot itself in its welcome turn. */
export const BotIntro = Schema.Struct({
  headline: shortText(200),
  capabilities: Schema.Array(shortText(200)).check(Schema.isMinLength(1), Schema.isMaxLength(8)),
  starters: Schema.Array(BotStarter).check(Schema.isMinLength(1), Schema.isMaxLength(4)),
});
export type BotIntro = typeof BotIntro.Type;

/**
 * Whether Puku reviews the chat in the background and saves durable facts the bot missed.
 * It spends the bot's provider usage, so bots from before the setting stay "off".
 */
export const BotMemoryReview = Schema.Literals(["on", "off"]);
export type BotMemoryReview = typeof BotMemoryReview.Type;

export const Bot = Schema.Struct({
  agent: TaskAgent,
  /** Null until the bot introduced itself. Absent from older servers. */
  intro: Schema.optional(Schema.NullOr(BotIntro)),
  /** Absent from older servers, which never review. */
  memoryReview: Schema.optional(BotMemoryReview),
  /** Absent from older servers, which always keep the memory. */
  memoryMode: Schema.optional(BotMemoryMode),
  /** Missing or null draws `defaultBotAppearance` for older bots and servers. */
  appearance: Schema.optional(Schema.NullOr(BotAppearance)),
  threadId: ThreadId,
  projectId: ProjectId,
  allowedProjectIds: Schema.Array(ProjectId),
  latestTaskRun: Schema.optional(
    Schema.Struct({
      threadId: ThreadId,
      status: Schema.String,
      /** When the run ended; absent from older servers and while it runs. */
      completedAt: Schema.optional(Schema.NullOr(IsoDateTime)),
    }),
  ),
  /**
   * Threads of the active runs of tasks started from the bot's chat, by the bot itself or
   * by any agent; their approvals and questions show as the bot's. Absent from older servers.
   */
  activeTaskRunThreadIds: Schema.optional(Schema.Array(ThreadId)),
  /**
   * Whether the bot's chat has tasks, the ones its tasks menu lists (`threadTasks`), so the
   * sidebar can offer that menu once no run counts show. Absent from older servers.
   */
  chatHasTasks: Schema.optional(Schema.Boolean),
  /**
   * The bot's open tasks: those with its tag that are not archived, Done or Cancelled. They
   * wait while the bot is archived. Absent from older servers.
   */
  openTaskCount: Schema.optional(Schema.Number),
});
export type Bot = typeof Bot.Type;

export const BotWriteInput = Schema.Struct({
  id: TaskAgentId,
  threadId: Schema.optional(ThreadId),
  /** Editors send a complete form for older hosts. New hosts apply only these edits to this chat. */
  settingsEdit: Schema.optional(
    Schema.Struct({
      threadId: ThreadId,
      fields: Schema.Array(
        Schema.Literals([
          "name",
          "instructions",
          "selection",
          "runtimeMode",
          "appearance",
          "projectId",
          "memoryMode",
          "memoryReview",
        ]),
      ),
    }),
  ),
  projectId: ProjectId,
  allowedProjectIds: Schema.Array(ProjectId),
  name: TrimmedNonEmptyString,
  config: TaskAgentConfig,
  /** Omitted preserves the saved style. Null clears it back to `defaultBotAppearance`. */
  appearance: Schema.optional(Schema.NullOr(BotAppearance)),
  /** Omitted keeps the saved mode; a new bot starts with "upcomputer". */
  memoryMode: Schema.optional(BotMemoryMode),
  /** Omitted keeps the saved setting; a new bot starts with "on". */
  memoryReview: Schema.optional(BotMemoryReview),
  /**
   * How a new bot introduces itself in its chat. Ignored for a saved bot and for a chat turned
   * into one. Omitted still welcomes, in the language of the instructions.
   */
  welcome: Schema.optional(
    Schema.Struct({
      /** The app language's English name, such as "German". */
      language: Schema.optional(shortText(60)),
      /** The person gave no name: `name` is a placeholder the bot replaces with its own choice. */
      chooseName: Schema.optional(Schema.Boolean),
    }),
  ),
});
export type BotWriteInput = typeof BotWriteInput.Type;

/** The bot_create and bot_update tools' settings; the model fields work as agent_create's. */
const BotToolFields = {
  projectId: Schema.optional(ProjectId),
  workspaceRoot: Schema.optional(TrimmedNonEmptyString),
  modelSelection: Schema.optional(ModelSelection),
  modelAlias: Schema.optional(TrimmedNonEmptyString),
  role: Schema.optional(TrimmedNonEmptyString),
  runtimeMode: Schema.optional(RuntimeMode),
  interactionMode: Schema.optional(ProviderInteractionMode),
  appearance: Schema.optional(Schema.NullOr(BotAppearance)),
  memoryMode: Schema.optional(BotMemoryMode),
};

export const BotCreateInput = Schema.Struct({
  id: Schema.optional(TaskAgentId),
  name: TrimmedNonEmptyString,
  instructions: TrimmedNonEmptyString,
  ...BotToolFields,
});
export type BotCreateInput = typeof BotCreateInput.Type;

export const BotUpdateInput = Schema.Struct({
  id: TaskAgentId,
  name: Schema.optional(TrimmedNonEmptyString),
  instructions: Schema.optional(TrimmedNonEmptyString),
  ...BotToolFields,
  archived: Schema.optional(Schema.Boolean),
});
export type BotUpdateInput = typeof BotUpdateInput.Type;

export const BotMemoryInclusion = Schema.Literals(["essential", "searchable"]);
export type BotMemoryInclusion = typeof BotMemoryInclusion.Type;

export const BotMemory = Schema.Struct({
  id: TrimmedNonEmptyString,
  agentId: TaskAgentId,
  projectId: Schema.NullOr(ProjectId),
  text: TrimmedNonEmptyString.check(Schema.isMaxLength(2000)),
  source: TrimmedNonEmptyString.check(Schema.isMaxLength(500)),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  /**
   * Who wrote the current text. The bot cannot change or forget a user's entry. Missing
   * (older servers) means the bot's.
   */
  owner: Schema.optional(Schema.Literals(["user", "bot"])),
  /** Older servers include every entry in snapshot selection. */
  inclusion: Schema.optional(BotMemoryInclusion),
});
export type BotMemory = typeof BotMemory.Type;

/** The size limit of the memory a bot turn shows the model, in characters of its JSON. */
export const BOT_MEMORY_CONTEXT_BUDGET = 11998;

/** One memory as a bot turn shows it to the model. The budget counts this JSON. */
export const botMemoryForModel = (entry: BotMemory) => ({
  id: entry.id,
  owner: entry.owner ?? "bot",
  inclusion: entry.inclusion ?? "essential",
  text: entry.text,
  updatedAt: entry.updatedAt,
});

// JSON never needs a raw "<", so escaping it keeps memory text from closing the block's tag.
export const botMemoryData = (value: unknown) => JSON.stringify(value).replaceAll("<", "\\u003c");

const memoryRank = (entry: BotMemory) =>
  (entry.inclusion === "searchable" ? 2 : 0) + (entry.owner === "user" ? 0 : 1);

/**
 * The server and bot page select essential memories, user's first, newest first per owner.
 * Skip oversized entries so smaller ones can still fit. Searchable memories are read on demand.
 */
export function botMemoryContext(memories: ReadonlyArray<BotMemory>) {
  const entries = [...memories].sort(
    (a, b) =>
      memoryRank(a) - memoryRank(b) ||
      (a.updatedAt === b.updatedAt ? (a.id < b.id ? -1 : 1) : a.updatedAt < b.updatedAt ? 1 : -1),
  );
  const selected: Array<BotMemory> = [];
  // The opening bracket, then each entry with the comma or closing bracket after it.
  let size = 1;
  for (const entry of entries) {
    if (entry.inclusion === "searchable") break;
    const added = botMemoryData(botMemoryForModel(entry)).length + 1;
    if (size + added > BOT_MEMORY_CONTEXT_BUDGET) continue;
    size += added;
    selected.push(entry);
  }
  return { entries, selected, used: selected.length === 0 ? 0 : size };
}
/** Suggested by a background task run; accepting writes `targetId` as an ordinary memory. */
export const BotMemoryProposal = Schema.Struct({
  ...BotMemory.fields,
  targetId: TrimmedNonEmptyString,
});
export type BotMemoryProposal = typeof BotMemoryProposal.Type;
export const BotMemoryWriteInput = Schema.Struct({
  agentId: TaskAgentId,
  id: TrimmedNonEmptyString,
  projectId: Schema.NullOr(ProjectId),
  text: BotMemory.fields.text,
  source: BotMemory.fields.source,
  /** Omit to keep the current inclusion, defaulting to essential on creation. */
  inclusion: BotMemory.fields.inclusion,
  /** The fact shown by the editor, or null when creating. Older clients omit it. */
  expectedUpdatedAt: Schema.optional(Schema.NullOr(IsoDateTime)),
});
export type BotMemoryWriteInput = typeof BotMemoryWriteInput.Type;
/** The person's `@bot` message from `threadId`; the bot's reply comes back to that thread. */
export const BotMentionInput = Schema.Struct({
  agentId: TaskAgentId,
  threadId: ThreadId,
  messageId: MessageId,
  text: TrimmedNonEmptyString,
});
export type BotMentionInput = typeof BotMentionInput.Type;
export const BotMentionResult = Schema.Struct({
  /** False when the reply stays in the bot's chat, as for a chat the server has not created yet. */
  repliesHere: Schema.Boolean,
});
export type BotMentionResult = typeof BotMentionResult.Type;

const groupId = TrimmedNonEmptyString.check(Schema.isMaxLength(128));
export function validGroupFolders(paths: readonly string[]) {
  return (
    paths.length <= 12 &&
    paths.every(
      (folder) =>
        folder.length > 0 &&
        folder.length <= 500 &&
        !/^(?:[a-z]:|[/\\])|[\x00-\x1f]|(?:^|[/\\])\.\.(?:[/\\]|$)/iu.test(folder),
    )
  );
}
export const BotGroupSettings = Schema.Struct({
  instructions: Schema.String.check(Schema.isMaxLength(8000)),
  maxConcurrent: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 8 })),
  retry: Schema.Literals(["wait", "backup", "lead"]),
  memories: Schema.String.check(Schema.isMaxLength(8000)),
  folders: Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(500))).check(
    Schema.isMaxLength(12),
  ),
});
export type BotGroupSettings = typeof BotGroupSettings.Type;
export const defaultBotGroupSettings: BotGroupSettings = {
  instructions: "",
  maxConcurrent: 2,
  retry: "wait",
  memories: "",
  folders: [],
};
export const BotGroupWriteInput = Schema.Struct({
  id: groupId,
  projectId: ProjectId,
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(100)),
  description: Schema.String.check(Schema.isMaxLength(2000)),
  /** Omitted by older clients. Keep the saved settings when editing from those clients. */
  settings: Schema.optional(BotGroupSettings),
  memberIds: Schema.Array(TaskAgentId).check(Schema.isMinLength(1), Schema.isMaxLength(32)),
  presidentId: Schema.NullOr(TaskAgentId),
  /**
   * The `updatedAt` of the group being edited, or null to create one. A mismatch is refused, so
   * an open editor cannot undo another client's edit or bring back a deleted group. Omitted by
   * older clients, which overwrite.
   */
  expectedUpdatedAt: Schema.optional(Schema.NullOr(IsoDateTime)),
});
export type BotGroupWriteInput = typeof BotGroupWriteInput.Type;
const { expectedUpdatedAt: _expected, ...groupFields } = BotGroupWriteInput.fields;
export const BotGroup = Schema.Struct({
  ...groupFields,
  /** Shared chat, separate from every member's private thread. Created on first open. */
  threadId: Schema.optional(ThreadId),
  hasEarlierConversations: Schema.optional(Schema.Literal(true)),
  // Moving or removing a group's last bot leaves its settings available for reassignment.
  memberIds: Schema.Array(TaskAgentId),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type BotGroup = typeof BotGroup.Type;
export const BotGroupAction = Schema.Struct({
  type: Schema.Literals(["new", "compact", "deleteHistory"]),
  /** Refuse a stale action after a different device replaced this conversation. */
  threadId: ThreadId,
});
export type BotGroupAction = typeof BotGroupAction.Type;

const messageFields = {
  requestId: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  text: TrimmedNonEmptyString.check(Schema.isMaxLength(8000)),
};
export const BotMessageInput = Schema.Struct({
  ...messageFields,
  senderId: TaskAgentId,
  recipientId: TaskAgentId,
  groupId: Schema.optional(groupId),
});
export type BotMessageInput = typeof BotMessageInput.Type;
export const BotCoordinateInput = Schema.Struct({ ...messageFields, groupId });
export type BotCoordinateInput = typeof BotCoordinateInput.Type;
export const BotMessageResult = Schema.Struct({ threadId: ThreadId, messageId: MessageId });
export type BotMessageResult = typeof BotMessageResult.Type;

/** One entry of a group's shared conversation, oldest first. */
export const BotGroupMessage = Schema.Struct({
  /** The dispatch's message id; its reply has the same `messageId` and kind "reply". */
  messageId: MessageId,
  kind: Schema.Literals(["brief", "message", "reply"]),
  /** Null when the person wrote it. */
  senderId: Schema.NullOr(TaskAgentId),
  recipientId: Schema.NullOr(TaskAgentId),
  text: Schema.String,
  /** Of the recipient's turn: a "brief" or "message" stays "working" until its reply is in. */
  status: Schema.Literals(["queued", "working", "needs-input", "done", "failed"]),
  /** The chat that holds the message, to open it. */
  threadId: ThreadId,
  createdAt: IsoDateTime,
});
export type BotGroupMessage = typeof BotGroupMessage.Type;

export const BotIntroduceInput = Schema.Struct({
  agentId: TaskAgentId,
  requestId: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  language: Schema.optional(shortText(60)),
});
export type BotIntroduceInput = typeof BotIntroduceInput.Type;

export const BOTS_RPC_NAMESPACE = "upcomputer.bots.v1";
export const BOTS_RPC_METHODS = {
  list: `${BOTS_RPC_NAMESPACE}.list`,
  save: `${BOTS_RPC_NAMESPACE}.save`,
  remove: `${BOTS_RPC_NAMESPACE}.remove`,
  memory: `${BOTS_RPC_NAMESPACE}.memory`,
  remember: `${BOTS_RPC_NAMESPACE}.remember`,
  forget: `${BOTS_RPC_NAMESPACE}.forget`,
  proposals: `${BOTS_RPC_NAMESPACE}.proposals`,
  acceptProposal: `${BOTS_RPC_NAMESPACE}.acceptProposal`,
  rejectProposal: `${BOTS_RPC_NAMESPACE}.rejectProposal`,
  assign: `${BOTS_RPC_NAMESPACE}.assign`,
  extract: `${BOTS_RPC_NAMESPACE}.extract`,
  mention: `${BOTS_RPC_NAMESPACE}.mention`,
  groups: `${BOTS_RPC_NAMESPACE}.groups`,
  openGroup: `${BOTS_RPC_NAMESPACE}.openGroup`,
  saveGroup: `${BOTS_RPC_NAMESPACE}.saveGroup`,
  removeGroup: `${BOTS_RPC_NAMESPACE}.removeGroup`,
  sendMessage: `${BOTS_RPC_NAMESPACE}.sendMessage`,
  coordinate: `${BOTS_RPC_NAMESPACE}.coordinate`,
  setArchived: `${BOTS_RPC_NAMESPACE}.setArchived`,
  introduce: `${BOTS_RPC_NAMESPACE}.introduce`,
  groupFeed: `${BOTS_RPC_NAMESPACE}.groupFeed`,
  archivedMemory: `${BOTS_RPC_NAMESPACE}.archivedMemory`,
  restoreMemory: `${BOTS_RPC_NAMESPACE}.restoreMemory`,
  setMemoryInclusion: `${BOTS_RPC_NAMESPACE}.setMemoryInclusion`,
} as const;
const agentInput = Schema.Struct({ agentId: TaskAgentId });
const entryInput = Schema.Struct({ ...agentInput.fields, id: TrimmedNonEmptyString });
const memoryEdit = Schema.Struct({
  ...entryInput.fields,
  expectedUpdatedAt: Schema.optional(IsoDateTime),
});
export const BotsRpcGroup = RpcGroup.make(
  /** Facts archived to make room, most recently archived first. */
  Rpc.make(BOTS_RPC_METHODS.archivedMemory, {
    payload: agentInput,
    success: Schema.Array(BotMemory),
    error: TaskError,
  }),
  /** Makes an archived fact active again; refused while memory is full. */
  Rpc.make(BOTS_RPC_METHODS.restoreMemory, {
    payload: entryInput,
    success: BotMemory,
    error: TaskError,
  }),
  /** Changes when a fact is shown to the bot. Its text and owner stay the same. */
  Rpc.make(BOTS_RPC_METHODS.setMemoryInclusion, {
    payload: Schema.Struct({ ...memoryEdit.fields, inclusion: BotMemoryInclusion }),
    success: BotMemory,
    error: TaskError,
  }),
  /** Asks a saved bot to introduce itself again, as after its instructions changed. */
  Rpc.make(BOTS_RPC_METHODS.introduce, { payload: BotIntroduceInput, error: TaskError }),
  /** The group's latest messages between the person, its president and its members. */
  Rpc.make(BOTS_RPC_METHODS.groupFeed, {
    payload: Schema.Struct({ id: groupId, earlier: Schema.optional(Schema.Boolean) }),
    success: Schema.Array(BotGroupMessage),
    error: TaskError,
  }),
  Rpc.make(BOTS_RPC_METHODS.groups, {
    payload: Schema.Struct({}),
    success: Schema.Array(BotGroup),
    error: TaskError,
  }),
  Rpc.make(BOTS_RPC_METHODS.openGroup, {
    payload: Schema.Struct({ id: groupId, action: Schema.optional(BotGroupAction) }),
    success: ThreadId,
    error: TaskError,
  }),
  Rpc.make(BOTS_RPC_METHODS.saveGroup, {
    payload: BotGroupWriteInput,
    success: BotGroup,
    error: TaskError,
  }),
  Rpc.make(BOTS_RPC_METHODS.removeGroup, {
    payload: Schema.Struct({ id: groupId }),
    error: TaskError,
  }),
  Rpc.make(BOTS_RPC_METHODS.sendMessage, {
    payload: BotMessageInput,
    success: BotMessageResult,
    error: TaskError,
  }),
  Rpc.make(BOTS_RPC_METHODS.coordinate, {
    payload: BotCoordinateInput,
    success: BotMessageResult,
    error: TaskError,
  }),
  Rpc.make(BOTS_RPC_METHODS.extract, {
    payload: Schema.Struct({ ...agentInput.fields, requestId: TrimmedNonEmptyString }),
    error: TaskError,
  }),
  Rpc.make(BOTS_RPC_METHODS.list, {
    payload: Schema.Struct({}),
    success: Schema.Array(Bot),
    error: TaskError,
  }),
  Rpc.make(BOTS_RPC_METHODS.save, { payload: BotWriteInput, success: Bot, error: TaskError }),
  Rpc.make(BOTS_RPC_METHODS.remove, { payload: agentInput, error: TaskError }),
  Rpc.make(BOTS_RPC_METHODS.setArchived, {
    payload: Schema.Struct({ ...agentInput.fields, archived: Schema.Boolean }),
    success: Bot,
    error: TaskError,
  }),
  Rpc.make(BOTS_RPC_METHODS.memory, {
    payload: agentInput,
    success: Schema.Array(BotMemory),
    error: TaskError,
  }),
  Rpc.make(BOTS_RPC_METHODS.remember, {
    payload: BotMemoryWriteInput,
    success: BotMemory,
    error: TaskError,
  }),
  Rpc.make(BOTS_RPC_METHODS.forget, { payload: memoryEdit, error: TaskError }),
  Rpc.make(BOTS_RPC_METHODS.proposals, {
    payload: agentInput,
    success: Schema.Array(BotMemoryProposal),
    error: TaskError,
  }),
  Rpc.make(BOTS_RPC_METHODS.acceptProposal, {
    payload: entryInput,
    success: BotMemory,
    error: TaskError,
  }),
  Rpc.make(BOTS_RPC_METHODS.rejectProposal, { payload: entryInput, error: TaskError }),
  Rpc.make(BOTS_RPC_METHODS.mention, {
    payload: BotMentionInput,
    success: BotMentionResult,
    error: TaskError,
  }),
  Rpc.make(BOTS_RPC_METHODS.assign, {
    payload: Schema.Struct({
      ...agentInput.fields,
      requestId: TrimmedNonEmptyString,
      title: TrimmedNonEmptyString,
      description: Schema.String,
    }),
    success: TaskResponse,
    error: TaskError,
  }),
);
