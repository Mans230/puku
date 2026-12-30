import { useIsFocused, useNavigation } from "@react-navigation/native";
import {
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
  EnvironmentId,
} from "@t3tools/contracts";
import { isBotArchived } from "@t3tools/tasks-client/bots/bots";
import { botConnectionHealth } from "@t3tools/tasks-client/botConnections";
import { isUnknownMethodError, type BotConnectionsRpcClient } from "@t3tools/tasks-client/rpc";
import {
  TaskAgentId,
  type Bot,
  type BotConnectionActivity,
  type BotConnectionAgentStatus,
  type BotConnectionAvailability,
  type BotConnectionMode,
  type BotConnectionSummary,
} from "@t3tools/tasks-contracts/v1";
import { n, part, plural, useGT } from "gt-react-native";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { AppState, Keyboard, Pressable, View } from "react-native";

import { AppText as Text } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { Chip } from "../../../components/ui/Chip";
import * as Dialog from "../../../components/ui/Dialog";
import { FitSheet } from "../../../components/ui/FitSheet";
import { ListSection } from "../../../components/ui/ListSection";
import { SheetHeader } from "../../../components/ui/SheetHeader";
import type { SheetHeaderProps } from "../../../components/ui/SheetHeader.types";
import { UpIcon } from "../../../components/up-icons/UpIcon";
import { useHardwareBack } from "../../../lib/backHandler";
import {
  readEnvironmentScope,
  useEnvironmentScope,
  useEnvironmentScopeDenied,
} from "../../../state/session";
import { useWorkspaceEnvironments } from "../../../state/workspace";
import { useComposerBots } from "../botsData";
import { readTasksClient } from "../../tasks/tasksRpc";

export type BotConnectionsParams = {
  readonly environmentId: string;
  readonly agentId: string;
  readonly name: string;
  readonly projectId: string;
};

type ViewKind = "card" | "overview" | "editor" | "bindings" | "activity";
type Change = (isCurrent: () => boolean) => Promise<unknown>;
type Snapshot = {
  readonly availability: BotConnectionAvailability;
  readonly status: BotConnectionAgentStatus;
  readonly activity: BotConnectionActivity;
};

export type ConnectionSession = Snapshot & {
  readonly environmentId: EnvironmentId;
  readonly api: BotConnectionsRpcClient;
  readonly canManage: boolean;
  readonly busy: boolean;
  readonly change: (action: Change) => Promise<void>;
  readonly refresh: () => Promise<void>;
};

export function pendingWriteApprovals(activity: BotConnectionActivity) {
  return (
    activity.pendingApprovals ??
    activity.outbox.filter((item) => item.status === "awaiting-approval")
  );
}

export function connectionErrorCode(cause: unknown) {
  return typeof cause === "object" && cause && "code" in cause ? cause.code : null;
}

async function loadSnapshot(
  api: ConnectionSession["api"],
  agentId: TaskAgentId,
  view: ViewKind,
  permitted: boolean,
): Promise<Snapshot | null> {
  const availability = await api.availability({});
  if (!availability.available) return null;
  const [status, activity] = await Promise.all([
    api.status({ agentId }),
    view === "editor" || view === "bindings"
      ? { deliveries: [], outbox: [], audit: [] }
      : api.activity({ agentId, limit: 200 }),
  ]);
  return {
    availability: { ...availability, canManage: permitted && availability.canManage },
    status,
    activity,
  };
}

function useConnections(params: BotConnectionsParams, view: ViewKind) {
  const gt = useGT();
  const navigation = useNavigation();
  const focused = useIsFocused();
  const environmentId = EnvironmentId.make(params.environmentId);
  const agentId = TaskAgentId.make(params.agentId);
  const environment = useWorkspaceEnvironments().find(
    (item) => item.environmentId === environmentId,
  );
  const online = environment?.connectionState === "connected";
  const canRead = useEnvironmentScope(online ? environmentId : null, AuthOrchestrationReadScope);
  const denied = useEnvironmentScopeDenied(
    online ? environmentId : null,
    AuthOrchestrationReadScope,
  );
  const permitted = useEnvironmentScope(online ? environmentId : null, AuthProvidersManageScope);
  const api = readTasksClient(environmentId).botConnections;
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [failure, setFailure] = useState<"unsupported" | "error" | null>(null);
  const [busy, setBusy] = useState(false);
  const writing = useRef(false);
  const management = useRef<symbol | null>(null);
  const request = useRef(0);
  const active = focused && online && canRead;
  const refresh = useCallback(() => {
    if (!active || !navigation.isFocused()) return Promise.resolve();
    const current = ++request.current;
    return loadSnapshot(api, agentId, view, permitted).then(
      (next) => {
        if (current !== request.current) return;
        setSnapshot(next);
        setFailure(next ? null : "unsupported");
      },
      (cause: unknown) => {
        if (current === request.current)
          setFailure(isUnknownMethodError(cause) ? "unsupported" : "error");
      },
    );
  }, [active, agentId, api, navigation, permitted, view]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Recheck the computer's capabilities on focus, reconnect and permission changes.
  useEffect(() => {
    if (!active) return;
    void refresh();
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") void refresh();
    });
    return () => {
      request.current++;
      subscription.remove();
    };
  }, [active, refresh]);

  const live = active && snapshot !== null && !failure;
  const bot = useComposerBots(environmentId).find((item) => item.agent.id === agentId);
  const canManage =
    live &&
    permitted &&
    snapshot.availability.canManage &&
    bot !== undefined &&
    !isBotArchived(bot);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Only the visible sheet follows this bot's changes from the environment stream.
  useEffect(() => {
    if (!live) return;
    management.current = canManage ? Symbol() : null;
    const unsubscribe = api.subscribe((event) => {
      if (writing.current || (event.agentId !== null && event.agentId !== agentId)) return;
      if (event.kind === "delivery" && view !== "activity") return;
      if (event.kind === "outbox" && (view === "editor" || view === "bindings")) return;
      void refresh();
    });
    return () => {
      management.current = null;
      unsubscribe();
    };
  }, [agentId, api, canManage, live, refresh, view]);

  const change = async (action: Change) => {
    // A previous environment's RPC can finish after this route is reused for another bot.
    const session = management.current;
    const isCurrent = () =>
      session !== null &&
      session === management.current &&
      navigation.isFocused() &&
      readEnvironmentScope(environmentId, AuthOrchestrationReadScope) &&
      readEnvironmentScope(environmentId, AuthProvidersManageScope);
    if (!canManage || writing.current || !isCurrent()) return;
    writing.current = true;
    request.current++;
    setBusy(true);
    Keyboard.dismiss();
    try {
      await action(isCurrent);
    } catch (cause) {
      // RPC errors can contain the submitted credential or authorization URL.
      const code = connectionErrorCode(cause);
      if (isCurrent()) {
        Dialog.alert(
          gt`Couldn't update this connection`,
          typeof code === "string" && /^[\w-]{1,128}$/.test(code)
            ? gt`Check the settings and try again. Error code: ${{ code }}.`
            : gt`Check the settings and try again.`,
        );
      }
    }
    if (isCurrent()) await refresh();
    writing.current = false;
    setBusy(false);
  };

  const message = !online
    ? gt`Computer offline`
    : denied
      ? gt`This device doesn’t have permission to view connections on this computer.`
      : failure === "unsupported"
        ? gt`Unavailable on this server`
        : failure === "error"
          ? gt`Couldn't load connections.`
          : null;
  const session: ConnectionSession | null =
    snapshot && online && canRead && failure !== "unsupported"
      ? { ...snapshot, api, environmentId, refresh, canManage, busy, change }
      : null;
  return {
    session,
    focused,
    busy,
    notice:
      message || !snapshot || !canRead ? (
        <View className="gap-2 px-4 py-3">
          <Text className="text-sm text-foreground-muted">
            {message ?? gt`Loading connections…`}
          </Text>
          {online && canRead && failure === "error" ? (
            <Button size="compact" label={gt`Retry`} onPress={() => void refresh()} />
          ) : null}
        </View>
      ) : null,
  };
}

export function ConnectionFrame(props: {
  readonly title: string;
  readonly subtitle: string;
  readonly busy: boolean;
  readonly confirm?: SheetHeaderProps["confirm"];
  readonly refresh?: () => Promise<void>;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  useHardwareBack(props.busy, () => true);
  return (
    <FitSheet
      avoidsKeyboard
      keyboardShouldPersistTaps="handled"
      contentContainerClassName="gap-5 px-4 pt-3"
      header={
        <SheetHeader
          title={props.title}
          subtitle={props.subtitle}
          onClose={() => navigation.goBack()}
          dismissDisabled={props.busy}
          confirm={props.confirm}
          actions={
            props.refresh
              ? [
                  {
                    icon: "arrow.clockwise",
                    accessibilityLabel: gt`Refresh`,
                    onPress: () => void props.refresh?.(),
                    disabled: props.busy,
                  },
                ]
              : []
          }
        />
      }
    >
      {props.children}
    </FitSheet>
  );
}

export function ConnectionSheet(props: {
  readonly params: BotConnectionsParams;
  readonly view: Exclude<ViewKind, "card">;
  readonly title: string;
  readonly children: (session: ConnectionSession) => ReactNode;
}) {
  const gt = useGT();
  const { session, focused, busy, notice } = useConnections(props.params, props.view);
  // A fresh frame resets the picker's scroll position and puts Save in the editor's header.
  if (props.view === "editor" && session?.canManage) return props.children(session);
  return (
    <ConnectionFrame
      title={props.title}
      subtitle={props.params.name}
      busy={busy}
      refresh={session?.refresh}
    >
      {notice}
      {session && focused && !session.canManage && !notice ? (
        <Text className="text-sm text-foreground-muted">
          {gt`This device can view connections. Managing them requires permission on this computer.`}
        </Text>
      ) : null}
      {session && props.view !== "editor" ? props.children(session) : null}
    </ConnectionFrame>
  );
}

export function usePolicyLabels(): Record<BotConnectionMode, string> {
  const gt = useGT();
  return { dedicated: gt`Dedicated`, selected: gt`Selected`, inherit: gt`Inherit` };
}

export function ConnectionStatus({ connection }: { readonly connection: BotConnectionSummary }) {
  const gt = useGT();
  const { status, needsAttention: problem } = botConnectionHealth(connection);
  const labels = {
    unchecked: gt`Unchecked`,
    connected: gt`Connected`,
    disabled: gt`Disabled`,
    "needs-auth": gt`Sign in again`,
    error: gt`Error`,
  };
  return (
    <View className="flex-row items-center gap-1.5">
      <UpIcon
        name={problem ? "alert-circle" : status === "connected" ? "circle-check" : "circle-dashed"}
        size={16}
        tintColorClassName={
          problem
            ? "accent-warning-foreground"
            : status === "connected"
              ? "accent-adaptive-emerald-700-300"
              : "accent-icon-muted"
        }
      />
      <Text className="shrink text-sm text-foreground-muted">
        {labels[status]}
        {problem && connection.lastErrorCode ? ` · ${connection.lastErrorCode}` : ""}
      </Text>
    </View>
  );
}

export function BotConnectionsCard(props: {
  readonly environmentId: EnvironmentId;
  readonly bot: Bot;
  readonly disabled: boolean;
}) {
  const params = {
    environmentId: String(props.environmentId),
    agentId: String(props.bot.agent.id),
    name: props.bot.agent.name,
    projectId: String(props.bot.projectId),
  };
  return (
    <Card
      key={JSON.stringify([params.environmentId, params.agentId])}
      params={params}
      disabled={props.disabled}
    />
  );
}

function Card({
  params,
  disabled,
}: {
  readonly params: BotConnectionsParams;
  readonly disabled: boolean;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const labels = usePolicyLabels();
  const { session, notice } = useConnections(params, "card");
  const connections = session?.status.connections ?? [];
  const health = connections.map(botConnectionHealth);
  const count = health.filter((item) => item.status === "connected").length;
  const attention = health.filter((item) => item.needsAttention).length;
  const pending = session ? pendingWriteApprovals(session.activity).length : 0;
  return (
    <ListSection title={gt`Apps & MCP`}>
      {notice ??
        (session ? (
          <Pressable
            accessibilityRole="button"
            accessibilityHint={gt`Manage apps and MCP servers`}
            disabled={disabled}
            onPress={() => {
              Keyboard.dismiss();
              navigation.navigate("BotConnections", params);
            }}
            className="min-h-16 flex-row items-center gap-3 px-4 py-3 active:bg-subtle disabled:opacity-45"
          >
            <View className="min-w-0 flex-1 gap-1.5">
              <View className="flex-row flex-wrap items-center gap-2">
                <Text className="text-base text-foreground">{gt`Access policy`}</Text>
                <Chip label={labels[session.status.policy.mode]} />
              </View>
              <Text className="text-sm text-foreground-muted">
                {connections.length
                  ? gt`${{ count }} of ${{ total: connections.length }} connected`
                  : gt`No connections yet`}
                {attention
                  ? gt` · ${plural({ count: attention }, { one: part`${n} needs attention`, other: part`${n} need attention` })}`
                  : null}
              </Text>
              {pending > 0 ? (
                <View className="self-start rounded-full bg-warning px-3 py-1">
                  <Text className="text-xs font-t3-medium text-warning-foreground">
                    {gt`${plural({ count: pending }, { one: part`${n} pending approval`, other: part`${n} pending approvals` })}`}
                  </Text>
                </View>
              ) : null}
            </View>
            <UpIcon name="chevron-right" size={18} tintColorClassName="accent-chevron" />
          </Pressable>
        ) : null)}
    </ListSection>
  );
}
