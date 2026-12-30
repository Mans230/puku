import type { EnvironmentId } from "@t3tools/contracts";
import {
  BOT_CONNECTOR_CATALOG,
  BotConnectionCredentialWrite,
  BotConnectionPermissions,
  BotConnectionWriteInput,
  CustomHttpConnectionConfig,
  CustomMcpConnectionConfig,
  DiscordConnectionConfig,
  GitHubConnectionConfig,
  GoogleConnectionConfig,
  JiraConnectionConfig,
  LinearConnectionConfig,
  NotionConnectionConfig,
  SlackConnectionConfig,
  TelegramConnectionConfig,
  type BotConnectionCredentialSummary,
  type BotConnectionKind,
  type BotConnectionMode,
  type BotConnectionStatus,
  type BotConnectionSummary,
  type BotConnectorCatalogEntry,
  type BotConnectorDriverId,
  type TaskAgentId,
} from "@t3tools/tasks-contracts/v1";
import * as Schema from "effect/Schema";

export function botConnectionDriver(
  driver: string,
  catalog: readonly BotConnectorCatalogEntry[] = BOT_CONNECTOR_CATALOG,
) {
  return catalog.find((entry) => entry.id === driver);
}

export function buildBotWebhookUrl(
  webhookBaseUrl: string | null,
  localOrigin: string | null,
  publicHookId: string,
): string {
  const base = (webhookBaseUrl ?? localOrigin ?? "").replace(/\/+$/, "");
  const hookId = encodeURIComponent(publicHookId);
  if (webhookBaseUrl !== null) {
    if (base.endsWith("/bot-hooks")) return `${base}/${hookId}`;
    if (base.includes("/v1/hooks/")) return `${base}/bot-hooks/${hookId}`;
  }
  return `${base}/api/extensions/upcomputer.tasks/bot-hooks/${hookId}`;
}

export function defaultBotConnectionPermissions(
  kind: BotConnectionKind,
  defaultOperations: readonly string[] = [],
): BotConnectionPermissions {
  return {
    scopes: ["chat"],
    operations: kind === "app" ? [...defaultOperations] : [],
    allowedGroupIds: [],
    allowedDestinations: [],
    writes: "ask",
  };
}

export const BOT_CONNECTION_MODES = {
  dedicated: { label: "Dedicated only", requiresStrictIsolation: true },
  selected: { label: "Dedicated + selected workspace servers", requiresStrictIsolation: true },
  inherit: { label: "Use existing workspace settings", requiresStrictIsolation: false },
} as const satisfies Record<BotConnectionMode, { label: string; requiresStrictIsolation: boolean }>;

export function isStrictIsolationSupported(
  providerId: string | null | undefined,
  supportedProviders: readonly string[],
) {
  return !!providerId && supportedProviders.includes(providerId);
}

export type BotConnectionFormIssue =
  | "invalid-driver"
  | "invalid-name"
  | "invalid-permissions"
  | "invalid-config"
  | "invalid-endpoint"
  | "invalid-header"
  | "invalid-operation"
  | "invalid-command"
  | "invalid-env-key"
  | "approval-required";

// Reject extra fields so a pasted credential cannot hide in the public configuration.
const strict = { onExcessProperty: "error" } as const;
const decodeConfig = {
  slack: Schema.decodeUnknownOption(SlackConnectionConfig, strict),
  discord: Schema.decodeUnknownOption(DiscordConnectionConfig, strict),
  telegram: Schema.decodeUnknownOption(TelegramConnectionConfig, strict),
  github: Schema.decodeUnknownOption(GitHubConnectionConfig, strict),
  linear: Schema.decodeUnknownOption(LinearConnectionConfig, strict),
  jira: Schema.decodeUnknownOption(JiraConnectionConfig, strict),
  notion: Schema.decodeUnknownOption(NotionConnectionConfig, strict),
  google: Schema.decodeUnknownOption(GoogleConnectionConfig, strict),
  "custom-http": Schema.decodeUnknownOption(CustomHttpConnectionConfig, strict),
  // Decoding TrimmedString would change the launch that the user approved.
  "custom-mcp": Schema.decodeUnknownOption(Schema.toType(CustomMcpConnectionConfig), strict),
} satisfies Record<BotConnectorDriverId, (value: unknown) => unknown>;

function endpoint(value: string, allowHttp = false): URL | null {
  if (!/^https?:\/\/[^/]/i.test(value) || /[\s\\?#\p{Cc}]/u.test(value)) return null;
  try {
    const url = new URL(value);
    if (!url.hostname || url.username || url.password || /^https?:\/\/[^/]*@/i.test(value))
      return null;
    return url.protocol === "https:" || allowHttp ? url : null;
  } catch {
    return null;
  }
}

const reservedHeaders = new Set([
  "authorization",
  "cookie",
  "host",
  "content-length",
  "transfer-encoding",
  "connection",
  "keep-alive",
  "upgrade",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "forwarded",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "mcp-session-id",
  "__proto__",
]);

function validHeaders(names: readonly string[]) {
  const normalized = names.map((name) => name.toLowerCase());
  return (
    new Set(normalized).size === names.length &&
    normalized.every(
      (key) => /^[!#$%&'*+.^_\x60|~0-9a-z-]+$/.test(key) && !reservedHeaders.has(key),
    )
  );
}

export function validateSlackConnectionConfig(value: unknown): BotConnectionFormIssue | null {
  return decodeConfig.slack(value)._tag === "None" ? "invalid-config" : null;
}

export function validateCustomHttpConnectionConfig(value: unknown): BotConnectionFormIssue | null {
  const parsed = decodeConfig["custom-http"](value);
  if (parsed._tag === "None") return "invalid-config";
  const { baseUrl, authType, apiKeyHeader, defaultHeaders, operations } = parsed.value;
  if (!endpoint(baseUrl)) return "invalid-endpoint";
  const names = Object.keys(defaultHeaders);
  if (
    names.some(
      (name) =>
        /token|secret|password|(?:api|private)[-_]?key|cookie|authorization/i.test(name) ||
        name.toLowerCase() === apiKeyHeader?.toLowerCase(),
    )
  ) {
    return "invalid-header";
  }
  if (authType === "api-key") names.push(apiKeyHeader ?? "");
  if (
    !validHeaders(names) ||
    Object.values(defaultHeaders).some(
      (text) => /\p{Cc}/u.test(text) || /^\s*(?:bearer|basic)\s/i.test(text),
    )
  ) {
    return "invalid-header";
  }
  const seen = new Set<string>();
  for (const { name, pathTemplate: path, queryParams = [] } of operations) {
    if (
      seen.has(name) ||
      !path.startsWith("/") ||
      path.startsWith("//") ||
      /(?:\.|%2e){2}|%2f|%5c|:\/\/|[\s\\?#\p{Cc}]/iu.test(path) ||
      /[{}]/.test(path.replace(/\{[A-Za-z_][A-Za-z0-9_]*\}/g, "")) ||
      new Set(queryParams.map((param) => param.name)).size !== queryParams.length
    )
      return "invalid-operation";
    seen.add(name);
  }
  return null;
}

export function validateCustomMcpConnectionConfig(value: unknown): BotConnectionFormIssue | null {
  const parsed = decodeConfig["custom-mcp"](value);
  if (parsed._tag === "None") return "invalid-config";
  const config = parsed.value;
  if (config.transport === "stdio") {
    const { command, args, cwd, envKeys = [] } = config;
    if (!command || !args || [command, ...args, cwd ?? ""].some((text) => /\p{Cc}/u.test(text))) {
      return "invalid-command";
    }
    if (envKeys.some((key) => key === "__proto__" || !/^[A-Za-z_][A-Za-z0-9_]{0,59}$/.test(key))) {
      return "invalid-env-key";
    }
    if (
      config.commandApproved !== true ||
      config.commandApprovalDigest !==
        computeStdioLaunchDigest({ command, args, cwd: cwd ?? null, envKeys })
    )
      return "approval-required";
    return null;
  }
  if (!config.url || !endpoint(config.url, config.allowPrivateNetwork)) return "invalid-endpoint";
  const headers = config.headerKeys ?? [];
  return validHeaders(headers) && headers.every((name) => /^[A-Za-z0-9-]{1,57}$/.test(name))
    ? null
    : "invalid-header";
}

export function validateBotConnectionConfig(
  driver: string,
  value: unknown,
): BotConnectionFormIssue | null {
  const id = botConnectionDriver(driver)?.id;
  switch (id) {
    case undefined:
      return "invalid-driver";
    case "slack":
      return validateSlackConnectionConfig(value);
    case "custom-http":
      return validateCustomHttpConnectionConfig(value);
    case "custom-mcp":
      return validateCustomMcpConnectionConfig(value);
    case "github": {
      const parsed = decodeConfig.github(value);
      if (parsed._tag === "None") return "invalid-config";
      const { apiBaseUrl, owner, allowedRepositories, defaultRepository } = parsed.value;
      if (apiBaseUrl && !endpoint(apiBaseUrl)) return "invalid-endpoint";
      if (
        (owner && !/^[\w.-]+$/.test(owner)) ||
        allowedRepositories.some((repo) => !/^[\w.-]+\/(?:[\w.-]+|\*)$/.test(repo)) ||
        (defaultRepository && !/^[\w.-]+\/[\w.-]+$/.test(defaultRepository))
      )
        return "invalid-config";
      return null;
    }
    case "linear": {
      const parsed = decodeConfig.linear(value);
      if (parsed._tag === "None") return "invalid-config";
      return parsed.value.apiBaseUrl && !endpoint(parsed.value.apiBaseUrl)
        ? "invalid-endpoint"
        : null;
    }
    case "jira": {
      const parsed = decodeConfig.jira(value);
      if (parsed._tag === "None") return "invalid-config";
      const { siteUrl, projectKeys, defaultProjectKey } = parsed.value;
      const url = endpoint(siteUrl);
      if (
        !url ||
        url.pathname !== "/" ||
        !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.atlassian\.net$/i.test(url.hostname)
      ) {
        return "invalid-endpoint";
      }
      const keys = defaultProjectKey ? [...projectKeys, defaultProjectKey] : projectKeys;
      return keys.every((key) => /^[A-Za-z]\w*$/.test(key)) ? null : "invalid-config";
    }
    default:
      return decodeConfig[id](value)._tag === "None" ? "invalid-config" : null;
  }
}

const validPermissions = Schema.is(BotConnectionPermissions);
const validName = Schema.is(BotConnectionWriteInput.fields.name);

export function validateBotConnectionForm(
  form: Pick<BotConnectionWriteInput, "name" | "driver" | "kind" | "permissions" | "config">,
): BotConnectionFormIssue | null {
  if (!validName(form.name)) return "invalid-name";
  if (botConnectionDriver(form.driver)?.kind !== form.kind) return "invalid-driver";
  if (!validPermissions(form.permissions)) return "invalid-permissions";
  return validateBotConnectionConfig(form.driver, form.config);
}

export interface BotConnectionCredentialDraft {
  readonly slot: string;
  readonly mode: BotConnectionCredentialWrite["_tag"];
  readonly value?: string;
  readonly reference?: string;
}

const isCredentialWrite = Schema.is(BotConnectionCredentialWrite);
const validSlot = /^(?:[\w.-]+|env:[A-Za-z_]\w*|header:[A-Za-z0-9-]+)$/;

/** Project only fields for the chosen mode. Hidden inputs can still contain a previous edit. */
export function buildBotConnectionCredentialWrite(
  draft: BotConnectionCredentialDraft,
): BotConnectionCredentialWrite | null {
  const { mode, slot } = draft;
  if (!validSlot.test(slot) || slot === "." || slot.includes("..") || slot === "env:__proto__")
    return null;
  let write: BotConnectionCredentialWrite;
  switch (mode) {
    case "keep":
    case "clear":
      write = { _tag: mode, slot };
      break;
    case "replace":
      if (!draft.value?.trim()) return null;
      write = { _tag: mode, slot, value: draft.value };
      break;
    case "reference": {
      const reference = draft.reference?.trim();
      if (!reference || !/^[a-zA-Z0-9][\w-]{0,63}:\S/.test(reference) || /\p{Cc}/u.test(reference))
        return null;
      write = { _tag: mode, slot, reference };
      break;
    }
  }
  return isCredentialWrite(write) ? write : null;
}

export function buildBotConnectionCredentialWrites(
  drafts: readonly BotConnectionCredentialDraft[],
) {
  if (drafts.length > 32) return null;
  const writes: BotConnectionCredentialWrite[] = [];
  const seen = new Set<string>();
  for (const draft of drafts) {
    const write = buildBotConnectionCredentialWrite(draft);
    if (!write || seen.has(write.slot)) return null;
    seen.add(write.slot);
    writes.push(write);
  }
  return writes;
}

/** Reset the editor on save, dismissal or backgrounding without clearing stored credentials. */
export function clearSensitiveDraftState(
  drafts: readonly BotConnectionCredentialDraft[] = [],
): BotConnectionCredentialDraft[] {
  return drafts.map(({ slot }) => ({ slot, mode: "keep" }));
}

const statusLabels = {
  unchecked: "Unchecked",
  connected: "Connected",
  disabled: "Disabled",
  "needs-auth": "Needs auth",
  error: "Error",
} as const satisfies Record<BotConnectionStatus, string>;

export function botConnectionStatusLabel(status: BotConnectionStatus) {
  return statusLabels[status];
}

export function botConnectionHealth(connection: Pick<BotConnectionSummary, "enabled" | "status">) {
  const status = connection.enabled ? connection.status : "disabled";
  return {
    status,
    label: botConnectionStatusLabel(status),
    needsAttention: status === "needs-auth" || status === "error",
  };
}

export function redactBotConnectionCredential({
  slot,
  configured,
  source,
  updatedAt,
}: BotConnectionCredentialSummary): BotConnectionCredentialSummary {
  return { slot, configured, source, updatedAt };
}

/** The list never retains arbitrary driver config, credential values, references or error details. */
export function redactBotConnection(connection: BotConnectionSummary) {
  const { id, agentId, kind, driver, name, enabled, revision, status, lastCheckedAt } = connection;
  return {
    id,
    agentId,
    kind,
    driver,
    name,
    enabled,
    revision,
    status,
    lastCheckedAt,
    credentials: connection.credentials.map(redactBotConnectionCredential),
  } as const;
}

interface BotConnectionScopeKey {
  readonly environmentId: EnvironmentId;
  readonly agentId: TaskAgentId;
}

export interface BotConnectionState extends BotConnectionScopeKey {
  readonly connections: readonly ReturnType<typeof redactBotConnection>[];
}

export type BotConnectionStateAction = BotConnectionScopeKey &
  (
    | { readonly type: "loaded"; readonly connections: readonly BotConnectionSummary[] }
    | { readonly type: "saved"; readonly connection: BotConnectionSummary }
    | { readonly type: "removed"; readonly id: BotConnectionSummary["id"] }
  );

export function reduceBotConnectionState(
  state: BotConnectionState,
  action: BotConnectionStateAction,
): BotConnectionState {
  if (action.environmentId !== state.environmentId || action.agentId !== state.agentId)
    return state;
  switch (action.type) {
    case "loaded": {
      const connections = action.connections
        .filter((connection) => connection.agentId === state.agentId)
        .map(redactBotConnection);
      return { ...state, connections };
    }
    case "saved": {
      if (action.connection.agentId !== state.agentId) return state;
      const next = redactBotConnection(action.connection);
      const connections = [...state.connections];
      const index = connections.findIndex((connection) => connection.id === next.id);
      if (index < 0) connections.push(next);
      else if (connections[index]!.revision > next.revision) return state;
      else connections[index] = next;
      return { ...state, connections };
    }
    case "removed":
      return {
        ...state,
        connections: state.connections.filter((connection) => connection.id !== action.id),
      };
  }
}

export interface BotMcpStdioLaunchDigestInput {
  readonly command: string;
  readonly args?: readonly string[] | undefined;
  readonly cwd?: string | null | undefined;
  readonly envKeys?: readonly string[] | undefined;
}

/** Match BotMcpStdio's versioned launch identity, including argument order and whitespace. */
export function computeStdioLaunchDigest(input: BotMcpStdioLaunchDigestInput): string {
  const payload = JSON.stringify({
    version: 1,
    command: input.command,
    args: [...(input.args ?? [])],
    cwd: input.cwd || null,
    envKeys: [...new Set(input.envKeys ?? [])].sort(),
  });
  return sha256Hex(new TextEncoder().encode(payload));
}

// The editor needs the digest synchronously, including on Hermes and non-secure browser origins.
const sha256RoundConstants = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

const rotateRight = (word: number, count: number) => (word >>> count) | (word << (32 - count));

function sha256Hex(input: Uint8Array): string {
  const bytes = new Uint8Array(Math.ceil((input.length + 9) / 64) * 64);
  bytes.set(input);
  bytes[input.length] = 0x80;
  const view = new DataView(bytes.buffer);
  view.setUint32(bytes.length - 8, Math.floor(input.length / 0x20000000));
  view.setUint32(bytes.length - 4, input.length * 8);

  const state = [
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ];
  const words = new Uint32Array(64);
  for (let offset = 0; offset < bytes.length; offset += 64) {
    for (let i = 0; i < 16; i++) words[i] = view.getUint32(offset + i * 4);
    for (let i = 16; i < 64; i++) {
      const x = words[i - 15]!;
      const y = words[i - 2]!;
      const s0 = rotateRight(x, 7) ^ rotateRight(x, 18) ^ (x >>> 3);
      const s1 = rotateRight(y, 17) ^ rotateRight(y, 19) ^ (y >>> 10);
      words[i] = words[i - 16]! + s0 + words[i - 7]! + s1;
    }

    let a = state[0]!,
      b = state[1]!,
      c = state[2]!,
      d = state[3]!;
    let e = state[4]!,
      f = state[5]!,
      g = state[6]!,
      h = state[7]!;
    for (let i = 0; i < 64; i++) {
      const sigma1 = rotateRight(e, 6) ^ rotateRight(e, 11) ^ rotateRight(e, 25);
      const choose = (e & f) ^ (~e & g);
      const t1 = h + sigma1 + choose + sha256RoundConstants[i]! + words[i]!;
      const sigma0 = rotateRight(a, 2) ^ rotateRight(a, 13) ^ rotateRight(a, 22);
      const majority = (a & b) ^ (a & c) ^ (b & c);
      h = g;
      g = f;
      f = e;
      e = (d + t1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + sigma0 + majority) >>> 0;
    }
    const block = [a, b, c, d, e, f, g, h];
    for (let i = 0; i < state.length; i++) state[i] = (state[i]! + block[i]!) >>> 0;
  }
  return state.map((word) => word.toString(16).padStart(8, "0")).join("");
}
