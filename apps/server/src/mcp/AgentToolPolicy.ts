import type { ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

export const supportsStrictMcpIsolation = (driver: string, openCodeV2: boolean) =>
  driver === "codex" ||
  driver === "claudeAgent" ||
  driver === "cursor" ||
  (driver === "opencode" && openCodeV2);

export const strictMcpIsolationError =
  "This provider cannot isolate bot connections. Choose Codex, Claude Agent, Cursor or OpenCode 2, or select Inherit for ordinary bot chat.";

export interface AgentToolPolicyContext {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId | null;
  readonly providerInstanceId: ProviderInstanceId | null;
}

export interface AgentToolPolicyDecision {
  readonly suppressConfiguredServers: boolean;
  readonly suppressNativeServers: boolean;
  readonly allowedConfiguredServerNames: readonly string[] | null;
  readonly requireStrictIsolation: boolean;
  readonly revision: string;
}

export const DEFAULT_AGENT_TOOL_POLICY_DECISION: AgentToolPolicyDecision = {
  suppressConfiguredServers: false,
  suppressNativeServers: false,
  allowedConfiguredServerNames: null,
  requireStrictIsolation: false,
  revision: "default",
};

export type AgentToolPolicyResolver = (
  context: AgentToolPolicyContext,
) => Effect.Effect<AgentToolPolicyDecision | null>;

export interface AgentToolPolicyRegistryShape {
  readonly register: (name: string, resolver: AgentToolPolicyResolver) => Effect.Effect<void>;
  readonly unregister: (name: string) => Effect.Effect<void>;
  readonly resolve: (context: AgentToolPolicyContext) => Effect.Effect<AgentToolPolicyDecision>;
}

export class AgentToolPolicyRegistry extends Context.Service<
  AgentToolPolicyRegistry,
  AgentToolPolicyRegistryShape
>()("t3/mcp/AgentToolPolicy/AgentToolPolicyRegistry") {}

interface ResolverEntry {
  readonly name: string;
  readonly resolver: AgentToolPolicyResolver;
}

interface PolicyContribution {
  readonly name: string;
  readonly decision: AgentToolPolicyDecision;
}

const compareEntries = (left: ResolverEntry, right: ResolverEntry) =>
  left.name < right.name ? -1 : left.name > right.name ? 1 : 0;

const intersectAllowlists = (
  allowlists: ReadonlyArray<ReadonlyArray<string>>,
): ReadonlyArray<string> => {
  const [first, ...rest] = allowlists;
  if (first === undefined) return [];
  const remaining = rest.map((names) => new Set(names));
  const intersection = new Set(first.filter((name) => remaining.every((set) => set.has(name))));
  return [...intersection].toSorted();
};

const combineContributions = (
  contributions: ReadonlyArray<PolicyContribution>,
): AgentToolPolicyDecision => {
  const suppressConfiguredServers = contributions.some(
    ({ decision }) => decision.suppressConfiguredServers,
  );
  const suppressNativeServers = contributions.some(
    ({ decision }) => decision.suppressNativeServers,
  );
  const requireStrictIsolation = contributions.some(
    ({ decision }) => decision.requireStrictIsolation,
  );
  const allowlists = contributions.flatMap(({ decision }) =>
    decision.allowedConfiguredServerNames === null ? [] : [decision.allowedConfiguredServerNames],
  );
  const allowedConfiguredServerNames = suppressConfiguredServers
    ? []
    : allowlists.length === 0
      ? null
      : intersectAllowlists(allowlists);
  const revision = contributions
    .map(({ name, decision }) => ({ name, revision: decision.revision }))
    .toSorted((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
    .map(({ name, revision }) => `${name}:${revision}`)
    .join("|");
  return {
    suppressConfiguredServers,
    suppressNativeServers,
    requireStrictIsolation,
    allowedConfiguredServerNames,
    revision,
  };
};

export const makeAgentToolPolicyRegistry = Effect.fn("AgentToolPolicyRegistry.make")(function* () {
  const resolvers = yield* Ref.make<ReadonlyMap<string, AgentToolPolicyResolver>>(new Map());

  const register: AgentToolPolicyRegistryShape["register"] = Effect.fn(
    "AgentToolPolicyRegistry.register",
  )(function* (name, resolver) {
    yield* Ref.update(resolvers, (current) => {
      const next = new Map(current);
      next.set(name, resolver);
      return next;
    });
  });

  const unregister: AgentToolPolicyRegistryShape["unregister"] = Effect.fn(
    "AgentToolPolicyRegistry.unregister",
  )(function* (name) {
    yield* Ref.update(resolvers, (current) => {
      if (!current.has(name)) return current;
      const next = new Map(current);
      next.delete(name);
      return next;
    });
  });

  const resolve: AgentToolPolicyRegistryShape["resolve"] = Effect.fn(
    "AgentToolPolicyRegistry.resolve",
  )(function* (context) {
    const entries = [...(yield* Ref.get(resolvers)).entries()]
      .map(([name, resolver]): ResolverEntry => ({ name, resolver }))
      .toSorted(compareEntries);
    const contributions: Array<PolicyContribution> = [];
    for (const entry of entries) {
      const decision = yield* entry.resolver(context);
      if (decision !== null) contributions.push({ name: entry.name, decision });
    }
    if (contributions.length === 0) return DEFAULT_AGENT_TOOL_POLICY_DECISION;
    return combineContributions(contributions);
  });

  return AgentToolPolicyRegistry.of({ register, unregister, resolve });
});

export const AgentToolPolicyRegistryLive = Layer.effect(
  AgentToolPolicyRegistry,
  makeAgentToolPolicyRegistry(),
);
