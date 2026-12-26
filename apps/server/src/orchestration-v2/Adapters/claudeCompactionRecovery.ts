import type { HookInput } from "@anthropic-ai/claude-agent-sdk";
import * as Effect from "effect/Effect";

interface RecoveryTurn {
  readonly nativeThreadId: string;
  readonly input: { readonly recoverAfterCompaction?: Effect.Effect<string> };
}

// Queries span turns. Read the active turn at hook time and check it again after I/O.
export const claudeCompactionRecovery = Effect.fn("claudeCompactionRecovery")(function* (
  event: HookInput,
  active: Effect.Effect<RecoveryTurn | null>,
) {
  if (event.hook_event_name !== "SessionStart" || event.source !== "compact" || event.agent_id)
    return {};
  const turn = yield* active;
  if (!turn || turn.nativeThreadId !== event.session_id) return {};
  const load = turn.input.recoverAfterCompaction;
  if (!load) return {};
  const additionalContext = yield* load;
  if (!additionalContext || (yield* active) !== turn || turn.nativeThreadId !== event.session_id)
    return {};
  return {
    hookSpecificOutput: { hookEventName: "SessionStart" as const, additionalContext },
  };
});
