import { assert, it } from "@effect/vitest";
import {
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import {
  registerDispatchModelResolver,
  registerTurnContextResolver,
  requiresOwnTurn,
  resolveDispatchModel,
  turnContextFor,
  turnContextMarkers,
} from "./TurnContext.ts";

const providerThreadId = ProviderThreadId.make("provider-thread:bot");
const runs = [1, 2, 3].map((ordinal) => ({
  id: RunId.make(`run:${ordinal}`),
  ordinal,
  status: "completed" as const,
}));
const attempt = (ordinal: number, marker: string, nativeThreadId = "native:a") => ({
  id: RunAttemptId.make(`attempt:${ordinal}`),
  runId: RunId.make(`run:${ordinal}`),
  attemptOrdinal: 1,
  providerThreadId,
  nativeThreadId,
  turnContextMarker: marker,
});
const accepted = [1, 2].map((ordinal) => ({
  runAttemptId: RunAttemptId.make(`attempt:${ordinal}`),
}));
const base = {
  providerThreadId,
  nativeThreadId: "native:a",
  runs,
  attempts: [attempt(1, "first"), attempt(2, "second"), attempt(3, "never-accepted")],
  providerTurns: accepted,
  turnItems: [],
};

it("offers the latest marker the same native conversation accepted", () => {
  assert.deepEqual(turnContextMarkers(base), { deliveredMarker: "second" });
});

it("needs the full context in a new native conversation or provider thread", () => {
  assert.deepEqual(turnContextMarkers({ ...base, nativeThreadId: "native:fresh" }), {});
  assert.deepEqual(turnContextMarkers({ ...base, nativeThreadId: undefined }), {});
  assert.deepEqual(
    turnContextMarkers({
      ...base,
      providerThreadId: ProviderThreadId.make("provider-thread:other"),
    }),
    {},
  );
});

it("needs the full context after a compaction, but still knows what came before it", () => {
  const compaction = (ordinal: number) => ({
    type: "compaction" as const,
    runId: RunId.make(`run:${ordinal}`),
    providerThreadId,
  });
  const after = (ordinal: number) =>
    turnContextMarkers({ ...base, turnItems: [compaction(ordinal)] });
  assert.deepEqual(after(1), { deliveredMarker: "second" });
  assert.deepEqual(after(2), { compactedMarker: "second" });
  assert.deepEqual(after(3), { compactedMarker: "second" });
});

it("skips a rolled-back run, whose prompt left native history", () => {
  assert.deepEqual(
    turnContextMarkers({
      ...base,
      runs: runs.map((run) => (run.ordinal === 2 ? { ...run, status: "rolled_back" } : run)),
    }),
    { deliveredMarker: "first" },
  );
});

const dispatchThread = {
  id: ThreadId.make("thread:1"),
  projectId: ProjectId.make("project:1"),
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: null },
  forkedFrom: null,
} as never;

it.effect("composes multiple turn context resolvers and dispatch model overrides", () =>
  Effect.gen(function* () {
    const planner = { instanceId: ProviderInstanceId.make("codex"), model: "planner-model" };
    const input = {
      threadId: ThreadId.make("thread:1"),
      projectId: ProjectId.make("project:1"),
      messageId: MessageId.make("msg:1"),
      text: "Implement this",
      createdBy: "user" as const,
    };
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* registerTurnContextResolver(
          () => Effect.succeed({ text: "Bot instructions", marker: "bot:v1", readOnly: true }),
          (id) => id.startsWith("bot-peer:"),
        );
        yield* registerTurnContextResolver(
          () =>
            Effect.succeed({
              text: "Planner instructions",
              marker: "orch:v1",
              interactionMode: "plan",
            }),
          (id) => id.startsWith("plan-orch:"),
        );
        yield* registerDispatchModelResolver((dispatch) =>
          Effect.succeed(dispatch.createdBy === "user" ? planner : undefined),
        );

        assert.isTrue(requiresOwnTurn(MessageId.make("bot-peer:1")));
        assert.isTrue(requiresOwnTurn(MessageId.make("plan-orch:exec:1")));
        assert.isFalse(requiresOwnTurn(MessageId.make("user:1")));

        const composed = yield* turnContextFor(input);
        assert.equal(composed.text, "Bot instructions\n\nPlanner instructions");
        assert.isTrue(composed.readOnly);
        assert.equal(composed.interactionMode, "plan");
        assert.isDefined(composed.marker);

        const resolved = yield* resolveDispatchModel({
          threadId: input.threadId,
          thread: dispatchThread,
          createdBy: "user",
          creationSource: "web",
          messageId: input.messageId,
          isMaintenanceCommand: false,
          requestedModelSelection: undefined,
          hasEarlierMessages: Effect.succeed(false),
        });
        assert.deepStrictEqual(resolved, planner);
      }),
    );

    const after = yield* turnContextFor(input);
    assert.equal(after.text, "");
    const resolvedAfter = yield* resolveDispatchModel({
      threadId: input.threadId,
      thread: dispatchThread,
      createdBy: "user",
      creationSource: "web",
      messageId: input.messageId,
      isMaintenanceCommand: false,
      requestedModelSelection: undefined,
      hasEarlierMessages: Effect.succeed(false),
    });
    assert.isUndefined(resolvedAfter);
  }),
);

it.effect("round-trips single active marker across multiple registered resolvers", () =>
  Effect.gen(function* () {
    const input = {
      threadId: ThreadId.make("thread:2"),
      projectId: ProjectId.make("project:2"),
      messageId: MessageId.make("msg:2"),
      text: "Hello",
      createdBy: "user" as const,
    };
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* registerTurnContextResolver((turnInput) =>
          Effect.succeed({
            text: "Bot",
            marker: "bot:v1",
            ...(turnInput.deliveredMarker === "bot:v1" ? { update: "" } : {}),
          }),
        );
        yield* registerTurnContextResolver(() => Effect.succeed({ text: "" }));

        const first = yield* turnContextFor(input);
        assert.isDefined(first.marker);
        const second = yield* turnContextFor({ ...input, deliveredMarker: first.marker! });
        assert.equal(second.update, "");

        const fromLegacy = yield* turnContextFor({ ...input, deliveredMarker: "bot:v1" });
        assert.equal(fromLegacy.update, "");
      }),
    );
  }),
);

const input = {
  threadId: ThreadId.make("thread:3"),
  projectId: ProjectId.make("project:3"),
  messageId: MessageId.make("msg:3"),
  text: "Hello",
  createdBy: "user" as const,
};

it.effect("gives each keyed resolver its own marker after a restart in another order", () =>
  Effect.gen(function* () {
    const resolver = (key: string) =>
      registerTurnContextResolver(
        ({ deliveredMarker }) =>
          Effect.succeed({
            text: key,
            marker: `${key}:v1`,
            ...(deliveredMarker === `${key}:v1` && { update: "" }),
          }),
        undefined,
        key,
      );
    const contextOf = (keys: ReadonlyArray<string>, deliveredMarker?: string) =>
      Effect.scoped(
        Effect.andThen(Effect.forEach(keys, resolver), () =>
          turnContextFor({ ...input, ...(deliveredMarker && { deliveredMarker }) }),
        ),
      );
    const both = yield* contextOf(["bots", "plan-orchestrator"]);
    assert.isUndefined(both.update);
    assert.equal((yield* contextOf(["plan-orchestrator", "bots"], both.marker)).update, "");
    // One resolver left still finds its own part, and a new one gets its context sent.
    assert.equal((yield* contextOf(["bots"], both.marker)).update, "");
    assert.isUndefined((yield* contextOf(["bots", "environment-memory"], both.marker)).update);
  }),
);

it.effect("recovery keeps every resolver's context, within the provider hook's size cap", () =>
  Effect.gen(function* () {
    const long = `start${"x".repeat(9_890)}end`;
    yield* registerTurnContextResolver(() =>
      Effect.succeed({ text: long, recovery: (note = "") => note + long }),
    );
    const alone = (yield* turnContextFor(input)).recovery!("note:");
    assert.isAtMost(alone.length, 9_900);
    assert.isTrue(alone.startsWith("note:start"));
    assert.isTrue(alone.endsWith("end"));
    yield* registerTurnContextResolver(() => Effect.succeed({ text: "Planner instructions" }));
    yield* registerTurnContextResolver(() =>
      Effect.succeed({ text: "full", recovery: (note = "") => `${note}short` }),
    );
    const recovered = (yield* turnContextFor(input)).recovery!("note:");
    assert.isAtMost(recovered.length, 9_900);
    assert.isTrue(recovered.startsWith("note:start"));
    assert.isTrue(recovered.endsWith("end\n\nPlanner instructions\n\nshort"));
    assert.include(recovered, "the middle is missing here");
  }).pipe(Effect.scoped),
);

it.effect("recovery writes data again for its share instead of cutting through it", () =>
  Effect.gen(function* () {
    const rows = Array.from({ length: 90 }, (_, index) => `${index}`.padStart(100, "0"));
    yield* registerTurnContextResolver(() =>
      Effect.succeed({
        text: "rows",
        recovery: (_note = "", budget = Number.POSITIVE_INFINITY) => {
          let shown = rows;
          while (JSON.stringify(shown).length > budget) shown = shown.slice(0, -1);
          return JSON.stringify(shown);
        },
      }),
    );
    const { recovery } = yield* turnContextFor(input);
    assert.deepEqual(JSON.parse(recovery!()), rows);
    const other = "o".repeat(1_150);
    yield* registerTurnContextResolver(() =>
      Effect.succeed({ text: "other", recovery: () => other }),
    );
    const shared = (yield* turnContextFor(input)).recovery!();
    assert.isAtMost(shared.length, 9_900);
    const [data, rest] = shared.split("\n\n");
    assert.equal(rest, other);
    const kept = JSON.parse(data!);
    assert.isAbove(kept.length, 80);
    assert.deepEqual(kept, rows.slice(0, kept.length));
  }).pipe(Effect.scoped),
);
