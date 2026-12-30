import { assert, describe, it } from "@effect/vitest";
import { ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import {
  AgentToolPolicyRegistry,
  AgentToolPolicyRegistryLive,
  DEFAULT_AGENT_TOOL_POLICY_DECISION,
  makeAgentToolPolicyRegistry,
  type AgentToolPolicyContext,
  type AgentToolPolicyDecision,
  type AgentToolPolicyResolver,
} from "./AgentToolPolicy.ts";

const context: AgentToolPolicyContext = {
  threadId: ThreadId.make("thread-1"),
  projectId: ProjectId.make("project-1"),
  providerInstanceId: ProviderInstanceId.make("codex"),
};

const makeDecision = (
  overrides: Partial<AgentToolPolicyDecision> = {},
): AgentToolPolicyDecision => ({
  ...DEFAULT_AGENT_TOOL_POLICY_DECISION,
  ...overrides,
});

const resolverReturning =
  (decision: AgentToolPolicyDecision | null): AgentToolPolicyResolver =>
  () =>
    Effect.succeed(decision);

describe("AgentToolPolicyRegistry", () => {
  it.effect("returns the default decision when no resolver is registered", () =>
    Effect.gen(function* () {
      const registry = yield* makeAgentToolPolicyRegistry();
      assert.deepStrictEqual(yield* registry.resolve(context), DEFAULT_AGENT_TOOL_POLICY_DECISION);
    }),
  );

  it.effect("returns the default decision when every resolver declines the thread", () =>
    Effect.gen(function* () {
      const registry = yield* makeAgentToolPolicyRegistry();
      const seen: Array<AgentToolPolicyContext> = [];
      yield* registry.register("observer", (input) =>
        Effect.sync(() => {
          seen.push(input);
          return null;
        }),
      );
      assert.deepStrictEqual(yield* registry.resolve(context), DEFAULT_AGENT_TOOL_POLICY_DECISION);
      assert.deepStrictEqual(seen, [context]);
    }),
  );

  it.effect("passes thread, project, and provider instance context to resolvers", () =>
    Effect.gen(function* () {
      const registry = yield* makeAgentToolPolicyRegistry();
      const seen: Array<AgentToolPolicyContext> = [];
      yield* registry.register("observer", (input) =>
        Effect.sync(() => {
          seen.push(input);
          return null;
        }),
      );
      const bare: AgentToolPolicyContext = {
        threadId: ThreadId.make("thread-2"),
        projectId: null,
        providerInstanceId: null,
      };
      yield* registry.resolve(context);
      yield* registry.resolve(bare);
      assert.deepStrictEqual(seen, [context, bare]);
    }),
  );

  it.effect("applies a single resolver decision", () =>
    Effect.gen(function* () {
      const registry = yield* makeAgentToolPolicyRegistry();
      yield* registry.register(
        "bots",
        resolverReturning(
          makeDecision({
            suppressNativeServers: true,
            allowedConfiguredServerNames: ["linear", "t3", "t3"],
            requireStrictIsolation: false,
            revision: "v3",
          }),
        ),
      );
      assert.deepStrictEqual(yield* registry.resolve(context), {
        suppressConfiguredServers: false,
        suppressNativeServers: true,
        allowedConfiguredServerNames: ["linear", "t3"],
        requireStrictIsolation: false,
        revision: "bots:v3",
      });
    }),
  );

  it.effect("applies a single resolver that suppresses configured servers", () =>
    Effect.gen(function* () {
      const registry = yield* makeAgentToolPolicyRegistry();
      yield* registry.register(
        "bots",
        resolverReturning(
          makeDecision({
            suppressConfiguredServers: true,
            allowedConfiguredServerNames: ["t3"],
            requireStrictIsolation: true,
            revision: "isolated",
          }),
        ),
      );
      assert.deepStrictEqual(yield* registry.resolve(context), {
        suppressConfiguredServers: true,
        suppressNativeServers: false,
        allowedConfiguredServerNames: [],
        requireStrictIsolation: true,
        revision: "bots:isolated",
      });
    }),
  );

  it.effect("combines multiple resolvers with strictest settings winning", () =>
    Effect.gen(function* () {
      const registry = yield* makeAgentToolPolicyRegistry();
      yield* registry.register(
        "planner",
        resolverReturning(
          makeDecision({
            suppressConfiguredServers: true,
            suppressNativeServers: false,
            allowedConfiguredServerNames: ["t3", "github"],
            requireStrictIsolation: false,
            revision: "r1",
          }),
        ),
      );
      yield* registry.register(
        "bots",
        resolverReturning(
          makeDecision({
            suppressConfiguredServers: false,
            suppressNativeServers: true,
            allowedConfiguredServerNames: ["github", "linear", "t3"],
            requireStrictIsolation: true,
            revision: "r2",
          }),
        ),
      );
      assert.deepStrictEqual(yield* registry.resolve(context), {
        suppressConfiguredServers: true,
        suppressNativeServers: true,
        allowedConfiguredServerNames: [],
        requireStrictIsolation: true,
        revision: "bots:r2|planner:r1",
      });
    }),
  );

  it.effect("ignores resolvers that return null when combining decisions", () =>
    Effect.gen(function* () {
      const registry = yield* makeAgentToolPolicyRegistry();
      yield* registry.register("noop", resolverReturning(null));
      yield* registry.register(
        "bots",
        resolverReturning(
          makeDecision({
            suppressConfiguredServers: false,
            allowedConfiguredServerNames: ["b", "a"],
            revision: "r1",
          }),
        ),
      );
      assert.deepStrictEqual(yield* registry.resolve(context), {
        suppressConfiguredServers: false,
        suppressNativeServers: false,
        allowedConfiguredServerNames: ["a", "b"],
        requireStrictIsolation: false,
        revision: "bots:r1",
      });
    }),
  );

  it.effect("keeps a null allowlist when no resolver restricts configured servers", () =>
    Effect.gen(function* () {
      const registry = yield* makeAgentToolPolicyRegistry();
      yield* registry.register(
        "native-only",
        resolverReturning(
          makeDecision({
            suppressNativeServers: true,
            allowedConfiguredServerNames: null,
            revision: "r1",
          }),
        ),
      );
      yield* registry.register(
        "isolated",
        resolverReturning(
          makeDecision({
            requireStrictIsolation: true,
            allowedConfiguredServerNames: null,
            revision: "r2",
          }),
        ),
      );
      assert.deepStrictEqual(yield* registry.resolve(context), {
        suppressConfiguredServers: false,
        suppressNativeServers: true,
        allowedConfiguredServerNames: null,
        requireStrictIsolation: true,
        revision: "isolated:r2|native-only:r1",
      });
    }),
  );

  it.effect("intersects non-null allowlists across resolvers", () =>
    Effect.gen(function* () {
      const registry = yield* makeAgentToolPolicyRegistry();
      yield* registry.register("unrestricted", resolverReturning(makeDecision({ revision: "r0" })));
      yield* registry.register(
        "first",
        resolverReturning(
          makeDecision({
            allowedConfiguredServerNames: ["t3", "github", "linear"],
            revision: "r1",
          }),
        ),
      );
      yield* registry.register(
        "second",
        resolverReturning(
          makeDecision({
            allowedConfiguredServerNames: ["linear", "t3", "slack"],
            revision: "r2",
          }),
        ),
      );
      assert.deepStrictEqual(yield* registry.resolve(context), {
        suppressConfiguredServers: false,
        suppressNativeServers: false,
        allowedConfiguredServerNames: ["linear", "t3"],
        requireStrictIsolation: false,
        revision: "first:r1|second:r2|unrestricted:r0",
      });
    }),
  );

  it.effect("produces an empty allowlist when the intersection is empty", () =>
    Effect.gen(function* () {
      const registry = yield* makeAgentToolPolicyRegistry();
      yield* registry.register(
        "first",
        resolverReturning(
          makeDecision({
            allowedConfiguredServerNames: ["t3"],
            revision: "r1",
          }),
        ),
      );
      yield* registry.register(
        "second",
        resolverReturning(
          makeDecision({
            allowedConfiguredServerNames: ["github"],
            revision: "r2",
          }),
        ),
      );
      assert.deepStrictEqual((yield* registry.resolve(context)).allowedConfiguredServerNames, []);
    }),
  );

  it.effect("forces an empty allowlist when configured servers are suppressed", () =>
    Effect.gen(function* () {
      const registry = yield* makeAgentToolPolicyRegistry();
      yield* registry.register(
        "first",
        resolverReturning(
          makeDecision({
            allowedConfiguredServerNames: ["t3", "github"],
            revision: "r1",
          }),
        ),
      );
      yield* registry.register(
        "second",
        resolverReturning(
          makeDecision({
            suppressConfiguredServers: true,
            allowedConfiguredServerNames: ["t3"],
            revision: "r2",
          }),
        ),
      );
      const result = yield* registry.resolve(context);
      assert.isTrue(result.suppressConfiguredServers);
      assert.deepStrictEqual(result.allowedConfiguredServerNames, []);
    }),
  );

  it.effect("unregisters resolvers and treats missing names as a no-op", () =>
    Effect.gen(function* () {
      const registry = yield* makeAgentToolPolicyRegistry();
      yield* registry.register(
        "bots",
        resolverReturning(
          makeDecision({
            suppressConfiguredServers: true,
            suppressNativeServers: true,
            requireStrictIsolation: true,
            revision: "r1",
          }),
        ),
      );
      yield* registry.register(
        "planner",
        resolverReturning(
          makeDecision({
            allowedConfiguredServerNames: ["t3"],
            revision: "r2",
          }),
        ),
      );
      yield* registry.unregister("planner");
      yield* registry.unregister("missing");
      assert.deepStrictEqual(yield* registry.resolve(context), {
        suppressConfiguredServers: true,
        suppressNativeServers: true,
        allowedConfiguredServerNames: [],
        requireStrictIsolation: true,
        revision: "bots:r1",
      });
      yield* registry.unregister("bots");
      yield* registry.unregister("bots");
      assert.deepStrictEqual(yield* registry.resolve(context), DEFAULT_AGENT_TOOL_POLICY_DECISION);
    }),
  );

  it.effect("replaces a resolver when the same name is registered again", () =>
    Effect.gen(function* () {
      const registry = yield* makeAgentToolPolicyRegistry();
      const calls: Array<string> = [];
      yield* registry.register("bots", () =>
        Effect.sync(() => {
          calls.push("first");
          return makeDecision({ revision: "r1" });
        }),
      );
      yield* registry.register("bots", () =>
        Effect.sync(() => {
          calls.push("second");
          return makeDecision({ suppressNativeServers: true, revision: "r2" });
        }),
      );
      assert.deepStrictEqual(yield* registry.resolve(context), {
        suppressConfiguredServers: false,
        suppressNativeServers: true,
        allowedConfiguredServerNames: null,
        requireStrictIsolation: false,
        revision: "bots:r2",
      });
      assert.deepStrictEqual(calls, ["second"]);
    }),
  );

  it.effect("builds the same revision regardless of registration order", () =>
    Effect.gen(function* () {
      const first = yield* makeAgentToolPolicyRegistry();
      yield* first.register("alpha", resolverReturning(makeDecision({ revision: "r1" })));
      yield* first.register("beta", resolverReturning(makeDecision({ revision: "r2" })));
      yield* first.register("gamma", resolverReturning(null));

      const second = yield* makeAgentToolPolicyRegistry();
      yield* second.register("gamma", resolverReturning(null));
      yield* second.register("beta", resolverReturning(makeDecision({ revision: "r2" })));
      yield* second.register("alpha", resolverReturning(makeDecision({ revision: "r1" })));

      const firstDecision = yield* first.resolve(context);
      const secondDecision = yield* second.resolve(context);
      assert.strictEqual(firstDecision.revision, "alpha:r1|beta:r2");
      assert.deepStrictEqual(firstDecision, secondDecision);
    }),
  );

  it.effect("changes the combined revision when a contributing resolver revision changes", () =>
    Effect.gen(function* () {
      const registry = yield* makeAgentToolPolicyRegistry();
      yield* registry.register("bots", resolverReturning(makeDecision({ revision: "v1" })));
      const before = yield* registry.resolve(context);
      yield* registry.register("bots", resolverReturning(makeDecision({ revision: "v2" })));
      const after = yield* registry.resolve(context);
      assert.strictEqual(before.revision, "bots:v1");
      assert.strictEqual(after.revision, "bots:v2");
      assert.notStrictEqual(before.revision, after.revision);
    }),
  );

  it.effect("resolves policies through AgentToolPolicyRegistryLive", () =>
    Effect.gen(function* () {
      const registry = yield* AgentToolPolicyRegistry;
      assert.deepStrictEqual(yield* registry.resolve(context), DEFAULT_AGENT_TOOL_POLICY_DECISION);
      yield* registry.register(
        "bots",
        resolverReturning(
          makeDecision({
            suppressConfiguredServers: true,
            allowedConfiguredServerNames: ["t3"],
            revision: "r1",
          }),
        ),
      );
      assert.deepStrictEqual(yield* registry.resolve(context), {
        suppressConfiguredServers: true,
        suppressNativeServers: false,
        allowedConfiguredServerNames: [],
        requireStrictIsolation: false,
        revision: "bots:r1",
      });
    }).pipe(Effect.provide(AgentToolPolicyRegistryLive)),
  );
});
