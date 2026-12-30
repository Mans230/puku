import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { ProjectId } from "@t3tools/contracts";
import {
  botConnectionDriver,
  defaultBotConnectionPermissions,
  isStrictIsolationSupported,
} from "@t3tools/tasks-client/botConnections";
import {
  type BotConnectionMode,
  type BotConnectionSummary,
  type BotConnectorCatalogEntry,
  type BotLinkableServerSummary,
  type BotMcpLink,
} from "@t3tools/tasks-contracts/v1";
import { useGT } from "gt-react-native";
import { useEffect, useState } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import * as Dialog from "../../../components/ui/Dialog";
import { ListChoiceRow } from "../../../components/ui/ListChoiceRow";
import { ListSection } from "../../../components/ui/ListSection";
import { NavigationRow } from "../../../components/ui/NavigationRow";
import { ThemedSwitch } from "../../../components/ui/ThemedSwitch";
import { UpIcon } from "../../../components/up-icons/UpIcon";
import { useEnvironmentServerConfig } from "../../../state/entities";
import { useBotSections } from "../botsData";
import {
  ConnectionSheet,
  ConnectionStatus,
  connectionErrorCode,
  pendingWriteApprovals,
  usePolicyLabels,
  type BotConnectionsParams,
  type ConnectionSession,
} from "./BotConnectionsCard";

export function BotConnectionsScreen({ route }: StaticScreenProps<BotConnectionsParams>) {
  const gt = useGT();
  const params = route.params;
  return (
    <ConnectionSheet
      key={JSON.stringify([params.environmentId, params.agentId])}
      params={params}
      view="overview"
      title={gt`Apps & MCP`}
    >
      {(session) => <Overview session={session} params={params} />}
    </ConnectionSheet>
  );
}

function Overview({
  session,
  params,
}: {
  readonly session: ConnectionSession;
  readonly params: BotConnectionsParams;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const { status, api, busy, canManage, change, environmentId } = session;
  const section = useBotSections([environmentId])[0];
  const bot =
    section?.state === "ready"
      ? section.bots.find((item) => item.agent.id === status.agentId)
      : undefined;
  const config = useEnvironmentServerConfig(environmentId);
  const instance = bot?.agent.config.modelSelection.instanceId;
  const provider = config?.providers.find((item) => item.instanceId === instance);
  const driver =
    provider?.driver ??
    (instance && config?.settings?.providerInstances[instance]?.driver) ??
    instance;
  const supported =
    driver &&
    isStrictIsolationSupported(instance, session.availability.strictIsolationSupportedProviders);
  const labels = usePolicyLabels();
  const descriptions = {
    dedicated: gt`Only this bot’s own apps and MCP servers.`,
    selected: gt`Also allow the workspace servers you link below.`,
    inherit: gt`Also use the workspace and provider’s usual MCP servers.`,
  };
  const mode = status.policy.mode;
  const disabled = !canManage || busy;
  const select = (next: BotConnectionMode) => {
    if (next === mode || disabled) return;
    const update = () =>
      void change(async (isCurrent) => {
        try {
          await api.setPolicy({
            agentId: status.agentId,
            mode: next,
            expectedRevision: status.policy.revision,
          });
        } catch (cause) {
          if (connectionErrorCode(cause) !== "CONFLICT") throw cause;
          if (isCurrent()) {
            Dialog.alert(
              gt`Access policy changed`,
              gt`Your change wasn’t saved. Refresh to review the latest policy, then try again.`,
            );
          }
        }
      });
    if (next === "inherit") {
      void Dialog.confirm({
        title: gt`Inherit workspace access?`,
        message: gt`This bot will be able to use the workspace and provider’s MCP servers on its next turn.`,
        confirmText: gt`Inherit`,
        onConfirm: update,
      });
    } else update();
  };
  const pending = pendingWriteApprovals(session.activity).length;
  const current = bot
    ? { ...params, name: bot.agent.name, projectId: String(bot.projectId) }
    : params;

  return (
    <>
      <ListSection
        title={gt`Access policy`}
        footer={
          bot?.agent.config.runtimeMode === "full-access"
            ? gt`Changes apply on the next turn. With Full access, the bot can still run commands and read files as your OS user.`
            : gt`Changes apply on the next turn.`
        }
      >
        {(["dedicated", "selected", "inherit"] as const).map((value, index) => (
          <ListChoiceRow
            key={value}
            label={labels[value]}
            description={descriptions[value]}
            selected={mode === value}
            disabled={disabled || (value !== "inherit" && !supported)}
            separated={index > 0}
            onPress={() => select(value)}
          />
        ))}
        {!supported ? (
          <View className="flex-row gap-2 bg-warning px-4 py-3">
            <UpIcon name="shield-alert" size={18} tintColorClassName="accent-warning-foreground" />
            <Text accessibilityRole="alert" className="flex-1 text-sm text-warning-foreground">
              {driver
                ? gt`${{ provider: provider?.displayName ?? driver }} doesn’t support strict isolation. Choose a supported provider in Model before using Dedicated or Selected.`
                : gt`Strict isolation couldn’t be verified for this bot’s provider. Check its model before using Dedicated or Selected.`}
            </Text>
          </View>
        ) : null}
      </ListSection>

      {(["apps", "mcp"] as const).map((kind) => {
        const connections = status.connections.filter(
          (connection) => (connection.kind === "mcp") === (kind === "mcp"),
        );
        return (
          <ListSection
            key={kind}
            title={kind === "apps" ? gt`Connected apps` : gt`Dedicated MCP servers`}
          >
            {connections.length ? (
              connections.map((connection) => (
                <ConnectionRow
                  key={connection.id}
                  connection={connection}
                  session={session}
                  params={current}
                />
              ))
            ) : (
              <Text className="px-4 py-4 text-sm text-foreground-muted">
                {kind === "apps" ? gt`No apps connected yet.` : gt`No dedicated servers yet.`}
              </Text>
            )}
          </ListSection>
        );
      })}
      {canManage ? (
        <Button
          tone="primary"
          fullWidth
          icon="plus"
          label={gt`Connect App or MCP`}
          disabled={busy}
          onPress={() => navigation.navigate("BotConnectionEditor", current)}
        />
      ) : null}

      {mode === "selected" ? (
        <WorkspaceServers session={session} projectId={current.projectId} />
      ) : null}
      <ListSection>
        <NavigationRow
          title={gt`Incoming Events`}
          subtitle={gt`Manage webhook URLs, filters and replies.`}
          leading={<UpIcon name="inbox" size={22} tintColorClassName="accent-icon" />}
          disabled={busy}
          onPress={() => navigation.navigate("BotConnectionBindings", current)}
        />
        <View className="ml-4 h-px bg-border-subtle" />
        <NavigationRow
          title={gt`Activity & Approvals`}
          subtitle={
            pending
              ? gt`Awaiting approval: ${{ count: pending }}`
              : gt`Review deliveries and the audit trail.`
          }
          leading={
            <UpIcon
              name={pending ? "shield-alert" : "clock"}
              size={22}
              tintColorClassName={pending ? "accent-warning-foreground" : "accent-icon"}
            />
          }
          disabled={busy}
          onPress={() => navigation.navigate("BotConnectionActivity", current)}
        />
      </ListSection>
    </>
  );
}

function ConnectionRow({
  connection,
  session,
  params,
}: {
  readonly connection: BotConnectionSummary;
  readonly session: ConnectionSession;
  readonly params: BotConnectionsParams;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const { canManage, busy, change, api } = session;
  const { id, name, enabled } = connection;
  const driver = botConnectionDriver(connection.driver)?.name ?? connection.driver;
  return (
    <View className="gap-1 border-b border-border-subtle px-4 py-2">
      <View className="flex-row items-center gap-3">
        <Pressable
          accessibilityRole="button"
          accessibilityHint={gt`Edit connection`}
          disabled={!canManage || busy}
          onPress={() =>
            navigation.navigate("BotConnectionEditor", { ...params, connectionId: String(id) })
          }
          className="min-h-12 min-w-0 flex-1 flex-row items-center gap-3 py-1 active:opacity-60"
        >
          <View className="min-w-0 flex-1 gap-0.5">
            <Text className="text-base font-t3-medium text-foreground">{name}</Text>
            {driver !== name ? (
              <Text className="text-sm text-foreground-muted">{driver}</Text>
            ) : null}
          </View>
          {canManage ? (
            <UpIcon name="chevron-right" size={18} tintColorClassName="accent-chevron" />
          ) : null}
        </Pressable>
        {canManage ? (
          <ThemedSwitch
            accessibilityLabel={gt`Enable ${{ name }}`}
            value={enabled}
            disabled={busy}
            onValueChange={(value) => void change(() => api.setEnabled({ id, enabled: value }))}
          />
        ) : null}
      </View>
      <View className="flex-row items-center justify-between gap-2">
        <View className="min-w-0 flex-1">
          <ConnectionStatus connection={connection} />
        </View>
        {canManage ? (
          <Button
            label={gt`Test`}
            accessibilityLabel={gt`Test ${{ name }}`}
            tone="text"
            size="compact"
            disabled={busy || !enabled}
            onPress={() =>
              void change(async (isCurrent) => {
                const result = await api.test({ id });
                if (isCurrent())
                  Dialog.alert(
                    name,
                    result.ok
                      ? gt`Connection successful.`
                      : (result.errorCode ?? gt`Connection failed.`),
                  );
              })
            }
          />
        ) : null}
      </View>
    </View>
  );
}

function matches(server: BotLinkableServerSummary, link: BotMcpLink) {
  return (
    server.serverName === link.serverName &&
    server.sourceScope === link.sourceScope &&
    server.sourceProjectId === link.sourceProjectId
  );
}

function WorkspaceServers({
  session,
  projectId,
}: {
  readonly session: ConnectionSession;
  readonly projectId: string;
}) {
  const gt = useGT();
  const { status, canManage, api, change, busy } = session;
  const [available, setAvailable] = useState<readonly BotLinkableServerSummary[] | "error" | null>(
    null,
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Resolve the current server digests whenever the bot's server links refresh.
  useEffect(() => {
    if (!canManage) return;
    let active = true;
    void api
      .listLinkableServers({ agentId: status.agentId, projectId: ProjectId.make(projectId) })
      .then(
        (items) => {
          if (active) setAvailable(items);
        },
        () => {
          if (active) setAvailable("error");
        },
      );
    return () => {
      active = false;
    };
  }, [canManage, api, projectId, status]);
  const servers = available && available !== "error" && canManage ? available : [];
  const remaining = servers.filter((server) => !status.links.some((link) => matches(server, link)));
  const linkServer = (server: BotLinkableServerSummary, existing?: BotMcpLink) => {
    void Dialog.confirm({
      title: gt`Link ${{ name: server.serverName }}?`,
      message: existing
        ? gt`Approve the current server configuration with this link’s existing permissions.`
        : gt`Allow this server in the bot’s chat. Writes require approval.`,
      confirmText: gt`Link server`,
      onConfirm: () =>
        void change(() =>
          api.linkServer({
            agentId: status.agentId,
            sourceScope: server.sourceScope,
            sourceProjectId: server.sourceProjectId,
            serverName: server.serverName,
            approvedConfigDigest: server.configDigest,
            permissions: existing?.permissions ?? defaultBotConnectionPermissions("mcp"),
            enabled: true,
            ...(existing ? { expectedRevision: existing.revision } : {}),
          }),
        ),
    });
  };
  const scope = (item: BotLinkableServerSummary | BotMcpLink) =>
    item.sourceScope === "project" ? gt`Project` : gt`Environment`;
  return (
    <ListSection
      title={gt`Workspace MCP servers`}
      footer={gt`If a server’s configuration changes, review and link it again.`}
    >
      {status.links.map((link) => {
        const source = servers.find((item) => matches(item, link));
        const changed = source && source.configDigest !== link.approvedConfigDigest;
        return (
          <View key={link.id} className="gap-1 border-b border-border-subtle px-4 py-3">
            <Text className="text-base font-t3-medium text-foreground">{link.serverName}</Text>
            <Text className="text-sm text-foreground-muted">
              {scope(link)}
              {" · "}
              {changed
                ? gt`Configuration changed`
                : !link.enabled || source?.enabled === false
                  ? gt`Disabled`
                  : canManage && !source && Array.isArray(available)
                    ? gt`Unavailable`
                    : gt`Linked`}
            </Text>
            {canManage ? (
              <View className="flex-row flex-wrap gap-2">
                {source?.enabled && (changed || !link.enabled) ? (
                  <Button
                    size="compact"
                    label={gt`Link again`}
                    disabled={busy}
                    onPress={() => linkServer(source, link)}
                  />
                ) : null}
                <Button
                  size="compact"
                  tone="text"
                  label={gt`Unlink`}
                  accessibilityHint={link.serverName}
                  disabled={busy}
                  onPress={() => void change(() => api.unlinkServer({ id: link.id }))}
                />
              </View>
            ) : null}
          </View>
        );
      })}
      {remaining.map((server) => (
        <View
          key={JSON.stringify([server.sourceScope, server.sourceProjectId, server.serverName])}
          className="flex-row items-center gap-2 border-b border-border-subtle px-4 py-3"
        >
          <View className="min-w-0 flex-1 gap-1">
            <Text className="text-base text-foreground">{server.serverName}</Text>
            <Text className="text-sm text-foreground-muted">
              {scope(server)}
              {" · "}
              {server.transport}
              {server.enabled ? null : gt` · Disabled`}
            </Text>
          </View>
          <Button
            size="compact"
            label={gt`Link`}
            accessibilityHint={server.serverName}
            disabled={busy || !server.enabled}
            onPress={() => linkServer(server)}
          />
        </View>
      ))}
      {canManage && available === "error" ? (
        <View className="gap-2 p-4">
          <Text className="text-sm text-danger-foreground">{gt`Couldn’t load workspace servers.`}</Text>
          <Button label={gt`Retry`} onPress={() => void session.refresh()} />
        </View>
      ) : !status.links.length && !remaining.length ? (
        <Text className="p-4 text-sm text-foreground-muted">
          {canManage && !available ? gt`Loading servers…` : gt`No workspace servers available.`}
        </Text>
      ) : null}
    </ListSection>
  );
}

/** Choose the driver inside the editor sheet so iOS never presents a sheet over a closing picker. */
export function ConnectorPicker({
  onPick,
  catalog,
}: {
  readonly onPick: (entry: BotConnectorCatalogEntry) => void;
  readonly catalog: readonly BotConnectorCatalogEntry[];
}) {
  const gt = useGT();
  return (
    <>
      {(["app", "custom"] as const).map((group) => (
        <ListSection key={group} title={group === "app" ? gt`Apps` : gt`Custom connections`}>
          {catalog
            .filter((entry) => (entry.kind === "app") === (group === "app"))
            .map((entry) => (
              <NavigationRow
                key={entry.id}
                title={entry.name}
                subtitle={entry.description}
                subtitleNumberOfLines={4}
                leading={
                  <UpIcon
                    name={
                      entry.kind === "mcp" ? "server" : entry.kind === "http" ? "globe" : "plug"
                    }
                    size={21}
                    tintColorClassName="accent-icon"
                  />
                }
                onPress={() => onPick(entry)}
              />
            ))}
        </ListSection>
      ))}
    </>
  );
}
