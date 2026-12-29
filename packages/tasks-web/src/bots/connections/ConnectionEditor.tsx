import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { isLocalLoopbackHost } from "@t3tools/shared/hostClassification";
import {
  defaultBotConnectionPermissions,
  validateBotConnectionForm,
  type BotConnectionFormIssue,
} from "@t3tools/tasks-client/botConnections";
import type { BotConnectionsRpcClient } from "@t3tools/tasks-client/rpc";
import type {
  BotConnectionBinding,
  BotConnectionOperationSchema,
  BotConnectionSummary,
  BotConnectorCatalogEntry,
  BotConnectorDriverId,
  TaskAgentId,
} from "@t3tools/tasks-contracts/v1";
import * as Equal from "effect/Equal";
import { useGT } from "gt-react";
import { Trash2Icon } from "lucide-react";
import { useRef, useState } from "react";

import { readProviderAuthCallbackMode } from "../../../../../apps/web/src/components/settings/providerSignInRouting.ts";
import {
  Alert,
  AlertAction,
  AlertDescription,
} from "../../../../../apps/web/src/components/ui/alert.tsx";
import { Button } from "../../../../../apps/web/src/components/ui/button.tsx";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../../../../../apps/web/src/components/ui/dialog.tsx";
import { Input } from "../../../../../apps/web/src/components/ui/input.tsx";
import { Switch } from "../../../../../apps/web/src/components/ui/switch.tsx";
import { ensureLocalApi } from "../../../../../apps/web/src/localApi.ts";
import { ConnectionBindings } from "./ConnectionBindings.tsx";
import { connectorName } from "./ConnectionCatalog.tsx";
import { ConnectionCredentials, type CredentialsHandle } from "./ConnectionCredentials.tsx";
import { ConnectionListField, ConnectionPermissions } from "./ConnectionPermissions.tsx";
import { ConnectionSelect, CustomHttpForm } from "./CustomHttpForm.tsx";
import { McpConnectionForm } from "./McpConnectionForm.tsx";
import { SlackConnectionForm, type ConnectorConfigFormProps } from "./SlackConnectionForm.tsx";

export type EditorSection = "general" | "credentials" | "permissions" | "events";

export function isRevisionConflict(cause: unknown) {
  const code = typeof cause === "object" && cause && "code" in cause ? cause.code : null;
  return typeof code === "string" && /conflict|revision/i.test(code);
}

function formError(
  issue: BotConnectionFormIssue,
  driver: BotConnectorDriverId,
  config: Readonly<Record<string, unknown>>,
  gt: ReturnType<typeof useGT>,
) {
  switch (issue) {
    case "invalid-name":
      return gt`Enter a connection name.`;
    case "invalid-permissions":
      return gt`Group IDs and operations can have up to 128 characters each. Destinations can have up to 256.`;
    case "invalid-driver":
      return gt`Choose a supported connector.`;
    case "approval-required":
      return gt`Review and approve the command before saving this MCP server.`;
    case "invalid-command":
      return gt`Check the command and its arguments.`;
    case "invalid-env-key":
      return gt`Check the environment variable names and enter their values in Credentials.`;
    case "invalid-header":
      return gt`Check for duplicate or reserved headers. Enter sensitive values in Credentials.`;
    case "invalid-operation":
      return gt`Check the operation names, paths and query parameters.`;
    case "invalid-endpoint":
      return driver === "jira"
        ? gt`Enter your Jira site URL, such as https://team.atlassian.net.`
        : gt`Enter a valid server URL without credentials, a query or a fragment.`;
    case "invalid-config":
      if (driver === "slack" && !String(config.workspaceId ?? "").trim())
        return gt`Enter the Slack workspace ID.`;
      if (driver === "custom-mcp" && config.transport === "stdio" && !config.command)
        return gt`Enter the command to run.`;
      if (driver === "jira" && !config.siteUrl)
        return gt`Enter your Jira site URL, such as https://team.atlassian.net.`;
      return gt`Check the required fields and the length of each entry in General.`;
  }
}

function DriverForm({
  driver,
  config,
  disabled = false,
  onChange,
}: ConnectorConfigFormProps & { readonly driver: BotConnectorDriverId }) {
  const gt = useGT();
  const props = { config, disabled, onChange };
  if (driver === "slack") return <SlackConnectionForm {...props} />;
  if (driver === "custom-http") return <CustomHttpForm {...props} />;
  if (driver === "custom-mcp") return <McpConnectionForm {...props} />;

  const field = (key: string, label: string, maxLength = 128, placeholder?: string) => (
    <label className="grid min-w-0 gap-1.5">
      <span className="font-medium">{label}</span>
      <Input
        autoComplete="off"
        spellCheck={false}
        maxLength={maxLength}
        inputMode={key.endsWith("Url") ? "url" : key === "accountEmail" ? "email" : "text"}
        required={key === "siteUrl"}
        disabled={disabled}
        placeholder={placeholder}
        value={typeof config[key] === "string" ? config[key] : ""}
        onChange={(event) => {
          const value = event.target.value;
          const next = { ...config };
          if (value.trim()) next[key] = value;
          else delete next[key];
          onChange(next);
        }}
      />
    </label>
  );
  const list = (key: string, label: string) => (
    <ConnectionListField
      label={label}
      values={
        Array.isArray(config[key])
          ? config[key].filter((value): value is string => typeof value === "string")
          : []
      }
      disabled={disabled}
      onChange={(values) => onChange({ ...config, [key]: values })}
    />
  );
  const toggle = (key: string, label: string) => (
    <label className="flex items-center justify-between gap-2">
      {label}
      <Switch
        disabled={disabled}
        checked={config[key] === true}
        onCheckedChange={(checked) => onChange({ ...config, [key]: checked })}
      />
    </label>
  );
  return (
    <div className="grid items-start gap-3 text-sm sm:grid-cols-2">
      {driver === "discord" && (
        <>
          {field("guildName", gt`Server name`)}
          {field("guildId", gt`Server ID`)}
          {field("defaultChannelId", gt`Default channel ID`)}
          {field("botUserId", gt`Bot user ID`)}
          {list("allowedChannelIds", gt`Allowed channel IDs`)}
          {toggle("allowDirectMessages", gt`Allow direct messages`)}
        </>
      )}
      {driver === "telegram" && (
        <>
          {field("botUsername", gt`Bot username`)}
          {field("defaultChatId", gt`Default chat ID`)}
          {list("allowedChatIds", gt`Allowed chat IDs`)}
          {toggle("allowGroups", gt`Allow group chats`)}
        </>
      )}
      {driver === "github" && (
        <>
          {field("owner", gt`Repository owner`)}
          {field("defaultRepository", gt`Default repository`, 200, "owner/repo")}
          {list("allowedRepositories", gt`Allowed repositories`)}
          {field("apiBaseUrl", gt`API base URL`, 2048, "https://api.github.com")}
        </>
      )}
      {driver === "linear" && (
        <>
          {field("workspaceId", gt`Workspace ID`)}
          {field("workspaceSlug", gt`Workspace slug`)}
          {field("defaultTeamId", gt`Default team ID`)}
          {list("teamIds", gt`Allowed team IDs`)}
          {field("apiBaseUrl", gt`API base URL`, 2048, "https://api.linear.app")}
        </>
      )}
      {driver === "jira" && (
        <>
          {field("siteUrl", gt`Site URL`, 2048, "https://team.atlassian.net")}
          <ConnectionSelect
            label={gt`API version`}
            value={config.apiVersion === "2" ? "2" : "3"}
            choices={[
              ["2", "2"],
              ["3", "3"],
            ]}
            disabled={disabled}
            onChange={(apiVersion) => onChange({ ...config, apiVersion })}
          />
          {field("defaultProjectKey", gt`Default project key`)}
          {list("projectKeys", gt`Allowed project keys`)}
        </>
      )}
      {driver === "notion" && (
        <>
          {field("workspaceName", gt`Workspace name`)}
          {field("workspaceId", gt`Workspace ID`)}
          {field("defaultDatabaseId", gt`Default database ID`)}
          {list("databaseIds", gt`Allowed database IDs`)}
          {field("apiVersion", gt`API version`, 32)}
        </>
      )}
      {driver === "google" && (
        <>
          {field("accountEmail", gt`Account email`, 256)}
          {list("scopes", gt`OAuth scopes`)}
          {field("defaultCalendarId", gt`Default calendar ID`, 256)}
          {field("defaultDriveFolderId", gt`Default Drive folder ID`, 256)}
        </>
      )}
    </div>
  );
}

export async function removeConnection(
  client: BotConnectionsRpcClient,
  connection: BotConnectionSummary,
  gt: ReturnType<typeof useGT>,
) {
  const confirmed = await ensureLocalApi().dialogs.confirm(
    gt`Remove ${{ name: connection.name }}? This deletes the bot’s saved credentials and webhooks for this connection.`,
    { variant: "destructive" },
  );
  if (confirmed) await client.remove({ id: connection.id });
  return confirmed;
}

export interface EditorTarget {
  readonly driver: BotConnectorCatalogEntry;
  readonly connection: BotConnectionSummary | null;
  readonly section: EditorSection;
}

type ConnectionFields = Pick<BotConnectionSummary, "name" | "enabled" | "config" | "permissions">;

function oauthCallbackUrl(base: string | null | undefined, driver: BotConnectorDriverId) {
  if (!base || !URL.canParse(base)) return null;
  const url = new URL(base);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/" ||
    (url.protocol !== "https:" && !(url.protocol === "http:" && isLocalLoopbackHost(url.hostname)))
  )
    return null;
  url.pathname = `/api/extensions/upcomputer.tasks/bot-oauth/${encodeURIComponent(driver)}/callback`;
  return url;
}

export function ConnectionEditor({
  target,
  agentId,
  projectId,
  client,
  bindings,
  environmentId,
  webhookBaseUrl,
  oauthCallbackBaseUrl,
  latest,
  onChanged,
  onSaved,
  onClose,
}: {
  readonly target: EditorTarget;
  readonly agentId: TaskAgentId;
  readonly projectId: ProjectId | null;
  readonly client: BotConnectionsRpcClient;
  readonly bindings: readonly BotConnectionBinding[];
  readonly environmentId: EnvironmentId | null;
  readonly webhookBaseUrl: string | null;
  readonly oauthCallbackBaseUrl: string | null | undefined;
  readonly latest: BotConnectionSummary | null;
  readonly onChanged: () => void;
  readonly onSaved: (
    connection: BotConnectionSummary,
    section: EditorSection,
    signingIn: boolean,
  ) => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const { driver } = target;
  const provider = connectorName(driver, gt);
  const credentials = useRef<CredentialsHandle>(null);
  const [section, setSection] = useState(target.section);
  // Follow live updates until the first edit, then pin the whole draft to its starting revision.
  const [draft, setDraft] = useState<{
    readonly base: BotConnectionSummary | null;
    readonly fields: ConnectionFields;
    readonly credentialsDirty: boolean;
  } | null>(null);
  const current =
    target.connection && latest && latest.revision >= target.connection.revision
      ? latest
      : target.connection;
  const connection = draft ? draft.base : current;
  const conflict = !!(connection && current && current.revision > connection.revision);
  const fields: ConnectionFields = draft?.fields ??
    connection ?? {
      name: provider,
      enabled: true,
      config:
        driver.kind === "mcp"
          ? { transport: "http" }
          : driver.kind === "http"
            ? { authType: "none" }
            : {},
      permissions: defaultBotConnectionPermissions(driver.kind, driver.defaultOperations),
    };
  const { name, enabled, config, permissions } = fields;
  const edit = (
    patch: Partial<ConnectionFields>,
    credentialsDirty = draft?.credentialsDirty ?? false,
  ) => {
    const next = { ...fields, ...patch };
    if (
      !credentialsDirty &&
      connection &&
      next.name === connection.name &&
      next.enabled === connection.enabled &&
      Equal.equals(next.config, connection.config) &&
      Equal.equals(next.permissions, connection.permissions)
    ) {
      setDraft(null);
      return;
    }
    setDraft({ base: connection, fields: next, credentialsDirty });
  };
  const callbackUrl = oauthCallbackUrl(oauthCallbackBaseUrl, driver.id);
  const [discovered, setDiscovered] = useState<{
    readonly revision: number;
    readonly tools: readonly BotConnectionOperationSchema[];
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [editingHook, setEditingHook] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const sections: readonly [EditorSection, string][] = [
    ["general", gt`General`],
    ["credentials", gt`Credentials`],
    ["permissions", gt`Permissions`],
    ["events", gt`Incoming events`],
  ];
  const operationNames =
    driver.kind === "http" && Array.isArray(config.operations)
      ? config.operations.flatMap((item) =>
          typeof item?.name === "string" && item.name ? [item.name] : [],
        )
      : driver.kind === "app"
        ? driver.defaultOperations
        : [];
  const close = () => {
    credentials.current?.clear();
    onClose();
  };
  const act = async <T,>(send: () => Promise<T>, fallback: string) => {
    if (busy || conflict) return;
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      return await send();
    } catch (cause) {
      if (isRevisionConflict(cause)) {
        setError(gt`This connection changed elsewhere. Reload the latest settings and try again.`);
        onChanged();
      } else setError(fallback);
    } finally {
      setBusy(false);
    }
  };
  const save = (scopes?: readonly string[]) =>
    act(
      async () => {
        const signingIn = scopes !== undefined;
        const remoteClient =
          signingIn && !!environmentId && readProviderAuthCallbackMode(environmentId) === "client";
        if (
          signingIn &&
          (!callbackUrl || (remoteClient && isLocalLoopbackHost(callbackUrl.hostname)))
        ) {
          setError(
            gt`Sign in on the computer running this environment or configure a reachable HTTPS callback URL.`,
          );
          return;
        }
        if (scopes?.some((scope) => scope.length > 128)) {
          setError(gt`Use up to 128 characters per OAuth scope.`);
          return;
        }
        const settings = {
          name: name.trim(),
          enabled,
          kind: driver.kind,
          driver: driver.id,
          config,
          permissions,
        };
        const issue = validateBotConnectionForm(settings);
        if (issue) {
          setSection(issue === "invalid-permissions" ? "permissions" : "general");
          setError(formError(issue, driver.id, config, gt));
          return;
        }
        if (
          (connection
            ? connection.permissions.operations.length > 0
            : driver.kind === "app" && driver.defaultOperations.length > 0) &&
          permissions.operations.length === 0 &&
          !(await ensureLocalApi().dialogs.confirm(
            gt`Allow all operations, including future tools? The write policy will still apply.`,
          ))
        )
          return;
        const result = credentials.current?.read(signingIn);
        if (!result) return;
        if ("error" in result) {
          setSection("credentials");
          setError(result.error);
          return;
        }
        let saved = connection;
        if (!saved || draft || result.writes.length > 0) {
          saved = await client.save({
            agentId,
            projectId: connection ? connection.projectId : projectId,
            ...(connection ? { id: connection.id, expectedRevision: connection.revision } : {}),
            ...settings,
            ...(result.writes.length ? { credentials: result.writes } : {}),
          });
          if (!credentials.current) return;
          // Non-Google scopes belong to the sign-in request and must survive a save or retry.
          credentials.current.clear({ keepScopes: true });
          setDraft(null);
          onSaved(saved, section, signingIn);
        } else if (!signingIn) {
          close();
        }
        if (signingIn && callbackUrl) {
          return client.startOAuth({
            id: saved.id,
            redirectUri: callbackUrl.href,
            remoteClient,
            ...(scopes.length ? { scopes } : {}),
          });
        }
      },
      scopes
        ? gt`Couldn’t start sign-in. Check the connection settings and OAuth credentials and try again.`
        : gt`Couldn’t save the connection. Check the settings and credentials and try again.`,
    );
  const test = () =>
    void act(
      async () => {
        if (!connection) return;
        const result = await client.test({ id: connection.id });
        if (result.ok) setNotice(gt`Connection test passed.`);
        else
          setError(
            result.errorCode
              ? gt`Test failed (${{ code: result.errorCode }}).`
              : gt`Connection test failed.`,
          );
        onChanged();
      },
      gt`Couldn’t test the saved connection.`,
    );
  const discover = () =>
    void act(
      async () => {
        if (!connection) return;
        const results = await client.discoverTools({ id: connection.id });
        setDiscovered({ revision: connection.revision, tools: results });
        setSection("permissions");
        setNotice(
          results.length
            ? gt`Review the discovered tools and save the ones this bot can use.`
            : gt`No tools found.`,
        );
      },
      gt`Couldn’t discover tools. Check the saved connection and try again.`,
    );
  const remove = () =>
    void act(
      async () => {
        if (connection && (await removeConnection(client, connection, gt))) {
          close();
          onChanged();
        }
      },
      gt`Couldn’t remove the connection.`,
    );
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogPopup className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>
            {connection ? gt`Configure ${{ name: connection.name }}` : gt`Connect ${{ provider }}`}
          </DialogTitle>
          <DialogDescription>
            {connection
              ? gt`Tests and tool discovery use saved settings.`
              : gt`Save this connection before testing or adding webhooks.`}
          </DialogDescription>
          <nav aria-label={gt`Connection settings`} className="flex flex-wrap gap-1">
            {sections.map(
              ([key, title]) =>
                (key !== "events" || driver.supportsInbound) && (
                  <Button
                    key={key}
                    size="sm"
                    variant={key === section ? "secondary" : "ghost-muted"}
                    aria-pressed={key === section}
                    disabled={(busy || editingHook) && key !== section}
                    onClick={() => setSection(key)}
                  >
                    {title}
                  </Button>
                ),
            )}
          </nav>
          {conflict && !busy && (
            <Alert variant="warning" size="compact">
              <AlertDescription>
                {gt`This connection changed elsewhere. Your edits are still here. Reload to discard them and review the latest settings before saving.`}
              </AlertDescription>
              <AlertAction>
                <Button
                  variant="outline"
                  size="xs"
                  disabled={editingHook}
                  onClick={() => {
                    credentials.current?.clear();
                    setDraft(null);
                    setError(null);
                    setNotice(null);
                  }}
                >
                  {gt`Reload`}
                </Button>
              </AlertAction>
            </Alert>
          )}
        </DialogHeader>
        <DialogPanel>
          <div className="text-sm">
            <div hidden={section !== "general"} className="space-y-4">
              <div className="flex flex-wrap items-end gap-3">
                <label className="grid min-w-0 flex-1 basis-52 gap-1.5">
                  <span className="font-medium">{gt`Connection name`}</span>
                  <Input
                    required
                    value={name}
                    disabled={busy}
                    maxLength={120}
                    onChange={(event) => edit({ name: event.target.value })}
                  />
                </label>
                <label className="flex min-h-8 items-center gap-2">
                  {gt`Enabled`}
                  <Switch
                    checked={enabled}
                    disabled={busy}
                    onCheckedChange={(enabled) => edit({ enabled })}
                  />
                </label>
              </div>
              <DriverForm
                key={connection?.revision}
                driver={driver.id}
                config={config}
                onChange={(next) => {
                  if (next.authType !== config.authType || next.transport !== config.transport) {
                    credentials.current?.clear();
                    edit({ config: next }, false);
                  } else edit({ config: next });
                }}
                disabled={busy}
              />
            </div>
            <div hidden={section !== "credentials"}>
              <ConnectionCredentials
                ref={credentials}
                driver={driver}
                connection={connection}
                config={config}
                client={client}
                callbackUrl={callbackUrl?.href ?? null}
                disabled={busy || conflict}
                active={section === "credentials"}
                onDirtyChange={(dirty) => {
                  if (dirty !== !!draft?.credentialsDirty) edit({}, dirty);
                }}
                onStart={save}
                onChanged={onChanged}
              />
            </div>
            <div hidden={section !== "permissions"}>
              <ConnectionPermissions
                key={connection?.revision}
                permissions={permissions}
                onChange={(permissions) => edit({ permissions })}
                operationNames={operationNames}
                tools={
                  discovered && discovered.revision === connection?.revision ? discovered.tools : []
                }
                supportsInbound={driver.supportsInbound}
                disabled={busy}
              />
            </div>
            {driver.supportsInbound && (
              <div hidden={section !== "events"}>
                {connection ? (
                  <ConnectionBindings
                    connection={connection}
                    client={client}
                    bindings={bindings}
                    environmentId={environmentId}
                    webhookBaseUrl={webhookBaseUrl}
                    disabled={busy}
                    onChanged={onChanged}
                    onEditingChange={setEditingHook}
                  />
                ) : (
                  <p className="text-muted-foreground">{gt`Save this connection to create a webhook.`}</p>
                )}
              </div>
            )}
          </div>
        </DialogPanel>
        {!conflict && (notice || error) && (
          <div className="px-6 pb-3 text-sm">
            {error ? (
              <p role="alert" className="text-destructive">
                {error}
              </p>
            ) : (
              <p role="status" className="text-muted-foreground">
                {notice}
              </p>
            )}
          </div>
        )}
        <DialogFooter>
          <div className="flex w-full flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap gap-2">
              <Button
                variant="outline"
                size="sm"
                disabled={busy || !connection || editingHook || conflict}
                onClick={test}
              >
                {gt`Test connection`}
              </Button>
              {driver.supportsToolDiscovery && (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={busy || !connection || editingHook || conflict}
                  onClick={discover}
                >
                  {gt`Discover tools`}
                </Button>
              )}
              {connection && (
                <Button
                  variant="ghost-destructive"
                  size="sm"
                  disabled={busy || editingHook || conflict}
                  onClick={remove}
                >
                  <Trash2Icon />
                  {gt`Delete`}
                </Button>
              )}
            </div>
            <div className="ms-auto flex gap-2">
              <Button variant="ghost" size="sm" onClick={close}>{gt`Cancel`}</Button>
              <Button
                size="sm"
                disabled={busy || editingHook || conflict}
                onClick={() => void save()}
              >
                {connection ? gt`Save` : gt`Save and continue`}
              </Button>
            </div>
          </div>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
