import * as Effect from "effect/Effect";
import { assert, it } from "@effect/vitest";
import { claudeCompactionRecovery } from "./claudeCompactionRecovery.ts";

const event = {
  hook_event_name: "SessionStart",
  source: "compact",
  session_id: "native",
  cwd: "/workspace",
  transcript_path: "/transcript",
} as const;

it.effect("loads the current bot snapshot only for the main compacted session", () =>
  Effect.gen(function* () {
    let reads = 0;
    const active = Effect.succeed({
      nativeThreadId: "native",
      input: { recoverAfterCompaction: Effect.sync(() => "snapshot " + ++reads) },
    });
    for (const other of [
      { ...event, agent_id: "child" },
      { ...event, source: "resume" as const },
      { ...event, session_id: "another" },
    ]) {
      assert.deepEqual(yield* claudeCompactionRecovery(other, active), {});
    }
    for (const count of [1, 2]) {
      assert.deepEqual(yield* claudeCompactionRecovery(event, active), {
        hookSpecificOutput: {
          hookEventName: "SessionStart",
          additionalContext: "snapshot " + count,
        },
      });
    }
  }),
);

it.effect("discards a snapshot when a different turn starts during the read", () =>
  Effect.gen(function* () {
    const active = Effect.sync(() => ({
      nativeThreadId: "native",
      input: { recoverAfterCompaction: Effect.succeed("stale") },
    }));
    assert.deepEqual(yield* claudeCompactionRecovery(event, active), {});
  }),
);
