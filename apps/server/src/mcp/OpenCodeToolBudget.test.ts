import { describe, expect, it } from "@effect/vitest";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import {
  MCP_TOOL_EXPOSURE_HEADER,
  parseMcpToolExposureMode,
} from "@t3tools/provider-core/server/mcpSession";
import { UPCOMPUTER_PRODUCT_FLAGS } from "@t3tools/shared/productFlags";
import * as Effect from "effect/Effect";

import { COMPUTER_USE_TOOLS } from "../../../../packages/computer-use-server/src/computerUse/ComputerUseToolDefinitions.ts";
import {
  OPENCODE_T3_TOOL_SEARCH_INSTRUCTIONS,
  openCodePermissionRules,
  openCodeT3McpHeaders,
} from "../../../../packages/provider-opencode/src/server/adapter.ts";
import { ArtifactToolkit } from "../../../../packages/tasks-server/src/artifacts/ArtifactToolDefinitions.ts";
import { BotConnectionToolkit } from "../../../../packages/tasks-server/src/botConnections/BotConnectionToolDefinitions.ts";
import { SharedMemoryToolkit } from "../../../../packages/tasks-server/src/sharedMemory/SharedMemoryMcpTools.ts";
import { PlanOrchestratorToolkit } from "../../../../packages/tasks-server/src/orchestrator/PlanOrchestratorMcpTools.ts";
import { WorkflowToolkit } from "./toolkits/workflow/tools.ts";
import { FeedbackToolkit } from "./toolkits/feedback/tools.ts";
import { BotToolkit } from "../../../../packages/tasks-server/src/bots/BotToolDefinitions.ts";
import { TASK_TOOL_SPECS } from "../../../../packages/tasks-server/src/tools/TaskToolDefinitions.ts";
import { WorkspaceToolkit } from "../linkedProjects/WorkspaceMcpTools.ts";
import * as McpToolExposure from "./McpToolExposure.ts";
import { AttachmentToolkit } from "./toolkits/attachment/tools.ts";
import { DeviceToolkit } from "./toolkits/device/tools.ts";
import { EnvironmentToolkit } from "./toolkits/environment/tools.ts";
import { HtmlToolkit } from "./toolkits/html/tools.ts";
import { IssuesToolkit } from "./toolkits/issues/tools.ts";
import { MessageToolkit } from "./toolkits/message/tools.ts";
import { ProviderToolkit } from "./toolkits/provider/tools.ts";
import { OrchestratorToolkit } from "./toolkits/orchestrator/tools.ts";
import { PreviewToolkit } from "./toolkits/preview/tools.ts";
import { PreviewControlsToolkit } from "./toolkits/previewControls/tools.ts";
import { ProjectToolkit } from "./toolkits/project/tools.ts";
import { ThemeToolkit } from "./toolkits/theme/tools.ts";
import { PullRequestsToolkit } from "./toolkits/pullRequests/tools.ts";
import { ThreadToolkit } from "./toolkits/thread/tools.ts";
import { ToolSearchToolkit } from "./toolkits/toolSearch/tools.ts";
import { WorktreeToolkit } from "./toolkits/worktree/tools.ts";

/** The limit OpenAI-compatible APIs put on one request's tools. */
const API_TOOL_LIMIT = 128;
/** OpenCode 1.19 sends about 15 tools of its own; leave room for more. */
const OPENCODE_OWN_TOOLS_ALLOWANCE = 24;

const listed = (toolkit: {
  readonly tools: Record<
    string,
    { readonly name: string; readonly description?: string | undefined }
  >;
}) =>
  Object.values(toolkit.tools).map((tool) => ({
    name: tool.name,
    description: tool.description ?? "",
  }));

/**
 * Every tool `/mcp` serves in the Puku product: McpHttpServer.layer plus
 * its features, where a feature's tool replaces a core tool of the same name.
 */
const upComputerT3Tools = [
  ...new Map(
    [
      ...listed(PreviewToolkit),
      ...listed(OrchestratorToolkit),
      ...listed(ThreadToolkit),
      ...listed(AttachmentToolkit),
      ...listed(ProjectToolkit),
      ...listed(EnvironmentToolkit),
      ...listed(PreviewControlsToolkit),
      ...listed(WorktreeToolkit),
      ...(UPCOMPUTER_PRODUCT_FLAGS.pullRequestAgentTools ? listed(PullRequestsToolkit) : []),
      ...listed(IssuesToolkit),
      ...(UPCOMPUTER_PRODUCT_FLAGS.devices ? listed(DeviceToolkit) : []),
      ...listed(HtmlToolkit),
      ...listed(ThemeToolkit),
      ...listed(MessageToolkit),
      ...listed(ProviderToolkit),
      ...listed(WorkspaceToolkit),
      ...TASK_TOOL_SPECS.map(({ name, description }) => ({ name, description })),
      ...listed(BotToolkit),
      ...listed(BotConnectionToolkit),
      ...listed(SharedMemoryToolkit),
      ...listed(PlanOrchestratorToolkit),
      ...listed(WorkflowToolkit),
      ...listed(FeedbackToolkit),
      ...listed(ArtifactToolkit),
      ...COMPUTER_USE_TOOLS.map(({ name, description }) => ({ name, description })),
      ...listed(ToolSearchToolkit),
    ].map((tool) => [tool.name, tool] as const),
  ).values(),
];

const SESSION = "opencode-session";

/** What McpHttpServer lists the session in a listing mode, by OpenCode's tool name. */
const sentToModel = (
  exposure: McpToolExposure.McpToolExposure["Service"],
  mode: McpToolExposure.ListingMode = "core",
) =>
  upComputerT3Tools
    .filter((tool) => exposure.isListed(SESSION, tool.name, mode))
    .map((tool) => `t3-code_${tool.name}`);

const exposureFor = () =>
  McpToolExposure.make(
    () => upComputerT3Tools,
    () => Effect.void,
  );

const withinLimit = (sent: ReadonlyArray<string>) =>
  expect(sent.length + OPENCODE_OWN_TOOLS_ALLOWANCE).toBeLessThanOrEqual(API_TOOL_LIMIT);

describe("OpenCode session tools", () => {
  it("ask the T3 MCP server for the core listing and deny none of its tools", () => {
    expect(openCodeT3McpHeaders("Bearer token")).toEqual({
      Authorization: "Bearer token",
      [MCP_TOOL_EXPOSURE_HEADER]: "core",
    });
    const rules = openCodePermissionRules(
      ProviderAdapter.ProviderAdapterRuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: null,
      }),
    );
    expect(rules.filter((rule) => rule.permission.startsWith("t3-code"))).toEqual([]);
  });

  it("list the task, bot and thread tools from the first request, as 0.0.39 did", () => {
    const sent = sentToModel(exposureFor());
    for (const tool of [
      "task_create",
      "task_context",
      "task_update",
      "task_get",
      "task_search",
      "task_event_append",
      "agent_create",
      "agent_run_message",
      "bot_create",
      "bot_memory",
      "bot_remember",
      "artifact_create",
      "artifact_get",
      "artifact_update",
      "t3_thread_launch",
      "t3_thread_read",
      "create_threads",
      "delegate_task",
      "orchestrator_capabilities",
      "html_render",
      "link_pull_request",
      "watch_pull_request",
      "send_to_user",
      "request_secret",
      "provider_sign_in",
      "instructions_update",
      "tool_search",
    ]) {
      expect(sent).toContain(`t3-code_${tool}`);
    }
    // Computer use and the browser stay behind tool_search.
    for (const tool of [
      "computer_screenshot",
      "computer_click",
      "preview_open",
      "t3_preview_list",
    ]) {
      expect(sent).not.toContain(`t3-code_${tool}`);
    }
    withinLimit(sent);
  });

  it.effect("stay within the API's 128-tool limit and load computer use and the browser", () =>
    Effect.gen(function* () {
      const exposure = exposureFor();
      // Listing everything would go over the limit.
      expect(upComputerT3Tools.length + OPENCODE_OWN_TOOLS_ALLOWANCE).toBeGreaterThan(
        API_TOOL_LIMIT,
      );

      const computerUse = yield* exposure.search(SESSION, "computer");
      expect(computerUse.map((tool) => tool.name).sort()).toEqual(
        COMPUTER_USE_TOOLS.map((tool) => tool.name).sort(),
      );
      expect(yield* exposure.search(SESSION, "computer use", { mode: "core" })).toEqual(
        computerUse,
      );
      const browser = yield* exposure.search(SESSION, "browser preview", { mode: "core" });
      expect(browser.map((tool) => tool.name)).toContain("preview_open");
      // The search words OPENCODE_T3_TOOL_SEARCH_INSTRUCTIONS names, one tool each finds.
      for (const [query, tool] of [
        ["preview", "preview_open"],
        ["issue", "create_issue"],
        ["pull_request", "pull_request_create"],
        ["ci", "ci_logs"],
        ["device", "device_open"],
        ["environment", "t3_environment_link"],
        ["theme", "t3_theme_set"],
        ["attachment", "t3_attachment_prepare_upload"],
        ["worktree", "t3_worktree_handoff"],
        ["handoff", "t3_thread_handoff"],
        ["mcp", "t3_mcp_server_update"],
        ["scheduled", "schedule_task"],
        ["automation", "automation_create"],
        ["task_schedule", "task_schedule_add"],
        ["force_stop", "t3_thread_force_stop"],
        ["group", "t3_thread_group"],
        ["artifact", "artifact_list"],
        ["instruction_update", "instruction_updates_get"],
        ["instruction_update", "instruction_update_decide"],
        ["workflow_version", "task_workflow_version_set"],
      ] as const) {
        expect(OPENCODE_T3_TOOL_SEARCH_INSTRUCTIONS).toContain(`\`${query}\``);
        const current = exposureFor();
        const mode = parseMcpToolExposureMode(
          openCodeT3McpHeaders("Bearer token")[MCP_TOOL_EXPOSURE_HEADER],
        );
        expect(mode).toBe("core");
        expect(
          (yield* current.search(SESSION, query, { mode })).map((found) => found.name),
        ).toContain(tool);
        expect(sentToModel(current, mode)).toContain("t3-code_" + tool);
        withinLimit(sentToModel(current, mode));
      }

      const sent = sentToModel(exposure);
      for (const tool of ["computer_screenshot", "computer_click", "preview_open", "task_update"]) {
        expect(sent).toContain(`t3-code_${tool}`);
      }
      withinLimit(sent);
    }),
  );

  it.effect("keeps the best match when the installed tools leave one slot, or none", () =>
    Effect.gen(function* () {
      const visible = API_TOOL_LIMIT - OPENCODE_OWN_TOOLS_ALLOWANCE;
      const catalog = Array.from({ length: visible - 1 }, (_, index) => ({
        name: `core_${index}`,
        description: "",
      }));
      catalog.push(
        { name: "computer_click", description: "" },
        { name: "computer_click_other", description: "" },
      );
      const exposure = McpToolExposure.make(
        () => catalog,
        () => Effect.void,
      );
      const search = () => exposure.search(SESSION, "computer_click", { mode: "core" });
      expect((yield* search()).map((tool) => tool.name)).toEqual(["computer_click"]);
      expect(exposure.isListed(SESSION, "computer_click", "core")).toBe(true);
      expect(exposure.isListed(SESSION, "computer_click_other", "core")).toBe(false);
      catalog.push({ name: "one_more_core_tool", description: "" });
      expect(yield* search()).toEqual([]);
      expect(exposure.isListed(SESSION, "computer_click", "core")).toBe(false);
    }),
  );

  it.effect(
    "keeps requested mouse and screenshot tools when the browser fills the last slots",
    () =>
      Effect.gen(function* () {
        const visible = API_TOOL_LIMIT - OPENCODE_OWN_TOOLS_ALLOWANCE;
        const catalog = Array.from({ length: visible - 3 }, (_, index) => ({
          name: `core_${index}`,
          description: "",
        }));
        const controls = ["computer_screenshot", "computer_click", "preview_open"];
        for (const name of [...controls, "preview_other", "preview_dialog"]) {
          catalog.push({ name, description: "" });
        }
        const exposure = McpToolExposure.make(
          () => catalog,
          () => Effect.void,
        );
        const search = (query: string) => exposure.search(SESSION, query, { mode: "core" });
        expect(exposure.isListed(SESSION, "computer_click", "core")).toBe(false);
        yield* search("computer");
        yield* search("preview");
        for (const name of controls) expect(exposure.isListed(SESSION, name, "core")).toBe(true);
        expect(exposure.isListed(SESSION, "preview_other", "core")).toBe(false);
        // An exact request must still be able to displace a control.
        expect((yield* search("preview_dialog")).map((tool) => tool.name)).toEqual([
          "preview_dialog",
        ]);
        expect(catalog.filter(({ name }) => exposure.isListed(SESSION, name, "core"))).toHaveLength(
          visible,
        );
      }),
  );

  it.effect("stay within the limit after a long session searched for every tool", () =>
    Effect.gen(function* () {
      const exposure = exposureFor();
      const searchable = upComputerT3Tools.filter(
        (tool) => tool.name !== McpToolExposure.TOOL_SEARCH,
      );
      for (const tool of searchable) yield* exposure.search(SESSION, tool.name);

      for (const mode of ["core", "deferred"] as const) {
        const sent = sentToModel(exposure, mode);
        withinLimit(sent);
        expect(sent).toContain("t3-code_tool_search");
        expect(sent).toContain("t3-code_delegate_task");
        expect(sent).toContain(`t3-code_${searchable.at(-1)?.name}`);
      }
      expect(sentToModel(exposure, "core")).toContain("t3-code_task_create");
    }),
  );

  it("keep the deferred listing Copilot asks for: only the direct tools before a search", () => {
    expect(sentToModel(exposureFor(), "deferred").sort()).toEqual(
      [
        "t3-code_delegate_task",
        "t3-code_orchestrator_capabilities",
        "t3-code_orchestrator_handback",
        "t3-code_orchestrator_handoff_plan",
        "t3-code_task_status",
        "t3-code_tool_search",
      ].sort(),
    );
  });
});
