import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import {
  BOT_CONNECTION_MODES,
  botConnectionDriver,
  defaultBotConnectionPermissions,
  isStrictIsolationSupported,
} from "@t3tools/tasks-client/botConnections";
import {
  isUnknownMethodError,
  type BotConnectionsRpcClient,
  type TasksWebRpcClient,
} from "@t3tools/tasks-client/rpc";
import {
  type BotConnectionAgentStatus,
  type BotConnectionAvailability,
  type BotConnectionMode,
  type BotConnectionStatus,
  type BotConnectionSummary,
  type BotLinkableServerSummary,
  type BotMcpLink,
  type TaskAgentId,
} from "@t3tools/tasks-contracts/v1";
import { useGT } from "gt-react";
import { AlertTriangleIcon, InfoIcon, PlusIcon, RefreshCwIcon, Trash2Icon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { SettingsSection } from "../../../../../apps/web/src/components/settings/settingsLayout.tsx";
import {
  Alert,
  AlertDescription,
  AlertTitle,
} from "../../../../../apps/web/src/components/ui/alert.tsx";
import { Badge } from "../../../../../apps/web/src/components/ui/badge.tsx";
import { Button } from "../../../../../apps/web/src/components/ui/button.tsx";
import { Radio, RadioGroup } from "../../../../../apps/web/src/components/ui/radio-group.tsx";
import { Switch } from "../../../../../apps/web/src/components/ui/switch.tsx";
import { toastManager } from "../../../../../apps/web/src/components/ui/toast.tsx";
import { useClientSettings } from "../../../../../apps/web/src/hooks/useSettings.ts";
import { useStableCallback } from "../../../../../apps/web/src/hooks/useStableCallback.ts";
import { cn } from "../../../../../apps/web/src/lib/utils.ts";
import { formatDateTimeTimestamp } from "../../../../../apps/web/src/timestampFormat.ts";
import { readTasksWebClient } from "../../environmentApi.ts";
import { ConnectionActivity } from "./ConnectionActivity.tsx";
import { ConnectionBindings } from "./ConnectionBindings.tsx";
import { ConnectionCatalog, ConnectorIcon, connectorName } from "./ConnectionCatalog.tsx";
import {
  ConnectionEditor,
  isRevisionConflict,
  removeConnection,
  type EditorTarget,
} from "./ConnectionEditor.tsx";

type ClientOverride = BotConnectionsRpcClient | Pick<TasksWebRpcClient, "botConnections">;

interface BotScope {
  readonly agentId: TaskAgentId;
  readonly projectId: ProjectId | null;
  readonly providerInstanceId: string | null;
  readonly providerDriverKind?: string | null;
  readonly canManage: boolean;
}

type SectionProps = BotScope &
  (
    | {
        readonly environmentId: EnvironmentId;
        readonly client?: ClientOverride;
      }
    | {
        readonly environmentId?: EnvironmentId;
        readonly client: ClientOverride;
      }
  );

export function BotConnectionsSection({ environmentId, client: override, ...scope }: SectionProps) {
  const client = override
    ? "botConnections" in override
      ? override.botConnections
      : override
    : environmentId && readTasksWebClient(environmentId).botConnections;
  if (!client) return null;
  return (
    <ConnectionAccess
      key={JSON.stringify([environmentId, scope.agentId, scope.projectId, scope.canManage])}
      {...scope}
      environmentId={environmentId ?? null}
      client={client}
    />
  );
}

interface ConnectionScope extends BotScope {
  readonly client: BotConnectionsRpcClient;
  readonly environmentId: EnvironmentId | null;
}

function ConnectionAccess({ client, ...scope }: ConnectionScope) {
  const gt = useGT();
  const [probe, setProbe] = useState<{
    readonly client: BotConnectionsRpcClient;
    readonly result: BotConnectionAvailability | "unsupported" | "failed";
  } | null>(null);
  const [retry, setRetry] = useState(0);
  const recheck = useStableCallback(() => setRetry((count) => count + 1));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- The environment can predate the optional Bot Connections RPC namespace. Probe before opening its stream.
  useEffect(() => {
    let current = true;
    void client.availability({}).then(
      (result) => {
        if (current) setProbe({ client, result });
      },
      (cause: unknown) => {
        if (current)
          setProbe({ client, result: isUnknownMethodError(cause) ? "unsupported" : "failed" });
      },
    );
    return () => {
      current = false;
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- A manual retry repeats the capability probe.
  }, [client, retry]);
  const result = probe && probe.client === client ? probe.result : null;
  if (result && typeof result !== "string" && result.available) {
    return (
      <Connections
        key={result.canManage ? "manage" : "view"}
        {...scope}
        client={client}
        availability={result}
        onRecheck={recheck}
      />
    );
  }
  return (
    <SettingsSection title={gt`Apps & MCP`}>
      <div className="flex items-center justify-between gap-2 px-3 py-3 text-sm text-muted-foreground sm:px-4">
        {result === "failed" ? (
          <span role="alert">{gt`Couldn’t check whether this environment supports bot connections.`}</span>
        ) : !result ? (
          <span role="status">{gt`Checking connection support…`}</span>
        ) : (
          gt`Bot connections are unavailable on this server. Update Puku on this environment to use Apps & MCP.`
        )}
        {result && (
          <Button size="xs" variant="outline" onClick={recheck}>
            {result === "failed" ? gt`Retry` : gt`Refresh`}
          </Button>
        )}
      </div>
    </SettingsSection>
  );
}

function Connections({
  agentId,
  projectId,
  providerInstanceId,
  providerDriverKind,
  client,
  canManage,
  availability,
  environmentId,
  onRecheck,
}: ConnectionScope & {
  readonly availability: BotConnectionAvailability;
  readonly onRecheck: () => void;
}) {
  const gt = useGT();
  const [status, setStatus] = useState<BotConnectionAgentStatus | null>(null);
  const [failed, setFailed] = useState(false);
  const [updatesPaused, setUpdatesPaused] = useState(false);
  const [busy, setBusy] = useState(false);
  const [dialog, setDialog] = useState<EditorTarget | "catalog" | null>(null);
  const [activityRevision, setActivityRevision] = useState(0);
  const [serverRevision, setServerRevision] = useState(0);
  const revision = useRef(0);
  const editable = canManage && availability.canManage;
  const disabled = !editable || busy || failed;
  const strict =
    providerInstanceId !== null &&
    isStrictIsolationSupported(
      providerDriverKind ?? providerInstanceId,
      availability.strictIsolationSupportedProviders,
    );

  const refresh = useStableCallback(async () => {
    const current = ++revision.current;
    try {
      const next = await client.status({ agentId });
      if (current !== revision.current) return;
      setStatus(next);
      setFailed(false);
    } catch {
      if (current === revision.current) setFailed(true);
    }
  });
  const changed = () => {
    void refresh();
    setActivityRevision((value) => value + 1);
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Follow this bot's changes from the environment, including approvals decided on other devices.
  useEffect(() => {
    void refresh();
    const unsubscribe = client.subscribe(
      (event) => {
        setUpdatesPaused(false);
        if (event.kind === "sync") onRecheck();
        if (event.agentId !== null && event.agentId !== agentId) return;
        if (event.kind !== "delivery" && event.kind !== "outbox") void refresh();
        if (event.kind === "link" || event.agentId === null)
          setServerRevision((value) => value + 1);
        setActivityRevision((value) => value + 1);
      },
      () => setUpdatesPaused(true),
    );
    return () => {
      revision.current++;
      unsubscribe();
    };
  }, [agentId, client, refresh, onRecheck]);

  const run = async (send: () => Promise<unknown>, message: string, conflictMessage?: string) => {
    if (disabled) return;
    setBusy(true);
    try {
      await send();
    } catch (cause) {
      toastManager.add({
        type: "error",
        title: conflictMessage && isRevisionConflict(cause) ? conflictMessage : message,
      });
    }
    await refresh();
    setActivityRevision((value) => value + 1);
    setBusy(false);
  };
  const configure = (
    connection: BotConnectionSummary,
    section: EditorTarget["section"] = "general",
  ) => {
    const driver = botConnectionDriver(connection.driver);
    if (!disabled && driver) setDialog({ connection, section, driver });
  };
  const test = (connection: BotConnectionSummary) =>
    void run(
      async () => {
        const { ok, errorCode } = await client.test({ id: connection.id });
        toastManager.add({
          type: ok ? "success" : "error",
          title: ok
            ? gt`Connected to ${{ name: connection.name }}`
            : gt`Couldn’t connect to ${{ name: connection.name }}`,
          ...(errorCode ? { description: errorCode } : {}),
        });
      },
      gt`Couldn’t test the connection.`,
    );
  const mcp = botConnectionDriver("custom-mcp");
  const groups = [
    {
      title: gt`Connected Apps`,
      connectLabel: gt`Connect an app`,
      entries: status?.connections.filter((item) => item.kind === "app" || item.kind === "http"),
      empty: gt`Connect an app or HTTP API with an account just for this bot.`,
      add: () => setDialog("catalog"),
    },
    {
      title: gt`MCP Servers`,
      connectLabel: gt`Connect an MCP server`,
      entries: status?.connections.filter((item) => item.kind === "mcp"),
      empty: gt`Give this bot tools from its own MCP server.`,
      add: () => setDialog(mcp ? { driver: mcp, connection: null, section: "general" } : "catalog"),
    },
  ];

  return (
    <SettingsSection
      title={gt`Apps & MCP`}
      headerAction={
        <Button
          variant="ghost-muted"
          size="icon-xs"
          aria-label={gt`Refresh bot connections`}
          onClick={() => {
            onRecheck();
            changed();
            setServerRevision((value) => value + 1);
          }}
        >
          <RefreshCwIcon />
        </Button>
      }
    >
      {failed && (
        <p role="alert" className="px-3 py-3 text-sm text-destructive sm:px-4">
          {gt`Couldn’t load the latest connections. Refresh to try again.`}
        </p>
      )}
      {!failed && updatesPaused && (
        <p role="status" className="px-3 py-3 text-xs text-muted-foreground sm:px-4">
          {gt`Live updates are paused. Refresh to see the latest connections.`}
        </p>
      )}
      {!status && !failed && (
        <p
          role="status"
          className="px-3 py-3 text-sm text-muted-foreground sm:px-4"
        >{gt`Loading connections…`}</p>
      )}
      {status && (
        <>
          <div className="grid gap-3 px-3 py-3 sm:px-4">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-sm font-medium">{gt`Access policy`}</h3>
              {!editable && <Badge variant="secondary">{gt`View only`}</Badge>}
            </div>
            <AccessPolicy
              mode={status.policy.mode}
              strict={strict}
              disabled={disabled}
              onChange={(mode) => {
                if (
                  mode === status.policy.mode ||
                  (!strict && BOT_CONNECTION_MODES[mode].requiresStrictIsolation)
                )
                  return;
                void run(
                  () =>
                    client.setPolicy({ agentId, mode, expectedRevision: status.policy.revision }),
                  gt`Couldn’t change the access policy.`,
                  gt`The access policy changed elsewhere. Reload the latest settings and try again.`,
                );
              }}
            />
            {status.policy.mode === "selected" && (
              <WorkspaceServers
                agentId={agentId}
                projectId={projectId}
                links={status.links}
                revision={serverRevision}
                client={client}
                disabled={disabled}
                strict={strict}
                canManage={editable}
                run={run}
              />
            )}
            <p className="flex gap-2 text-xs leading-relaxed text-muted-foreground">
              <InfoIcon aria-hidden className="mt-0.5 size-3.5 shrink-0" />
              {gt`Puku limits which tools the bot can use inside the app. A provider with Full access can still run commands and read files as your OS user. Use a separate environment for OS-level isolation.`}
            </p>
          </div>
          {groups.map(({ title, connectLabel, entries, empty, add }) => (
            <section key={title} aria-label={title} className="space-y-2 px-3 py-3 sm:px-4">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-sm font-medium">{title}</h3>
                <Button
                  aria-label={connectLabel}
                  variant="ghost-muted"
                  size="xs"
                  disabled={disabled}
                  onClick={add}
                >
                  <PlusIcon />
                  {gt`Connect`}
                </Button>
              </div>
              {entries?.length ? (
                <ul className="divide-y divide-border/60">
                  {entries.map((connection) => (
                    <ConnectionRow
                      key={connection.id}
                      connection={connection}
                      disabled={disabled}
                      onToggle={(enabled) =>
                        void run(
                          () => client.setEnabled({ id: connection.id, enabled }),
                          gt`Couldn’t update the connection.`,
                        )
                      }
                      onTest={() => test(connection)}
                      onConfigure={() => configure(connection)}
                      onRemove={() =>
                        void run(
                          () => removeConnection(client, connection, gt),
                          gt`Couldn’t remove the connection.`,
                        )
                      }
                    />
                  ))}
                </ul>
              ) : (
                <p className="text-xs text-muted-foreground">{empty}</p>
              )}
            </section>
          ))}
          <section className="space-y-2 px-3 py-3 sm:px-4">
            <h3 className="text-sm font-medium">{gt`Incoming Events`}</h3>
            <ConnectionBindings
              bindings={status.bindings}
              connections={status.connections.filter(
                (connection) => botConnectionDriver(connection.driver)?.supportsInbound,
              )}
              disabled={disabled}
              onConfigure={(connection) => configure(connection, "events")}
            />
          </section>
          <ConnectionActivity
            client={client}
            agentId={agentId}
            connections={status.connections}
            revision={activityRevision}
            disabled={disabled}
          />
          {editable && dialog === "catalog" && (
            <ConnectionCatalog
              onClose={() => setDialog(null)}
              onChoose={(driver) => setDialog({ driver, connection: null, section: "general" })}
            />
          )}
          {editable && dialog && dialog !== "catalog" && (
            <ConnectionEditor
              key={dialog.driver.id}
              agentId={agentId}
              projectId={projectId}
              target={dialog}
              client={client}
              latest={status.connections.find((item) => item.id === dialog.connection?.id) ?? null}
              bindings={status.bindings}
              environmentId={environmentId}
              webhookBaseUrl={availability.webhookBaseUrl}
              oauthCallbackBaseUrl={availability.oauthCallbackBaseUrl}
              onChanged={changed}
              onSaved={(connection, section, signingIn) => {
                changed();
                setDialog((current) =>
                  current !== dialog
                    ? current
                    : dialog.connection && !signingIn
                      ? null
                      : { ...dialog, connection, section },
                );
              }}
              onClose={() => setDialog((current) => (current === dialog ? null : current))}
            />
          )}
        </>
      )}
    </SettingsSection>
  );
}

function AccessPolicy({
  mode,
  strict,
  disabled,
  onChange,
}: {
  readonly mode: BotConnectionMode;
  readonly strict: boolean;
  readonly disabled: boolean;
  readonly onChange: (mode: BotConnectionMode) => void;
}) {
  const gt = useGT();
  const choices: readonly [BotConnectionMode, string, string][] = [
    [
      "dedicated",
      gt`Dedicated only`,
      gt`Only this bot's enabled connections and permitted Puku tools. Workspace MCP servers are hidden.`,
    ],
    [
      "selected",
      gt`Dedicated + selected workspace servers`,
      gt`This bot's connections plus explicitly linked workspace MCP servers.`,
    ],
    [
      "inherit",
      gt`Use existing workspace settings`,
      gt`Existing environment & project MCP settings plus this bot's dedicated connections.`,
    ],
  ];
  return (
    <>
      {!strict && (
        <Alert size="compact" variant="warning">
          <AlertTriangleIcon />
          <AlertTitle>{gt`This provider can’t guarantee strict MCP isolation.`}</AlertTitle>
          <AlertDescription>
            {mode === "inherit"
              ? gt`The bot uses workspace settings. Choose a provider that can hide its own MCP servers to use a dedicated policy.`
              : gt`The saved policy is unchanged. Choose a compatible provider or explicitly select Use existing workspace settings to let this bot use workspace servers.`}
          </AlertDescription>
        </Alert>
      )}
      <RadioGroup
        aria-label={gt`Access policy`}
        value={mode}
        disabled={disabled}
        onValueChange={(next) => {
          const choice = choices.find(([key]) => key === next);
          if (choice) onChange(choice[0]);
        }}
      >
        <div className="grid gap-2 sm:grid-cols-3">
          {choices.map(([value, title, description]) => (
            <label
              key={value}
              className={cn(
                "flex min-w-0 items-start gap-2 rounded-lg border p-3",
                mode === value ? "border-primary/50 bg-primary/5" : "border-border/70",
                disabled || (!strict && BOT_CONNECTION_MODES[value].requiresStrictIsolation)
                  ? "cursor-default"
                  : "cursor-pointer hover:bg-accent/50",
              )}
            >
              <Radio
                value={value}
                disabled={!strict && BOT_CONNECTION_MODES[value].requiresStrictIsolation}
              />
              <span className="grid min-w-0 gap-1">
                <span className="text-sm leading-4 font-medium wrap-anywhere">{title}</span>
                <span className="text-xs leading-relaxed text-muted-foreground">{description}</span>
              </span>
            </label>
          ))}
        </div>
      </RadioGroup>
    </>
  );
}

function ConnectionRow({
  connection,
  disabled,
  onTest,
  onConfigure,
  onRemove,
  onToggle,
}: {
  readonly connection: BotConnectionSummary;
  readonly disabled: boolean;
  readonly onTest: () => void;
  readonly onConfigure: () => void;
  readonly onRemove: () => void;
  readonly onToggle: (enabled: boolean) => void;
}) {
  const gt = useGT();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const driver = botConnectionDriver(connection.driver);
  const { name, lastCheckedAt, lastErrorCode } = connection;
  const labels: Record<BotConnectionStatus, string> = {
    connected: gt`Connected`,
    "needs-auth": gt`Needs sign-in`,
    disabled: gt`Disabled`,
    error: gt`Error`,
    unchecked: gt`Unchecked`,
  };
  const status = connection.enabled ? connection.status : "disabled";
  const variant =
    status === "connected"
      ? "success"
      : status === "needs-auth"
        ? "warning"
        : status === "error"
          ? "error"
          : "secondary";
  return (
    <li className="flex flex-wrap items-center justify-between gap-2 py-2 first:pt-0 last:pb-0">
      <div className="flex min-w-0 flex-1 basis-52 items-center gap-2.5">
        {driver && <ConnectorIcon driver={driver.id} />}
        <div className="grid min-w-0 gap-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-medium wrap-anywhere">{name}</span>
            <Badge variant={variant}>{labels[status]}</Badge>
          </div>
          <div className="flex flex-wrap gap-x-2 gap-y-1 text-xs text-muted-foreground">
            <span>{driver ? connectorName(driver, gt) : connection.driver}</span>
            {lastCheckedAt && (
              <time
                dateTime={lastCheckedAt}
              >{gt`Checked ${{ time: formatDateTimeTimestamp(lastCheckedAt, timestampFormat) }}`}</time>
            )}
            {lastErrorCode && (
              <code className="text-destructive wrap-anywhere">{lastErrorCode}</code>
            )}
          </div>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Switch
          checked={connection.enabled}
          aria-label={gt`Enable ${{ name }}`}
          disabled={disabled}
          onCheckedChange={onToggle}
        />
        <Button
          size="xs"
          variant="outline"
          aria-label={gt`Test ${{ name }}`}
          disabled={disabled}
          onClick={onTest}
        >{gt`Test`}</Button>
        <Button
          size="xs"
          variant="outline"
          aria-label={gt`Configure ${{ name }}`}
          disabled={disabled || !driver}
          onClick={onConfigure}
        >{gt`Configure`}</Button>
        <Button
          size="icon-xs"
          variant="ghost-destructive"
          aria-label={gt`Remove ${{ name }}`}
          disabled={disabled}
          onClick={onRemove}
        >
          <Trash2Icon />
        </Button>
      </div>
    </li>
  );
}

function serverKey(server: BotLinkableServerSummary | BotMcpLink) {
  return JSON.stringify([
    server.sourceScope,
    server.sourceProjectId,
    server.serverName.toLowerCase(),
  ]);
}

function WorkspaceServers({
  client,
  strict,
  agentId,
  projectId,
  links,
  disabled,
  canManage,
  revision,
  run,
}: {
  readonly client: BotConnectionsRpcClient;
  readonly strict: boolean;
  readonly agentId: TaskAgentId;
  readonly projectId: ProjectId | null;
  readonly links: readonly BotMcpLink[];
  readonly disabled: boolean;
  readonly canManage: boolean;
  readonly revision: number;
  readonly run: (send: () => Promise<unknown>, message: string) => Promise<void>;
}) {
  const gt = useGT();
  const [servers, setServers] = useState<readonly BotLinkableServerSummary[] | null>(null);
  const [failed, setFailed] = useState(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- The workspace owns each live digest. Refetch it while the bot's link picker is mounted.
  useEffect(() => {
    if (!canManage) return;
    let active = true;
    void client.listLinkableServers({ agentId, ...(projectId ? { projectId } : {}) }).then(
      (next) => {
        if (active) {
          setServers(next);
          setFailed(false);
        }
      },
      () => {
        if (active) setFailed(true);
      },
    );
    return () => {
      active = false;
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- A manual refresh or link event rechecks the approved digests.
  }, [agentId, canManage, client, projectId, revision]);

  const available = new Map(servers?.map((server) => [serverKey(server), server]));
  const linked = new Map(links.map((link) => [serverKey(link), link]));
  const keys = [...new Set([...linked.keys(), ...available.keys()])];
  const linkServer = (server: BotLinkableServerSummary, link: BotMcpLink | undefined) =>
    void run(
      () =>
        client.linkServer({
          agentId,
          sourceScope: server.sourceScope,
          sourceProjectId: server.sourceProjectId,
          serverName: server.serverName,
          approvedConfigDigest: server.configDigest,
          enabled: true,
          expectedRevision: link?.revision ?? 0,
          permissions: link?.permissions ?? defaultBotConnectionPermissions("mcp"),
        }),
      gt`Couldn’t link this server. Refresh and review its current configuration.`,
    );
  return (
    <div className="space-y-2">
      <h4 className="text-sm font-medium">
        {canManage ? gt`Linkable Workspace MCP Servers` : gt`Linked workspace MCP servers`}
      </h4>
      {failed ? (
        <p
          role="alert"
          className="text-xs text-destructive"
        >{gt`Couldn’t verify the workspace server list. Refresh to try again.`}</p>
      ) : canManage && !servers ? (
        <p
          role="status"
          className="text-xs text-muted-foreground"
        >{gt`Loading workspace servers…`}</p>
      ) : (
        keys.length === 0 && (
          <p className="text-xs text-muted-foreground">{gt`No workspace MCP servers to show.`}</p>
        )
      )}
      <ul className="divide-y divide-border/60">
        {keys.map((key) => {
          const server = available.get(key);
          const link = linked.get(key);
          const source = server ?? link;
          if (!source) return null;
          const changed = Boolean(
            server && link && server.configDigest !== link.approvedConfigDigest,
          );
          const unavailable = canManage && servers && !failed && !server;
          return (
            <li key={key} className="flex flex-wrap items-center justify-between gap-2 py-2">
              <div className="min-w-0 flex-1 basis-52 space-y-1">
                <div className="flex flex-wrap items-center gap-2 text-sm">
                  <span className="font-medium wrap-anywhere">{source.serverName}</span>
                  {changed ? (
                    <Badge variant="warning">{gt`Configuration changed`}</Badge>
                  ) : unavailable ? (
                    <Badge variant="warning">{gt`Unavailable`}</Badge>
                  ) : server?.enabled === false || link?.enabled === false ? (
                    <Badge variant="secondary">{gt`Disabled`}</Badge>
                  ) : link ? (
                    <Badge variant="success">{gt`Linked`}</Badge>
                  ) : null}
                </div>
                <div className="flex flex-wrap gap-2 text-xs text-muted-foreground">
                  <span>{source.sourceScope === "project" ? gt`Project` : gt`Environment`}</span>
                  {server && <code>{server.transport}</code>}
                </div>
                {server && (
                  <details
                    key={server.configDigest}
                    open={changed}
                    className="space-y-1 text-xs text-muted-foreground"
                  >
                    <summary className="cursor-pointer">{gt`Configuration digest`}</summary>
                    {changed && link && (
                      <>
                        <p>{gt`Access is paused. Review the changed server in workspace settings before approving the new digest.`}</p>
                        <p>
                          {gt`Previously approved`}{" "}
                          <code className="select-all wrap-anywhere">
                            {link.approvedConfigDigest}
                          </code>
                        </p>
                      </>
                    )}
                    <p>
                      {gt`Current`}{" "}
                      <code className="select-all wrap-anywhere">{server.configDigest}</code>
                    </p>
                  </details>
                )}
              </div>
              <div className="flex flex-wrap gap-2" role="group" aria-label={source.serverName}>
                {server && (!link?.enabled || changed) && (
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={disabled || !strict || failed || !server.enabled}
                    onClick={() => linkServer(server, link)}
                  >
                    {changed ? gt`Re-approve digest` : gt`Link`}
                  </Button>
                )}
                {link && (
                  <Button
                    variant="ghost-muted"
                    size="xs"
                    disabled={disabled}
                    onClick={() =>
                      void run(
                        () => client.unlinkServer({ id: link.id }),
                        gt`Couldn’t unlink this server.`,
                      )
                    }
                  >
                    {gt`Unlink`}
                  </Button>
                )}
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
