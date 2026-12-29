import { TrimmedNonEmptyString } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { BotConnectionKind } from "./botConnections.ts";

const shortText = (max: number) => TrimmedNonEmptyString.check(Schema.isMaxLength(max));
const longText = (max: number) => Schema.String.check(Schema.isMaxLength(max));

export const BotConnectorDriverId = Schema.Literals([
  "slack",
  "discord",
  "telegram",
  "github",
  "linear",
  "jira",
  "notion",
  "google",
  "custom-http",
  "custom-mcp",
]);
export type BotConnectorDriverId = typeof BotConnectorDriverId.Type;

export const BotConnectorAuthMode = Schema.Literals(["token", "oauth", "basic", "api-key", "none"]);
export type BotConnectorAuthMode = typeof BotConnectorAuthMode.Type;

export const BotConnectorCredentialSlot = Schema.Struct({
  slot: shortText(64),
  label: shortText(120),
  required: Schema.Boolean,
  secret: Schema.Boolean,
  description: longText(500),
});
export type BotConnectorCredentialSlot = typeof BotConnectorCredentialSlot.Type;

export const BotConnectorCatalogEntry = Schema.Struct({
  id: BotConnectorDriverId,
  name: shortText(120),
  description: longText(2000),
  kind: BotConnectionKind,
  authModes: Schema.Array(BotConnectorAuthMode),
  supportsInbound: Schema.Boolean,
  supportsOutbound: Schema.Boolean,
  supportsToolDiscovery: Schema.Boolean,
  credentialSlots: Schema.Array(BotConnectorCredentialSlot),
  defaultOperations: Schema.Array(shortText(160)),
  docsSlug: shortText(128),
});
export type BotConnectorCatalogEntry = typeof BotConnectorCatalogEntry.Type;

export const SlackConnectionConfig = Schema.Struct({
  workspaceId: shortText(128),
  workspaceName: Schema.optional(shortText(128)),
  defaultChannelId: Schema.optional(shortText(128)),
  allowedChannelIds: Schema.Array(shortText(128)).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  allowDirectMessages: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  botUserId: Schema.optional(shortText(128)),
});
export type SlackConnectionConfig = typeof SlackConnectionConfig.Type;

export const DiscordConnectionConfig = Schema.Struct({
  guildId: Schema.optional(shortText(128)),
  guildName: Schema.optional(shortText(128)),
  defaultChannelId: Schema.optional(shortText(128)),
  allowedChannelIds: Schema.Array(shortText(128)).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  allowDirectMessages: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  botUserId: Schema.optional(shortText(128)),
});
export type DiscordConnectionConfig = typeof DiscordConnectionConfig.Type;

export const TelegramConnectionConfig = Schema.Struct({
  botUsername: Schema.optional(shortText(128)),
  defaultChatId: Schema.optional(shortText(128)),
  allowedChatIds: Schema.Array(shortText(128)).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  allowGroups: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
});
export type TelegramConnectionConfig = typeof TelegramConnectionConfig.Type;

export const GitHubConnectionConfig = Schema.Struct({
  owner: Schema.optional(shortText(128)),
  allowedRepositories: Schema.Array(shortText(200)).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  defaultRepository: Schema.optional(shortText(200)),
  apiBaseUrl: Schema.optional(shortText(2048)),
});
export type GitHubConnectionConfig = typeof GitHubConnectionConfig.Type;

export const LinearConnectionConfig = Schema.Struct({
  workspaceId: Schema.optional(shortText(128)),
  workspaceSlug: Schema.optional(shortText(128)),
  teamIds: Schema.Array(shortText(128)).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  defaultTeamId: Schema.optional(shortText(128)),
  apiBaseUrl: Schema.optional(shortText(2048)),
});
export type LinearConnectionConfig = typeof LinearConnectionConfig.Type;

export const JiraConnectionConfig = Schema.Struct({
  siteUrl: shortText(2048),
  email: Schema.optional(shortText(256)),
  projectKeys: Schema.Array(shortText(128)).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  defaultProjectKey: Schema.optional(shortText(128)),
  apiVersion: Schema.optional(Schema.Literals(["2", "3"])),
});
export type JiraConnectionConfig = typeof JiraConnectionConfig.Type;

export const NotionConnectionConfig = Schema.Struct({
  workspaceId: Schema.optional(shortText(128)),
  workspaceName: Schema.optional(shortText(128)),
  databaseIds: Schema.Array(shortText(128)).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  defaultDatabaseId: Schema.optional(shortText(128)),
  apiVersion: Schema.optional(shortText(32)),
});
export type NotionConnectionConfig = typeof NotionConnectionConfig.Type;

export const GoogleConnectionConfig = Schema.Struct({
  accountEmail: Schema.optional(shortText(256)),
  scopes: Schema.Array(shortText(128)).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  defaultCalendarId: Schema.optional(shortText(256)),
  defaultDriveFolderId: Schema.optional(shortText(256)),
});
export type GoogleConnectionConfig = typeof GoogleConnectionConfig.Type;

export const CustomHttpAuthType = Schema.Literals(["none", "bearer", "api-key", "basic", "oauth"]);
export type CustomHttpAuthType = typeof CustomHttpAuthType.Type;

export const CustomHttpMethod = Schema.Literals(["GET", "POST", "PUT", "PATCH", "DELETE"]);
export type CustomHttpMethod = typeof CustomHttpMethod.Type;

export const CustomHttpQueryParam = Schema.Struct({
  name: shortText(128),
  required: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  description: longText(500).pipe(Schema.withDecodingDefault(Effect.succeed(""))),
});
export type CustomHttpQueryParam = typeof CustomHttpQueryParam.Type;

export const CustomHttpOperation = Schema.Struct({
  name: shortText(160),
  description: longText(2000).pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  method: CustomHttpMethod,
  pathTemplate: shortText(1024),
  readOnly: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  queryParams: Schema.optional(Schema.Array(CustomHttpQueryParam)),
  bodySchema: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
});
export type CustomHttpOperation = typeof CustomHttpOperation.Type;

export const CustomHttpConnectionConfig = Schema.Struct({
  baseUrl: shortText(2048),
  allowPrivateNetwork: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  authType: CustomHttpAuthType,
  apiKeyHeader: Schema.optional(shortText(128)),
  defaultHeaders: Schema.Record(Schema.String, Schema.String).pipe(
    Schema.withDecodingDefault(Effect.succeed({})),
  ),
  operations: Schema.Array(CustomHttpOperation).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
});
export type CustomHttpConnectionConfig = typeof CustomHttpConnectionConfig.Type;

export const CustomMcpTransport = Schema.Literals(["stdio", "http", "sse"]);
export type CustomMcpTransport = typeof CustomMcpTransport.Type;

export const CustomMcpConnectionConfig = Schema.Struct({
  transport: CustomMcpTransport,
  url: Schema.optional(shortText(2048)),
  command: Schema.optional(shortText(512)),
  args: Schema.optional(Schema.Array(shortText(512))),
  cwd: Schema.optional(shortText(1024)),
  envKeys: Schema.optional(Schema.Array(shortText(128))),
  headerKeys: Schema.optional(Schema.Array(shortText(128))),
  allowPrivateNetwork: Schema.optional(Schema.Boolean),
  commandApproved: Schema.optional(Schema.Boolean),
  commandApprovalDigest: Schema.optional(shortText(128)),
});
export type CustomMcpConnectionConfig = typeof CustomMcpConnectionConfig.Type;

export const BotConnectorConfigSchema = Schema.Union([
  SlackConnectionConfig,
  DiscordConnectionConfig,
  TelegramConnectionConfig,
  GitHubConnectionConfig,
  LinearConnectionConfig,
  JiraConnectionConfig,
  NotionConnectionConfig,
  GoogleConnectionConfig,
  CustomHttpConnectionConfig,
  CustomMcpConnectionConfig,
]);
export type BotConnectorConfigSchema = typeof BotConnectorConfigSchema.Type;

const webhookSecret: BotConnectorCredentialSlot = {
  slot: "webhook-secret",
  label: "Webhook secret",
  required: false,
  secret: true,
  description: "Verifies requests from this app when incoming events are enabled.",
};

export const BOT_CONNECTOR_CATALOG: ReadonlyArray<BotConnectorCatalogEntry> = [
  {
    id: "slack",
    name: "Slack",
    description: "Read and send messages in Slack workspaces as a dedicated bot.",
    kind: "app",
    authModes: ["token", "oauth"],
    supportsInbound: true,
    supportsOutbound: true,
    supportsToolDiscovery: false,
    credentialSlots: [
      {
        slot: "bot-token",
        label: "Bot token",
        required: true,
        secret: true,
        description: "Slack bot token (xoxb-...) used for Web API calls.",
      },
      {
        slot: "signing-secret",
        label: "Signing secret",
        required: true,
        secret: true,
        description: "Verifies inbound Slack event and interaction requests.",
      },
      {
        slot: "app-token",
        label: "App-level token",
        required: false,
        secret: true,
        description: "Optional app token (xapp-...) for Socket Mode connections.",
      },
    ],
    defaultOperations: [
      "slack.list_channels",
      "slack.read_messages",
      "slack.read_thread",
      "slack.search_messages",
      "slack.send_message",
      "slack.reply_thread",
      "slack.add_reaction",
    ],
    docsSlug: "slack",
  },
  {
    id: "discord",
    name: "Discord",
    description: "Run a dedicated Discord bot in selected servers and channels.",
    kind: "app",
    authModes: ["token"],
    supportsInbound: true,
    supportsOutbound: true,
    supportsToolDiscovery: false,
    credentialSlots: [
      {
        slot: "bot-token",
        label: "Bot token",
        required: true,
        secret: true,
        description: "Discord bot token from the developer portal.",
      },
      {
        slot: "public-key",
        label: "Public key",
        required: false,
        secret: false,
        description: "Application public key used to verify interaction requests.",
      },
    ],
    defaultOperations: [
      "discord.list_channels",
      "discord.read_messages",
      "discord.send_message",
      "discord.reply_message",
    ],
    docsSlug: "discord",
  },
  {
    id: "telegram",
    name: "Telegram",
    description: "Connect a Telegram bot to receive and send messages.",
    kind: "app",
    authModes: ["token"],
    supportsInbound: true,
    supportsOutbound: true,
    supportsToolDiscovery: false,
    credentialSlots: [
      {
        slot: "bot-token",
        label: "Bot token",
        required: true,
        secret: true,
        description: "Token issued by BotFather for this bot.",
      },
      {
        slot: "webhook-secret",
        label: "Webhook secret",
        required: false,
        secret: true,
        description: "Optional secret token checked on inbound webhook requests.",
      },
    ],
    defaultOperations: [
      "telegram.get_me",
      "telegram.get_updates",
      "telegram.send_message",
      "telegram.reply_message",
    ],
    docsSlug: "telegram",
  },
  {
    id: "github",
    name: "GitHub",
    description:
      "Work with issues, pull requests and repositories through a dedicated GitHub connection.",
    kind: "app",
    authModes: ["token", "oauth"],
    supportsInbound: true,
    supportsOutbound: true,
    supportsToolDiscovery: true,
    credentialSlots: [
      {
        slot: "token",
        label: "Access token",
        required: true,
        secret: true,
        description:
          "Personal access token or OAuth token authorized for the selected repositories.",
      },
      webhookSecret,
    ],
    defaultOperations: [
      "github.list_issues",
      "github.get_issue",
      "github.create_issue",
      "github.comment_issue",
      "github.list_pull_requests",
      "github.list_repositories",
      "github.create_pull_request",
      "github.search_issues",
    ],
    docsSlug: "github",
  },
  {
    id: "linear",
    name: "Linear",
    description: "Manage Linear issues and projects from a bot with its own API key.",
    kind: "app",
    authModes: ["token", "oauth"],
    supportsInbound: true,
    supportsOutbound: true,
    supportsToolDiscovery: true,
    credentialSlots: [
      {
        slot: "api-key",
        label: "API key",
        required: true,
        secret: true,
        description: "Linear API key or OAuth access token.",
      },
      webhookSecret,
    ],
    defaultOperations: [
      "linear.search_issues",
      "linear.get_issue",
      "linear.create_issue",
      "linear.update_issue",
      "linear.comment_issue",
      "linear.list_projects",
    ],
    docsSlug: "linear",
  },
  {
    id: "jira",
    name: "Jira",
    description: "Read and update Jira issues on a configured Atlassian site.",
    kind: "app",
    authModes: ["token", "basic", "oauth"],
    supportsInbound: true,
    supportsOutbound: true,
    supportsToolDiscovery: false,
    credentialSlots: [
      {
        slot: "email",
        label: "Account email",
        required: true,
        secret: false,
        description: "Atlassian account email paired with the API token for basic auth.",
      },
      {
        slot: "api-token",
        label: "API token",
        required: true,
        secret: true,
        description: "Atlassian API token.",
      },
      webhookSecret,
    ],
    defaultOperations: [
      "jira.search_issues",
      "jira.get_issue",
      "jira.create_issue",
      "jira.comment_issue",
      "jira.update_issue",
    ],
    docsSlug: "jira",
  },
  {
    id: "notion",
    name: "Notion",
    description: "Search and edit Notion pages and databases through a dedicated integration.",
    kind: "app",
    authModes: ["token", "oauth"],
    supportsInbound: false,
    supportsOutbound: true,
    supportsToolDiscovery: true,
    credentialSlots: [
      {
        slot: "api-token",
        label: "Integration token",
        required: true,
        secret: true,
        description: "Notion internal integration token or OAuth access token.",
      },
    ],
    defaultOperations: [
      "notion.search",
      "notion.get_page",
      "notion.create_page",
      "notion.update_page",
      "notion.append_blocks",
      "notion.query_database",
    ],
    docsSlug: "notion",
  },
  {
    id: "google",
    name: "Google",
    description: "Use a dedicated Google OAuth connection for Gmail, Calendar and Drive.",
    kind: "app",
    authModes: ["oauth"],
    supportsInbound: false,
    supportsOutbound: true,
    supportsToolDiscovery: true,
    credentialSlots: [
      {
        slot: "oauth-token",
        label: "OAuth token",
        required: true,
        secret: true,
        description: "OAuth credentials granted to the bot's Google account.",
      },
    ],
    defaultOperations: [
      "google.gmail_list_messages",
      "google.gmail_get_message",
      "google.gmail_send_message",
      "google.calendar_list_events",
      "google.calendar_create_event",
      "google.drive_search_files",
      "google.drive_create_file",
    ],
    docsSlug: "google",
  },
  {
    id: "custom-http",
    name: "Custom HTTP",
    description: "Call an arbitrary HTTP API with a declared list of operations.",
    kind: "http",
    authModes: CustomHttpAuthType.literals.map((auth) => (auth === "bearer" ? "token" : auth)),
    supportsInbound: false,
    supportsOutbound: true,
    supportsToolDiscovery: false,
    credentialSlots: [
      {
        slot: "bearer-token",
        label: "Bearer token",
        required: false,
        secret: true,
        description: "Token sent as an Authorization: Bearer header.",
      },
      {
        slot: "api-key",
        label: "API key",
        required: false,
        secret: true,
        description: "Key sent in the header configured as apiKeyHeader.",
      },
      {
        slot: "username",
        label: "Username",
        required: false,
        secret: false,
        description: "Username for HTTP basic authentication.",
      },
      {
        slot: "password",
        label: "Password",
        required: false,
        secret: true,
        description: "Password for HTTP basic authentication.",
      },
      {
        slot: "oauth-token",
        label: "OAuth token",
        required: false,
        secret: true,
        description: "OAuth access token for APIs configured with authType oauth.",
      },
    ],
    defaultOperations: ["request"],
    docsSlug: "custom-http",
  },
  {
    id: "custom-mcp",
    name: "Custom MCP",
    description: "Connect a dedicated MCP server over stdio, HTTP or SSE.",
    kind: "mcp",
    authModes: ["none", "token", "oauth", "api-key"],
    supportsInbound: false,
    supportsOutbound: true,
    supportsToolDiscovery: true,
    credentialSlots: [
      {
        slot: "token",
        label: "Token",
        required: false,
        secret: true,
        description: "Bearer token sent to a remote MCP server.",
      },
      {
        slot: "api-key",
        label: "API key",
        required: false,
        secret: true,
        description: "API key sent as a header to a remote MCP server.",
      },
      {
        slot: "oauth-token",
        label: "OAuth token",
        required: false,
        secret: true,
        description: "OAuth access token for a remote MCP server.",
      },
    ],
    defaultOperations: ["tools.list", "tools.call"],
    docsSlug: "custom-mcp",
  },
];
