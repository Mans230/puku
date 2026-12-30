import { OrchestratorMcpFailure, type ScheduledTaskId, type ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import { Tool } from "effect/ai";

import * as McpInvocationContext from "./McpInvocationContext.ts";
import type { McpThreadCaller } from "./McpInvocationContext.ts";

/** Why the calling thread may only read now, or null. A failure refuses too. */
export type ToolCallGate = (
  caller: McpThreadCaller,
  name: string,
) => Effect.Effect<string | null, Error>;

type RegisteredToolCallGate = {
  readonly gate: ToolCallGate;
  readonly sandboxTools: ReadonlyArray<string>;
};

const toolCallGates = new Set<RegisteredToolCallGate>();

// Providers need the same read-only annotations as the gate before they can offer a tool.
const registeredReads = new Set<ReadonlyArray<string>>();
// The provider can expose these narrowly gated tools in its sandbox. All writes still
// require the live gate and handler to authorize each call.
export const sandboxToolNames = () => [
  ...new Set([...registeredReads, ...[...toolCallGates].map((entry) => entry.sandboxTools)].flat()),
];

export const registerToolReads = (tools: Readonly<Record<string, Tool.Any>>) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const names = Object.values(tools)
        .filter(
          (tool) =>
            Context.get(tool.annotations, Tool.Readonly) && /^[a-zA-Z0-9_-]+$/.test(tool.name),
        )
        .map((tool) => tool.name);
      registeredReads.add(names);
      return names;
    }),
    (names) =>
      Effect.sync(() => {
        registeredReads.delete(names);
      }),
  );

/** Registers the gate for the lifetime of the calling scope. */
export const registerToolCallGate = (
  gate: ToolCallGate,
  sandboxTools: ReadonlyArray<string> = [],
) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const entry: RegisteredToolCallGate = {
        gate,
        sandboxTools: sandboxTools.filter((name) => /^[a-zA-Z0-9_-]+$/.test(name)),
      };
      toolCallGates.add(entry);
      return entry;
    }),
    (entry) =>
      Effect.sync(() => {
        toolCallGates.delete(entry);
      }),
  ).pipe(Effect.asVoid);

interface ThreadSendGate {
  readonly isBot: (id: ThreadId) => Effect.Effect<boolean, Error>;
  readonly recordSpawn: (sender: ThreadId | null, child: ThreadId) => Effect.Effect<void, Error>;
  readonly recordSchedule: (
    sender: ThreadId | null,
    task: ScheduledTaskId,
  ) => Effect.Effect<void, Error>;
  readonly recordScheduledSpawn: (
    task: ScheduledTaskId,
    child: ThreadId,
    sender?: ThreadId | null,
  ) => Effect.Effect<void, Error>;
  /** A null sender is a bot in a linked environment. */
  readonly refusal: (
    sender: ThreadId | null,
    target: ThreadId,
  ) => Effect.Effect<string | null, Error>;
}
let threadSendGate: ThreadSendGate | undefined;

export const registerThreadSendGate = (gate: ThreadSendGate) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      threadSendGate = gate;
    }),
    () =>
      Effect.sync(() => {
        if (threadSendGate === gate) threadSendGate = undefined;
      }),
  );

export const isBotSender = (id: ThreadId) => threadSendGate?.isBot(id) ?? Effect.succeed(false);

const invocationSender = Effect.serviceOption(McpInvocationContext.McpInvocationContext).pipe(
  Effect.map((scope) =>
    Option.isNone(scope)
      ? undefined
      : (scope.value.thread?.threadId ?? (scope.value.client?.senderIsBot ? null : undefined)),
  ),
);

export const recordScheduleSender = Effect.fn("ToolCallGate.recordScheduleSender")(function* (
  id: ScheduledTaskId,
) {
  const gate = threadSendGate;
  const sender = yield* invocationSender;
  if (gate && sender !== undefined) yield* gate.recordSchedule(sender, id);
});

export const recordScheduledSpawn = Effect.fn("ToolCallGate.recordScheduledSpawn")(function* (
  id: ScheduledTaskId,
  child: ThreadId,
) {
  const gate = threadSendGate;
  if (gate) yield* gate.recordScheduledSpawn(id, child, yield* invocationSender);
});

export const recordThreadSpawn = Effect.fn("ToolCallGate.recordThreadSpawn")(function* (
  scope: McpInvocationContext.McpInvocationScope,
  child: ThreadId,
) {
  const gate = threadSendGate;
  if (!gate || (!scope.thread && !scope.client?.senderIsBot)) return;
  yield* gate
    .recordSpawn(scope.thread?.threadId ?? null, child)
    .pipe(
      Effect.mapError(
        (error) =>
          new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message }),
      ),
    );
});

export const assertThreadSendAllowed = Effect.fn("ToolCallGate.assertThreadSendAllowed")(function* (
  sender: ThreadId | undefined,
  target: ThreadId,
) {
  const gate = threadSendGate;
  if (!gate || sender === target) return;
  if (sender === undefined) {
    const scope = yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext);
    if (Option.isNone(scope) || !scope.value.client?.senderIsBot) return;
  }
  const refusal = yield* gate
    .refusal(sender ?? null, target)
    .pipe(
      Effect.mapError(
        (error) =>
          new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message }),
      ),
    );
  if (refusal !== null)
    return yield* new OrchestratorMcpFailure({ code: "capability_denied", message: refusal });
});

const assertAllowed = Effect.fn("ToolCallGate.assertAllowed")(function* (name: string) {
  if (toolCallGates.size === 0) return;
  const { thread } = yield* McpInvocationContext.McpInvocationContext;
  if (thread === undefined) return;
  const registrations = Array.from(toolCallGates);
  for (const { gate } of registrations) {
    const refusal = yield* Effect.suspend(() => gate(thread, name)).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not check whether a thread may change things", { cause }).pipe(
          Effect.as(
            "Puku couldn't check whether this turn may make changes, so nothing was done. Try again.",
          ),
        ),
      ),
    );
    if (refusal !== null)
      return yield* new OrchestratorMcpFailure({ code: "capability_denied", message: refusal });
  }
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
        assertAllowed(name),
        Effect.suspend(() =>
          (handle as (params: unknown) => Effect.Effect<unknown, Error>)(params),
        ),
      );
  });
