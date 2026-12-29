import type {
  MessageId,
  ModelSelection,
  OrchestrationV2Actor,
  OrchestrationV2AppThread,
  OrchestrationV2CreationSource,
  OrchestrationV2ProviderTurn,
  OrchestrationV2Run,
  OrchestrationV2RunAttempt,
  OrchestrationV2RunBotGroup,
  OrchestrationV2TurnItem,
  ProjectId,
  ProviderInteractionMode,
  ProviderThreadId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export interface TurnContextInput {
  readonly run?: OrchestrationV2Run;
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly messageId: MessageId;
  readonly text: string;
  /** Who wrote the message; agents posting into a thread are not the person. */
  readonly createdBy: OrchestrationV2Actor;
  /** Routines can run as the user, but their text is not a new personal memory request. */
  readonly scheduledTaskId?: ScheduledTaskId;
  readonly interactionMode?: ProviderInteractionMode;
  /** The marker of the context the current native conversation already holds. */
  readonly deliveredMarker?: string;
  /**
   * The marker of a context that a compaction may have summarized away. The full text is needed
   * again, and what no longer applies still has to be taken back.
   */
  readonly compactedMarker?: string;
}
export interface TurnContext {
  readonly readOnly?: boolean;
  readonly interactionMode?: ProviderInteractionMode;
  readonly text: string;
  /** Recorded with the prompt and offered back as `deliveredMarker` while it stays in context. */
  readonly marker?: string;
  /**
   * What changed since `deliveredMarker`, sent instead of `text` when the native conversation
   * is unchanged; empty when nothing changed. Absent means the full `text` is needed.
   */
  readonly update?: string;
  /**
   * `text` for a provider hook that restores it after a compaction, in at most `budget`
   * characters. Data loses whole records to fit: a cut through the middle would break it.
   */
  readonly recovery?: (note?: string, budget?: number) => string;
  /** Shown to the person in the thread with this turn, which still runs. */
  readonly notice?: TurnContextNotice;
  /** Recorded on the run, so clients know which bot answers. */
  readonly botGroup?: OrchestrationV2RunBotGroup;
}
/** A plain explanation for the person: `message` is what they read, `detail` goes behind Details. */
export interface TurnContextNotice {
  readonly code: string;
  readonly title: string;
  readonly message: string;
  readonly detail?: string;
}
export interface DispatchModelInput {
  readonly threadId: ThreadId;
  /** The thread as this command leaves it: one it creates is in no store yet. */
  readonly thread: Pick<
    OrchestrationV2AppThread,
    "id" | "projectId" | "lineage" | "workflowRun" | "forkedFrom"
  >;
  readonly createdBy: OrchestrationV2Actor;
  readonly creationSource: OrchestrationV2CreationSource;
  readonly messageId: MessageId;
  readonly isMaintenanceCommand: boolean;
  readonly requestedModelSelection: ModelSelection | undefined;
  /** Whether the thread already had messages before this one. */
  readonly hasEarlierMessages: Effect.Effect<boolean, Error>;
}
export type DispatchModelResolver = (
  input: DispatchModelInput,
) => Effect.Effect<ModelSelection | undefined, DispatchModelRefusal>;
/** Whether a person's message may join this running turn. Otherwise it waits for its own. */
export type TurnJoinGate = (
  run: Pick<OrchestrationV2Run, "id" | "threadId">,
) => Effect.Effect<boolean, DispatchModelRefusal>;

type Resolver = (input: TurnContextInput) => Effect.Effect<TurnContext, Error>;
type RegisteredResolver = {
  /** Names this resolver's part of a combined marker. */
  readonly markerKey: string;
  readonly resolve: Resolver;
  readonly requiresOwnTurn?: (id: MessageId) => boolean;
};

let nextResolverId = 1;
const resolvers = new Set<RegisteredResolver>();
type RegisteredDispatchModelResolver = {
  readonly resolve: DispatchModelResolver;
  readonly mayJoinTurn?: TurnJoinGate;
};
const dispatchModelResolvers = new Set<RegisteredDispatchModelResolver>();

export const requiresOwnTurn = (id: MessageId) => {
  for (const entry of resolvers) {
    if (entry.requiresOwnTurn?.(id) === true) return true;
  }
  return false;
};

export const registerTurnContextResolver = (
  value: Resolver,
  requiresOwnTurn?: (id: MessageId) => boolean,
  /** Markers outlive the process, so a resolver that returns them needs a stable key. */
  key?: string,
) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const entry: RegisteredResolver = {
        markerKey: key ?? String(nextResolverId++),
        resolve: value,
        ...(requiresOwnTurn && { requiresOwnTurn }),
      };
      resolvers.add(entry);
      return entry;
    }),
    (entry) =>
      Effect.sync(() => {
        resolvers.delete(entry);
      }),
  );

export const registerDispatchModelResolver = (
  resolve: DispatchModelResolver,
  mayJoinTurn?: TurnJoinGate,
) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const entry: RegisteredDispatchModelResolver = {
        resolve,
        ...(mayJoinTurn && { mayJoinTurn }),
      };
      dispatchModelResolvers.add(entry);
      return entry;
    }),
    (entry) =>
      Effect.sync(() => {
        dispatchModelResolvers.delete(entry);
      }),
  );

export const resolveDispatchModel = Effect.fn("TurnContext.resolveDispatchModel")(function* (
  input: DispatchModelInput,
) {
  for (const { resolve } of dispatchModelResolvers) {
    const selected = yield* resolve(input);
    if (selected !== undefined) return selected;
  }
  return undefined;
});

export const mayJoinTurn = Effect.fn("TurnContext.mayJoinTurn")(function* (
  run: Pick<OrchestrationV2Run, "id" | "threadId">,
) {
  for (const entry of dispatchModelResolvers) {
    if (entry.mayJoinTurn !== undefined && !(yield* entry.mayJoinTurn(run))) return false;
  }
  return true;
});

/**
 * The model this message must run on is unknown or cannot run here. Nothing is recorded, so the
 * same message can be sent again.
 */
export class DispatchModelRefusal extends Schema.TaggedError<DispatchModelRefusal>()(
  "DispatchModelRefusal",
  { message: Schema.String },
) {}

const isDispatchModelRefusal = Schema.is(DispatchModelRefusal);
export const isDispatchModelRefused = (error: { readonly cause?: unknown }) =>
  isDispatchModelRefusal(error.cause);

/**
 * A resolver fails with this when sending the message again cannot help, so the turn stops at
 * once and the thread shows `title` and `message` instead of retrying.
 */
export class TurnContextRefusal extends Schema.TaggedError<TurnContextRefusal>()(
  "TurnContextRefusal",
  {
    code: Schema.String,
    title: Schema.String,
    message: Schema.String,
    detail: Schema.optional(Schema.String),
  },
) {}

const isTurnContextRefusal = Schema.is(TurnContextRefusal);

export class TurnContextError extends Schema.TaggedError<TurnContextError>()("TurnContextError", {
  message: Schema.String,
  refusal: Schema.optional(TurnContextRefusal),
  cause: Schema.optional(Schema.Defect()),
}) {}

const CombinedMarker = Schema.fromJsonString(
  Schema.Struct({
    v: Schema.Literal(2),
    parts: Schema.Array(Schema.Tuple([Schema.String, Schema.String])),
  }),
);
const decodeCombinedMarker = Schema.decodeUnknownOption(CombinedMarker);
const encodeCombinedMarker = Schema.encodeSync(CombinedMarker);

const unpackDeliveredMarkers = (
  marker: string | undefined,
  entries: ReadonlyArray<RegisteredResolver>,
): { readonly map: ReadonlyMap<string, string>; readonly legacyFallback: boolean } => {
  const unpacked = new Map<string, string>();
  if (marker === undefined || entries.length === 0) {
    return { map: unpacked, legacyFallback: false };
  }
  const decoded = decodeCombinedMarker(marker);
  if (decoded._tag === "Some") {
    for (const [key, value] of decoded.value.parts) unpacked.set(key, value);
    return { map: unpacked, legacyFallback: false };
  }
  for (const entry of entries) {
    unpacked.set(entry.markerKey, marker);
  }
  return { map: unpacked, legacyFallback: true };
};

// Claude Code replaces a hook's text over 10,000 characters with a short preview.
const RECOVERY_CHARACTERS = 9900;
const RECOVERY_CUT =
  "\n[Puku shortened this context after a compaction: the middle is missing here.]\n";

const cutMiddle = (text: string, length: number) => {
  if (text.length <= length) return text;
  const half = Math.max(0, Math.floor((length - RECOVERY_CUT.length) / 2));
  return `${text.slice(0, half).toWellFormed()}${RECOVERY_CUT}${text.slice(text.length - half).toWellFormed()}`;
};

/**
 * Fits the parts in one recovery. Short parts stay whole, and a long one is written again for the
 * room they leave. Only a part that ignores its budget loses its middle.
 */
const joinRecoveries = (
  parts: ReadonlyArray<(budget: number) => string>,
  budget = RECOVERY_CHARACTERS,
) => {
  const shown = parts.flatMap((write) => {
    const text = write(budget);
    return text === "" ? [] : [{ write, text }];
  });
  let room = budget - 2 * (shown.length - 1);
  const fitted = new Map<number, string>();
  const shortestFirst = shown
    .map((part, index) => ({ ...part, index }))
    .toSorted((a, b) => a.text.length - b.text.length);
  for (const [position, { write, text, index }] of shortestFirst.entries()) {
    const share = Math.floor(room / (shown.length - position));
    const part = text.length <= share ? text : cutMiddle(write(share), share);
    fitted.set(index, part);
    room -= part.length;
  }
  return shown.map((_, index) => fitted.get(index)!).join("\n\n");
};

// Unlike optional tool hints, a failed context/access read must stop the turn.
export const turnContextFor = (
  input: TurnContextInput,
): Effect.Effect<TurnContext, TurnContextError> => {
  const registered = [...resolvers];
  if (registered.length === 0) return Effect.succeed({ text: "" });
  const mapFailure = (cause: Error) =>
    new TurnContextError({
      message: cause.message,
      ...(isTurnContextRefusal(cause) ? { refusal: cause } : {}),
      cause,
    });
  const { map: markersIn, legacyFallback } = unpackDeliveredMarkers(
    input.deliveredMarker,
    registered,
  );
  const { map: compactedIn } = unpackDeliveredMarkers(input.compactedMarker, registered);
  const resolveEntry = (entry: RegisteredResolver) => {
    const deliveredMarker = markersIn.get(entry.markerKey);
    const compactedMarker = compactedIn.get(entry.markerKey);
    const { deliveredMarker: _delivered, compactedMarker: _compacted, ...base } = input;
    return entry.resolve({
      ...base,
      ...(deliveredMarker !== undefined && { deliveredMarker }),
      ...(compactedMarker !== undefined && { compactedMarker }),
    });
  };
  if (registered.length === 1)
    return resolveEntry(registered[0]!).pipe(
      Effect.map((context) => {
        const { recovery } = context;
        return recovery === undefined
          ? context
          : {
              ...context,
              recovery: (note?: string, budget?: number) =>
                joinRecoveries([(share) => recovery(note, share)], budget),
            };
      }),
      Effect.mapError(mapFailure),
    );
  return Effect.forEach(registered, (entry) =>
    resolveEntry(entry).pipe(Effect.map((context) => ({ entry, context }))),
  ).pipe(
    Effect.map((results) => {
      const textParts: Array<string> = [];
      const updateParts: Array<string> = [];
      const markerParts: Array<[string, string]> = [];
      const recoverable = results.flatMap(({ context }) =>
        context.recovery !== undefined || context.text.length > 0 ? [context] : [],
      );
      const noted = recoverable.find((context) => context.recovery !== undefined);
      let readOnly = false;
      let interactionMode: ProviderInteractionMode | undefined;
      let notice: TurnContextNotice | undefined;
      let botGroup: OrchestrationV2RunBotGroup | undefined;
      let allUpdatesPresent = true;
      for (const { entry, context } of results) {
        if (context.readOnly) readOnly = true;
        if (context.interactionMode !== undefined) interactionMode = context.interactionMode;
        if (notice === undefined && context.notice !== undefined) notice = context.notice;
        botGroup ??= context.botGroup;
        if (context.text.length > 0) textParts.push(context.text);
        if (context.marker !== undefined) markerParts.push([entry.markerKey, context.marker]);
        if (context.update !== undefined) {
          if (context.update.length > 0) updateParts.push(context.update);
        } else if (
          context.text.length > 0 ||
          context.marker !== undefined ||
          (!legacyFallback && markersIn.has(entry.markerKey))
        ) {
          allUpdatesPresent = false;
        }
      }
      const marker =
        markerParts.length === 0 ? undefined : encodeCombinedMarker({ v: 2, parts: markerParts });
      return {
        ...(readOnly ? { readOnly: true } : {}),
        ...(interactionMode === undefined ? {} : { interactionMode }),
        text: textParts.join("\n\n"),
        ...(marker === undefined ? {} : { marker }),
        ...(allUpdatesPresent ? { update: updateParts.join("\n\n") } : {}),
        ...(noted === undefined
          ? {}
          : {
              recovery: (note?: string, budget?: number) =>
                joinRecoveries(
                  recoverable.map(
                    (context) => (share) =>
                      context.recovery?.(context === noted ? note : undefined, share) ??
                      context.text,
                  ),
                  budget,
                ),
            }),
        ...(notice === undefined ? {} : { notice }),
        ...(botGroup === undefined ? {} : { botGroup }),
      } satisfies TurnContext;
    }),
    Effect.mapError(mapFailure),
  );
};

/**
 * The marker of the latest turn context this native conversation accepted. A compaction in or
 * after that run may have summarized it away, and a rolled-back run left native history, so
 * either sends the full context again.
 */
export function turnContextMarkers(input: {
  readonly providerThreadId: ProviderThreadId;
  readonly nativeThreadId: string | undefined;
  readonly runs: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "ordinal" | "status">>;
  readonly attempts: ReadonlyArray<
    Pick<
      OrchestrationV2RunAttempt,
      | "id"
      | "runId"
      | "attemptOrdinal"
      | "providerThreadId"
      | "nativeThreadId"
      | "turnContextMarker"
    >
  >;
  readonly providerTurns: ReadonlyArray<Pick<OrchestrationV2ProviderTurn, "runAttemptId">>;
  readonly turnItems: ReadonlyArray<
    Pick<OrchestrationV2TurnItem, "type" | "runId" | "providerThreadId">
  >;
}): Pick<TurnContextInput, "deliveredMarker" | "compactedMarker"> {
  if (input.nativeThreadId === undefined) return {};
  const runs = new Map(input.runs.map((run) => [run.id, run]));
  const accepted = new Set(input.providerTurns.map((turn) => turn.runAttemptId));
  let latest:
    | { readonly ordinal: number; readonly attempt: number; readonly marker: string }
    | undefined;
  for (const attempt of input.attempts) {
    const run = runs.get(attempt.runId);
    if (
      attempt.turnContextMarker === undefined ||
      attempt.providerThreadId !== input.providerThreadId ||
      attempt.nativeThreadId !== input.nativeThreadId ||
      !accepted.has(attempt.id) ||
      run === undefined ||
      run.status === "rolled_back"
    )
      continue;
    if (
      latest === undefined ||
      run.ordinal > latest.ordinal ||
      (run.ordinal === latest.ordinal && attempt.attemptOrdinal > latest.attempt)
    )
      latest = {
        ordinal: run.ordinal,
        attempt: attempt.attemptOrdinal,
        marker: attempt.turnContextMarker,
      };
  }
  if (latest === undefined) return {};
  const deliveredOrdinal = latest.ordinal;
  const compacted = input.turnItems.some(
    (item) =>
      item.type === "compaction" &&
      item.providerThreadId === input.providerThreadId &&
      item.runId !== null &&
      (runs.get(item.runId)?.ordinal ?? -1) >= deliveredOrdinal,
  );
  return compacted ? { compactedMarker: latest.marker } : { deliveredMarker: latest.marker };
}
