import {
  CustomHttpConnectionConfig,
  CustomMcpConnectionConfig,
  SlackConnectionConfig,
} from "@t3tools/tasks-contracts/v1";
import * as Schema from "effect/Schema";
import { act, type ComponentType, useState } from "react";
import { create, type ReactTestInstance } from "react-test-renderer";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";

import { Button } from "../../../../../apps/web/src/components/ui/button.tsx";
import { Checkbox } from "../../../../../apps/web/src/components/ui/checkbox.tsx";
import { Input } from "../../../../../apps/web/src/components/ui/input.tsx";
import { Switch } from "../../../../../apps/web/src/components/ui/switch.tsx";
import { Textarea } from "../../../../../apps/web/src/components/ui/textarea.tsx";
import { ConnectionSelect, CustomHttpForm } from "./CustomHttpForm.tsx";
import { McpConnectionForm } from "./McpConnectionForm.tsx";
import { type ConnectorConfigFormProps, SlackConnectionForm } from "./SlackConnectionForm.tsx";

const decodeSlack = Schema.decodeUnknownSync(SlackConnectionConfig);
const decodeHttp = Schema.decodeUnknownSync(CustomHttpConnectionConfig);
const decodeMcp = Schema.decodeUnknownSync(CustomMcpConnectionConfig);

function textOf(node: ReactTestInstance): string {
  return node.children.map((child) => (typeof child === "string" ? child : textOf(child))).join("");
}

async function mount(
  Form: ComponentType<ConnectorConfigFormProps>,
  initial: Record<string, unknown> = {},
  disabled = false,
) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const changes: Record<string, unknown>[] = [];
  function Editor() {
    const [config, setConfig] = useState(initial);
    return (
      <Form
        config={config}
        disabled={disabled}
        onChange={(next) => {
          changes.push(next);
          setConfig(next);
        }}
      />
    );
  }
  const view = await act(async () => create(<Editor />));
  onTestFinished(async () => {
    await act(() => view.unmount());
    vi.unstubAllGlobals();
  });
  const field = (name: string) => {
    const label = view.root.findAllByType("label").find((item) => textOf(item).trim() === name);
    return (label ?? view.root).find(
      (item) =>
        (item.type === Input || item.type === Textarea) &&
        (label !== undefined || item.props["aria-label"] === name),
    );
  };
  return {
    root: view.root,
    changes,
    config: () => changes.at(-1) ?? initial,
    field,
    fill: async (name: string, value: string) => {
      await act(() => {
        field(name).props.onChange({ target: { value } });
      });
    },
    click: async (name: string, index = 0) => {
      const button = view.root.findAll(
        (item) =>
          item.type === Button &&
          (textOf(item).trim() === name || item.props["aria-label"] === name),
      )[index];
      if (!button) throw new Error(`Missing button ${name}`);
      await act(() => {
        button.props.onClick();
      });
    },
    toggle: async (role: "checkbox" | "switch") => {
      const toggle = view.root.findByType(role === "checkbox" ? Checkbox : Switch);
      await act(() => {
        toggle.props.onCheckedChange(!toggle.props.checked);
      });
    },
    choose: async (label: string, choice: string) => {
      const select = view.root.find(
        (item) => item.type === ConnectionSelect && item.props.label === label,
      );
      const choices: readonly [string, string][] = select.props.choices;
      const option = choices.find(([, name]) => name === choice);
      if (!option) throw new Error(`Missing option ${choice}`);
      await act(() => {
        select.props.onChange(option[0]);
      });
    },
  };
}

it("keeps Slack channel restrictions and direct messages independent and removes cleared optional IDs", async () => {
  const ui = await mount(SlackConnectionForm);
  await ui.fill("Workspace name", "Project team");
  await ui.fill("Workspace ID", "T123");
  await ui.fill("Default channel ID", "C456");
  await ui.fill("Allowed channel IDs", "C456, C789, , C456");
  await ui.fill("Bot user ID", "U321");
  await ui.toggle("switch");
  expect(decodeSlack(ui.config())).toEqual({
    workspaceName: "Project team",
    workspaceId: "T123",
    defaultChannelId: "C456",
    allowedChannelIds: ["C456", "C789"],
    botUserId: "U321",
    allowDirectMessages: true,
  });
  await ui.fill("Default channel ID", "");
  await ui.toggle("switch");
  expect(ui.config()).not.toHaveProperty("defaultChannelId");
  expect(ui.config()).toMatchObject({
    allowedChannelIds: ["C456", "C789"],
    allowDirectMessages: false,
  });
});

describe("Custom HTTP", () => {
  it("keeps invalid base URLs and embedded credentials out of the config, even with private access", async () => {
    const ui = await mount(CustomHttpForm, { baseUrl: "https://api.example.com" });
    await ui.toggle("switch");
    for (const url of [
      "http://localhost:3000",
      "https://user:test-password@api.example.com",
      "https://api.example.com?key=test-password",
    ]) {
      await ui.fill("Base URL", url);
      expect(ui.field("Base URL").props["aria-invalid"]).toBe(true);
      expect(ui.config().baseUrl).toBe("");
    }
    expect(JSON.stringify(ui.changes)).not.toContain("test-password");
    await ui.fill("Base URL", "https://api.example.com/v1");
    expect(ui.config()).toMatchObject({
      authType: "none",
      allowPrivateNetwork: true,
      baseUrl: "https://api.example.com/v1",
    });
    expect(ui.root.findAllByProps({ role: "alert" })).toHaveLength(0);
  });

  it("adds and removes operations and rejects traversal and absolute path templates as they are edited", async () => {
    const ui = await mount(CustomHttpForm, { baseUrl: "https://api.example.com" });
    await ui.click("Add operation");
    await ui.fill("Operation name", "issues.find");
    await ui.fill("Description", "Find an issue");
    await ui.choose("Method", "POST");
    for (const path of [
      "/issues/../users",
      "/%2E%2e/users",
      "https://example.org",
      "//example.org/users",
      "issues/{id}",
    ]) {
      await ui.fill("Path template", path);
      expect(ui.field("Path template").props["aria-invalid"]).toBe(true);
      expect(ui.config().operations).toMatchObject([{ pathTemplate: "" }]);
    }
    await ui.fill("Path template", "/issues/{id}");
    await ui.toggle("checkbox");
    expect(decodeHttp(ui.config()).operations).toEqual([
      {
        name: "issues.find",
        description: "Find an issue",
        method: "POST",
        pathTemplate: "/issues/{id}",
        readOnly: true,
      },
    ]);
    await ui.click("Remove operation");
    expect(ui.config().operations).toEqual([]);
  });

  it("keeps API keys separate from public headers and drops obsolete authentication fields", async () => {
    const ui = await mount(CustomHttpForm);
    await ui.choose("Auth type", "API key");
    await ui.fill("API key header name", "X-Team-Key");
    await ui.click("Add header");
    await ui.fill("Header name", "X-Team-Key");
    expect(ui.field("Header value").props.disabled).toBe(true);
    await ui.fill("Header name", "Authorization");
    expect(ui.field("Header value").props.disabled).toBe(true);
    await ui.fill("Header name", "Accept");
    await ui.fill("Header value", "Bearer example-secret");
    expect(JSON.stringify(ui.changes)).not.toContain("example-secret");
    await ui.fill("Header value", "application/json");
    expect(ui.config()).toMatchObject({
      authType: "api-key",
      apiKeyHeader: "X-Team-Key",
      defaultHeaders: { Accept: "application/json" },
    });
    await ui.choose("Auth type", "Bearer token");
    expect(ui.config()).not.toHaveProperty("apiKeyHeader");
    await ui.click("Remove header");
    expect(ui.config().defaultHeaders).toEqual({});
  });

  it("preserves the surviving operation's query and body definitions when resolving a duplicate name", async () => {
    const operation = {
      name: "issues.find",
      description: "Search",
      method: "POST",
      pathTemplate: "/issues/search",
      readOnly: true,
      queryParams: [{ name: "page", required: false, description: "Result page" }],
      bodySchema: { type: "object", properties: { query: { type: "string" } } },
    };
    const ui = await mount(CustomHttpForm, {
      baseUrl: "https://api.example.com",
      operations: [{ ...operation, name: "issues.list" }, operation],
    });
    await ui.fill("Operation name", "issues.find");
    expect(ui.config().operations).toMatchObject([{ name: "issues.find" }, { name: "" }]);
    await ui.click("Remove operation");
    expect(decodeHttp(ui.config()).operations).toEqual([operation]);
    expect(ui.root.findAllByProps({ role: "alert" })).toHaveLength(0);
  });
});

describe("Custom MCP", () => {
  it("rechecks a local HTTP endpoint when private access is granted or revoked", async () => {
    const ui = await mount(McpConnectionForm, { transport: "http" });
    const url = "http://localhost:3000/mcp";
    await ui.fill("Endpoint URL", url);
    expect(ui.config().url).toBe("");
    await ui.toggle("switch");
    expect(ui.config()).toMatchObject({ allowPrivateNetwork: true, url });
    await ui.toggle("switch");
    expect(ui.field("Endpoint URL").props["aria-invalid"]).toBe(true);
    expect(ui.config()).toMatchObject({ allowPrivateNetwork: false, url: "" });
    await ui.fill("Endpoint URL", "https://user:test-password@example.com/mcp");
    await ui.toggle("switch");
    expect(JSON.stringify(ui.changes)).not.toContain("test-password");
  });

  it("shares only remote fields between HTTP and SSE and never sends pasted credentials to the parent", async () => {
    const ui = await mount(McpConnectionForm, { transport: "http" });
    await ui.fill("Endpoint URL", "https://example.com/mcp");
    await ui.fill("Custom header names", "X-Token: example-secret");
    expect(ui.field("Custom header names").props["aria-invalid"]).toBe(true);
    await ui.fill("Custom header names", "X-Token, X-Project");
    await ui.choose("Transport", "Legacy HTTP+SSE");
    expect(ui.config()).toEqual({
      transport: "sse",
      url: "https://example.com/mcp",
      headerKeys: ["X-Token", "X-Project"],
      allowPrivateNetwork: false,
    });
    await ui.choose("Transport", "Local stdio");
    expect(ui.config()).toEqual({
      transport: "stdio",
      command: "",
      args: [],
      envKeys: [],
      commandApproved: false,
    });
    await ui.fill("Executable command", "node");
    await ui.fill("Environment variable names", "API_KEY=example-secret");
    expect(ui.field("Environment variable names").props["aria-invalid"]).toBe(true);
    expect(JSON.stringify(ui.changes)).not.toContain("example-secret");
    await ui.fill("Environment variable names", "API_KEY");
    await ui.toggle("checkbox");
    expect(ui.config().commandApproved).toBe(true);
    await ui.choose("Transport", "Streamable HTTP");
    expect(ui.config()).toEqual({
      transport: "http",
      url: "",
      headerKeys: [],
      allowPrivateNetwork: false,
    });
  });

  it("binds explicit approval to the exact stdio launch and invalidates it on every launch edit", async () => {
    const ui = await mount(McpConnectionForm, { transport: "stdio" });
    await ui.fill("Executable command", "node");
    await ui.fill("Arguments, one per line", "server.js\n--label\nTwo words");
    await ui.fill("Working directory (optional)", "/srv/bot");
    await ui.fill("Environment variable names", "REGION, API_KEY");
    expect(ui.config().commandApproved).toBe(false);
    await ui.toggle("checkbox");
    expect(decodeMcp(ui.config())).toEqual({
      transport: "stdio",
      command: "node",
      args: ["server.js", "--label", "Two words"],
      cwd: "/srv/bot",
      envKeys: ["REGION", "API_KEY"],
      commandApproved: true,
      commandApprovalDigest: "f888de6f7536ee04b6f15c71c7a88f933ddd9538f83a61d3663ad6ee0dabd20a",
    });
    for (const [label, value] of [
      ["Executable command", "bun"],
      ["Arguments, one per line", "new.js"],
      ["Working directory (optional)", ""],
      ["Environment variable names", "REGION"],
    ] as const) {
      await ui.fill(label, value);
      expect(ui.config().commandApproved).toBe(false);
      expect(ui.config()).not.toHaveProperty("commandApprovalDigest");
      await ui.toggle("checkbox");
      expect(ui.config().commandApproved).toBe(true);
    }
    await ui.toggle("checkbox");
    expect(ui.config().commandApproved).toBe(false);
    expect(ui.config()).not.toHaveProperty("commandApprovalDigest");
  });

  it("disables host approval and transport changes for a read-only bot", async () => {
    const ui = await mount(
      McpConnectionForm,
      { transport: "stdio", command: "node", args: [] },
      true,
    );
    expect(ui.field("Executable command").props.disabled).toBe(true);
    expect(ui.root.findByType(ConnectionSelect).props.disabled).toBe(true);
    expect(ui.root.findByType(Checkbox).props.disabled).toBe(true);
    expect(ui.changes).toEqual([]);
  });
});
