import { DEFAULT_SERVER_SETTINGS, ProjectId, type ServerSettings } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  DEFAULT_AGENT_TOOL_POLICY_DECISION,
  type AgentToolPolicyDecision,
} from "./AgentToolPolicy.ts";
import { resolveAgentTools } from "./resolveAgentTools.ts";

const projectId = ProjectId.make("project-a");

const settings = {
  ...DEFAULT_SERVER_SETTINGS,
  mcpServers: {
    github: {
      enabled: false,
      transport: { type: "http", url: "https://api.example.com/mcp", headers: [] },
    },
    docs: {
      enabled: true,
      transport: { type: "stdio", command: "node", args: ["docs.mjs"], env: [] },
    },
  },
  disabledSkills: ["grill-me"],
  projectSettingsOverrides: {
    [projectId]: {
      mcpServers: {
        tracker: {
          enabled: true,
          transport: { type: "stdio", command: "tracker-mcp", args: [], env: [] },
        },
      },
    },
  },
} satisfies ServerSettings;

const overrides = {
  mcpServers: { github: true, docs: false },
  skills: { "grill-me": true },
};

const decision = (fields: Partial<AgentToolPolicyDecision> = {}): AgentToolPolicyDecision => ({
  ...DEFAULT_AGENT_TOOL_POLICY_DECISION,
  ...fields,
});

const serverNames = (tools: ReturnType<typeof resolveAgentTools>) =>
  tools.servers.map((server) => server.name);

describe("resolveAgentTools policy", () => {
  it("strips configured servers and thread overrides when the policy suppresses them", () => {
    expect(serverNames(resolveAgentTools(settings, projectId, overrides))).toEqual([
      "github",
      "tracker",
    ]);

    const dedicated = resolveAgentTools(
      settings,
      projectId,
      overrides,
      decision({ suppressConfiguredServers: true, revision: "bot:1" }),
    );
    expect(dedicated.servers).toEqual([]);
  });

  it("keeps only allowlisted configured servers", () => {
    // Global settings plus project override define docs and tracker.
    expect(serverNames(resolveAgentTools(settings, projectId))).toEqual(["docs", "tracker"]);

    const trackerOnly = resolveAgentTools(
      settings,
      projectId,
      undefined,
      decision({ allowedConfiguredServerNames: ["tracker"], revision: "bot:1" }),
    );
    expect(serverNames(trackerOnly)).toEqual(["tracker"]);

    const githubOnly = resolveAgentTools(
      settings,
      projectId,
      overrides,
      decision({ allowedConfiguredServerNames: ["github"], revision: "bot:1" }),
    );
    expect(serverNames(githubOnly)).toEqual(["github"]);
  });

  it("lets suppression win over an allowlist", () => {
    const tools = resolveAgentTools(
      settings,
      projectId,
      overrides,
      decision({
        suppressConfiguredServers: true,
        allowedConfiguredServerNames: ["github"],
        revision: "bot:1",
      }),
    );
    expect(tools.servers).toEqual([]);
  });

  it("leaves resolution unchanged when the policy inherits", () => {
    const inherited = resolveAgentTools(
      settings,
      projectId,
      overrides,
      DEFAULT_AGENT_TOOL_POLICY_DECISION,
    );
    const unset = resolveAgentTools(settings, projectId, overrides);
    expect(inherited).toEqual(unset);
  });

  it("changes the fingerprint with the policy revision and native or strict isolation flags", () => {
    const base = resolveAgentTools(settings, projectId, overrides, decision({ revision: "bot:1" }));
    const otherRevision = resolveAgentTools(
      settings,
      projectId,
      overrides,
      decision({ revision: "bot:2" }),
    );
    const nativeSuppressed = resolveAgentTools(
      settings,
      projectId,
      overrides,
      decision({ revision: "bot:1", suppressNativeServers: true }),
    );
    const strict = resolveAgentTools(
      settings,
      projectId,
      overrides,
      decision({ revision: "bot:1", requireStrictIsolation: true }),
    );

    expect(serverNames(base)).toEqual(serverNames(otherRevision));
    expect(otherRevision.fingerprint).not.toBe(base.fingerprint);
    expect(nativeSuppressed.fingerprint).not.toBe(base.fingerprint);
    expect(strict.fingerprint).not.toBe(base.fingerprint);

    expect(JSON.parse(base.fingerprint)).toMatchObject({
      policy: {
        revision: "bot:1",
        suppressNativeServers: false,
        requireStrictIsolation: false,
      },
    });
  });

  it("keeps the empty and legacy fingerprints for the default policy", () => {
    const empty = resolveAgentTools(
      { ...DEFAULT_SERVER_SETTINGS },
      null,
      undefined,
      DEFAULT_AGENT_TOOL_POLICY_DECISION,
    );
    expect(empty.fingerprint).toBe("");

    const tools = resolveAgentTools(
      settings,
      projectId,
      overrides,
      DEFAULT_AGENT_TOOL_POLICY_DECISION,
    );
    const withoutPolicy = resolveAgentTools(settings, projectId, overrides);
    expect(tools.fingerprint).toBe(withoutPolicy.fingerprint);
    expect(JSON.parse(tools.fingerprint)).not.toHaveProperty("policy");
  });
});
