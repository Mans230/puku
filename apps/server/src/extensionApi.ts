/**
 * Build-time server extension API for Puku product features.
 *
 * Features define contributions with these helpers and use the core services
 * re-exported below. An entry point composes its features with
 * `composeExperimentalServerFeatures` and passes the result to `runCli` in
 * `binCli.ts`. Keep this module light: feature packages import it, so it must
 * not pull in `server.ts` or the CLI.
 */
export * from "./product/FeatureMigrations.ts";
export * from "./product/FeatureProjects.ts";
export * from "./product/HttpRouteContribution.ts";
export * from "./product/RpcContribution.ts";
export * from "./product/ServerProduct.ts";
export type { AnyProviderDriver, ProviderDriver } from "@t3tools/provider-core/server/driver";
export type { BuiltInDriversEnv } from "./provider/builtInDrivers.ts";
export { McpInvocationContext, hiddenFromOutsideClients } from "./mcp/McpInvocationContext.ts";
export * as McpToolAccess from "./mcp/McpToolAccess.ts";
export { registerToolSearchFilter } from "./mcp/McpToolExposure.ts";
export {
  AgentToolPolicyRegistry,
  AgentToolPolicyRegistryLive,
  supportsStrictMcpIsolation,
  strictMcpIsolationError,
  DEFAULT_AGENT_TOOL_POLICY_DECISION,
  type AgentToolPolicyContext,
  type AgentToolPolicyDecision,
  type AgentToolPolicyResolver,
} from "./mcp/AgentToolPolicy.ts";
export {
  makePauseThreadSchedules,
  makeThreadScheduleActions,
} from "./scheduledTasks/ScheduledTaskService.ts";
export { registerThreadSendGate, registerToolCallGate } from "./mcp/ToolCallGate.ts";
export { resultToolkitRegistration } from "./mcp/McpHttpServer.ts";
export { PreviewAutomationBroker } from "./mcp/PreviewAutomationBroker.ts";
export { ServerEnvironment } from "./environment/ServerEnvironment.ts";
export { ProjectStoreV2 } from "./orchestration-v2/ProjectStore.ts";
export { ManagedProjectFolders } from "./project/ManagedProjectFolders.ts";
export { ThreadWorkspaceError, ThreadWorkspaceService } from "./project/ThreadWorkspaceService.ts";
export {
  isActiveRun,
  latestActiveRun,
  ThreadManagementService,
} from "./orchestration-v2/ThreadManagementService.ts";
export { registerBotThreadCheck } from "./orchestration-v2/BotOwnTurn.ts";
export { ProviderRegistry } from "./provider/ProviderRegistry.ts";
export * as TextGeneration from "./textGeneration/TextGeneration.ts";
export {
  namesOrchestrationTool,
  registerOrchestrationInstructionsResolver,
} from "@t3tools/provider-core/server/orchestrationInstructions";
export { registerToolCallHintsResolver, type ToolCallHint } from "./provider/ToolCallHints.ts";
export {
  registerRestartContinuationGate,
  type RestartContinuationGate,
} from "./orchestration-v2/RestartContinuationGate.ts";
export { ServerSettingsService } from "./serverSettings.ts";
export { ServerSecretStore } from "./auth/ServerSecretStore.ts";
export { SecretResolver } from "@t3tools/secret-provider-core/server/SecretResolver";
export { constantTimeEquals } from "./scheduledTasks/webhookVerification.ts";
export { AnalyticsService, type TelemetryMilestone } from "./telemetry/AnalyticsService.ts";
export { registerHeartbeatCounts } from "./telemetry/HeartbeatCounts.ts";
export {
  DispatchModelRefusal,
  registerDispatchModelResolver,
  registerTurnContextResolver,
  TurnContextRefusal,
  type DispatchModelInput,
  type DispatchModelResolver,
  type TurnContext,
  type TurnContextInput,
  type TurnJoinGate,
} from "./orchestration-v2/TurnContext.ts";
export { registerThreadProjectMoveGate } from "./orchestration-v2/ThreadProjectMoveGate.ts";
export { forkParked } from "./serverActivation.ts";
export {
  UPCOMPUTER_PRODUCT_FLAGS,
  UPSTREAM_PRODUCT_FLAGS,
  type ProductFlags,
} from "@t3tools/shared/productFlags";
export { BackgroundNotices } from "./background/BackgroundNotices.ts";
export { ServerConfig } from "./config.ts";
export { makeIsServerInternalPath } from "./auth/serverInternalPaths.ts";
export * as HtmlRender from "./htmlRender/HtmlRender.ts";
export * as PreviewBrowser from "./preview/PreviewBrowser.ts";
