import type {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ResolvedMcpServer,
  ThreadId,
} from "@t3tools/contracts";
import type * as Effect from "effect/Effect";

/**
 * Sent by MCP clients that cannot defer tools themselves. `"deferred"` lists a core set plus
 * `tool_search` (for clients that reload on `notifications/tools/list_changed`); `"deferred-proxy"`
 * keeps a fixed core set plus `tool_search` (with schemas) and `tool_call` (for clients that
 * freeze their toolbox per turn). Puku: `"core"` lists all but the groups McpToolExposure
 * leaves to the search.
 */
export const MCP_TOOL_EXPOSURE_HEADER = "t3-tool-exposure";
/** Sent on Codex's direct-only MCP registration so `tools/list` returns only its direct pair. */
export const MCP_DIRECT_TOOLS_HEADER = "t3-direct-tools";
export const CODEX_DIRECT_ONLY_T3_TOOLS = ["t3_thread_wait", "delegate_task"] as const;
export const CODEX_DIRECT_ONLY_T3_TOOL_SET: ReadonlySet<string> = new Set(
  CODEX_DIRECT_ONLY_T3_TOOLS,
);

/**
 * A `t3-code` MCP tool a product feature wants a thread's agent to call
 * without looking it up first, with a short argument shape such as
 * `{id, status?}`. Codex code mode keeps MCP tools out of the model's context,
 * so without a hint the agent spends a model call on an ALL_TOOLS lookup
 * before it can call a tool.
 */
export interface ToolCallHint {
  readonly name: string;
  readonly args: string;
}

export type McpToolExposureMode = "deferred" | "deferred-proxy" | "core";

export function parseMcpToolExposureMode(
  value: string | undefined,
): McpToolExposureMode | undefined {
  const trimmed = value?.trim();
  return trimmed === "deferred" || trimmed === "deferred-proxy" || trimmed === "core"
    ? trimmed
    : undefined;
}

/**
 * The user's tools for one thread, resolved from settings and the thread's overrides when the
 * session is prepared. Adapters add the servers next to `t3-code` and hide
 * the skills where their provider can.
 */
export interface McpProviderSessionTools {
  /** Enabled servers with secrets materialized, sorted by name. */
  readonly servers: ReadonlyArray<ResolvedMcpServer>;
  /** Skill names hidden from the agent, sorted. */
  readonly disabledSkills: ReadonlyArray<string>;
  /** Servers of the agent's own config the session skips, sorted; absent means none. */
  readonly disabledAgentMcpServers?: ReadonlyArray<string>;
  /**
   * Changes whenever `servers` or `disabledSkills` do, without exposing a
   * secret. Adapters compare it to decide when a live process is stale.
   */
  readonly fingerprint: string;
}

export const EMPTY_MCP_PROVIDER_SESSION_TOOLS: McpProviderSessionTools = {
  servers: [],
  disabledSkills: [],
  fingerprint: "",
};

export interface McpProviderSessionConfig {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly subagent?: boolean;
  readonly providerSessionId: string;
  readonly providerInstanceId: ProviderInstanceId;
  readonly endpoint: string;
  readonly authorizationHeader: string;
  /** Omit preview_* instructions when the user withholds agent browser access. */
  readonly browserToolsAvailable: boolean;
  /**
   * False when the session's agent should not get the orchestration block,
   * as decided by `orchestrationInstructionsFor`. The tools stay callable;
   * this only keeps their long guide out of every model call. Defaults to true.
   */
  readonly orchestrationInstructions?: boolean;
  /** Tools the agent may call without a lookup, as decided by `toolCallHintsFor`. */
  readonly toolCallHints?: ReadonlyArray<ToolCallHint>;
  readonly capabilities?: ReadonlySet<string>;
  readonly agentDeviceEnvironment?: Readonly<Record<string, string>>;
  /** True while a delegated task this thread started will wake it with its result. */
  readonly hasPendingWake?: Effect.Effect<boolean>;
  /** The user's servers and skill switches; absent means none. */
  readonly tools?: McpProviderSessionTools;
  readonly mcpProject?:
    | { readonly id: ProjectId; readonly servers: ReadonlySet<string> }
    | undefined;
  /**
   * Labs MCP gateway: whether T3 must sign this routed server in again before it can serve it.
   * Only then should Settings offer sign-in for a failed startup.
   */
  readonly gatewaySignInRequired?: (server: string) => Effect.Effect<boolean>;
  /** Revision of the tool policy the session was prepared with; absent means the default. */
  readonly policyRevision?: string;
  /** Whether the session skips servers configured in the agent's own settings. */
  readonly suppressNativeServers?: boolean;
  /** Whether the session must not see tools beyond the policy's allowlist. */
  readonly requireStrictIsolation?: boolean;
}

/** The tool policy fields a prepared MCP session carries. */
export interface McpProviderSessionPolicy {
  readonly revision: string;
  readonly suppressNativeServers: boolean;
  readonly requireStrictIsolation: boolean;
}

/**
 * Policy fields a prepared session carries, with absent fields meaning the default
 * policy so sessions prepared before policies existed still compare as default.
 */
export function mcpSessionPolicy(
  config:
    | Pick<
        McpProviderSessionConfig,
        "policyRevision" | "suppressNativeServers" | "requireStrictIsolation"
      >
    | undefined,
): McpProviderSessionPolicy {
  return {
    revision: config?.policyRevision ?? "default",
    suppressNativeServers: config?.suppressNativeServers ?? false,
    requireStrictIsolation: config?.requireStrictIsolation ?? false,
  };
}

/** Whether a prepared session matches the policy a live process would need now. */
export function sameMcpSessionPolicy(
  config:
    | Pick<
        McpProviderSessionConfig,
        "policyRevision" | "suppressNativeServers" | "requireStrictIsolation"
      >
    | undefined,
  policy: McpProviderSessionPolicy,
): boolean {
  const current = mcpSessionPolicy(config);
  return (
    current.revision === policy.revision &&
    current.suppressNativeServers === policy.suppressNativeServers &&
    current.requireStrictIsolation === policy.requireStrictIsolation
  );
}

/** Whether a session with this MCP config gets the orchestration block. */
export function wantsOrchestrationInstructions(
  config: Pick<McpProviderSessionConfig, "orchestrationInstructions"> | undefined,
): boolean {
  return config !== undefined && config.orchestrationInstructions !== false;
}

export function withAgentDeviceEnvironment(
  base: NodeJS.ProcessEnv,
  config: Pick<McpProviderSessionConfig, "agentDeviceEnvironment"> | undefined,
): NodeJS.ProcessEnv {
  const extra = config?.agentDeviceEnvironment;
  if (!extra) return base;
  const separator = extra.PATH_SEPARATOR ?? ":";
  const basePath = base.PATH ?? base.Path;
  const { PATH: shimDir, PATH_SEPARATOR: _separator, ...rest } = extra;
  return {
    ...base,
    ...rest,
    ...(shimDir ? { PATH: basePath ? `${shimDir}${separator}${basePath}` : shimDir } : {}),
  };
}
