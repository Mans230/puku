import { OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Record from "effect/Record";
import { Tool } from "effect/ai";

import * as McpInvocationContext from "./McpInvocationContext.ts";
import type { McpThreadCaller } from "./McpInvocationContext.ts";

/** Why the calling thread may only read now, or null. A failure refuses too. */
export type ToolCallGate = (caller: McpThreadCaller) => Effect.Effect<string | null, Error>;

let toolCallGate: ToolCallGate | undefined;

/** Registers the gate for the lifetime of the calling scope. */
export const registerToolCallGate = (gate: ToolCallGate) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      toolCallGate = gate;
    }),
    () =>
      Effect.sync(() => {
        if (toolCallGate === gate) toolCallGate = undefined;
      }),
  );

const assertAllowed = Effect.fn("ToolCallGate.assertAllowed")(function* () {
  if (toolCallGate === undefined) return;
  const { thread } = yield* McpInvocationContext.McpInvocationContext;
  if (thread === undefined) return;
  const refusal = yield* toolCallGate(thread).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not check whether a thread may change things", { cause }).pipe(
        Effect.as(
          "Up.computer couldn't check whether this turn may make changes, so nothing was done. Try again.",
        ),
      ),
    ),
  );
  if (refusal !== null)
    return yield* new OrchestratorMcpFailure({ code: "capability_denied", message: refusal });
});

/**
 * `McpToolAccess` puts every tool's handler behind the gate. Only a tool annotated
 * `Tool.Readonly` skips it, so a new tool that changes something is covered by default.
 */
export const gated = (
  tools: Readonly<Record<string, Tool.Any>>,
  handlers: Readonly<Record<string, unknown>>,
): Record<string, unknown> =>
  Record.map(handlers, (handle, name) => {
    const tool = tools[name];
    if (tool !== undefined && Context.get(tool.annotations, Tool.Readonly)) return handle;
    return (params: unknown) =>
      Effect.andThen(
        assertAllowed(),
        Effect.suspend(() =>
          (handle as (params: unknown) => Effect.Effect<unknown, Error>)(params),
        ),
      );
  });
