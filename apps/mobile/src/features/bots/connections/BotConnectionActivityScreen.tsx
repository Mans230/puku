import type { StaticScreenProps } from "@react-navigation/native";
import type { BotConnectionOutboxSummary } from "@t3tools/tasks-contracts/v1";
import { useGT } from "gt-react-native";
import { useState, type ReactNode } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import * as Dialog from "../../../components/ui/Dialog";
import { ListSection } from "../../../components/ui/ListSection";
import {
  ConnectionSheet,
  pendingWriteApprovals,
  type BotConnectionsParams,
  type ConnectionSession,
} from "./BotConnectionsCard";

export function BotConnectionActivityScreen({ route }: StaticScreenProps<BotConnectionsParams>) {
  const gt = useGT();
  const params = route.params;
  return (
    <ConnectionSheet
      key={JSON.stringify([params.environmentId, params.agentId])}
      params={params}
      view="activity"
      title={gt`Activity & Approvals`}
    >
      {(session) => <Activity session={session} />}
    </ConnectionSheet>
  );
}

function Activity({ session }: { readonly session: ConnectionSession }) {
  const gt = useGT();
  const { activity, status, canManage, busy, change, api } = session;
  const connections = new Map(status.connections.map((item) => [item.id, item]));
  const pending = pendingWriteApprovals(activity);
  const outbound = activity.outbox.filter(
    ({ status }) => status === "sent" || status === "failed" || status === "ambiguous",
  );
  const deliveryLabels = {
    received: gt`Received`,
    queued: gt`Queued`,
    running: gt`Running`,
    completed: gt`Completed`,
    failed: gt`Failed`,
    ignored: gt`Ignored`,
    "dead-letter": gt`Retries exhausted`,
  };
  const outcomes = {
    allowed: gt`Allowed`,
    denied: gt`Denied`,
    error: gt`Error`,
    queued: gt`Queued`,
    approved: gt`Approved`,
    rejected: gt`Rejected`,
  };
  const writeDetails = (item: BotConnectionOutboxSummary) => (
    <>
      <Text className="text-base font-t3-medium text-foreground">
        {connections.get(item.connectionId)?.name ?? gt`Unknown connection`}
      </Text>
      <Text selectable className="text-sm text-foreground">
        {item.operation}
      </Text>
      <Text selectable className="text-xs text-foreground-muted">
        {gt`Request ${{ id: item.id }}`}
      </Text>
      {item.originRunId ? (
        <Text selectable className="text-xs text-foreground-muted">
          {gt`Run ${{ id: item.originRunId }}`}
        </Text>
      ) : null}
      {item.externalResultId ? (
        <Text selectable className="text-xs text-foreground-muted">
          {gt`External ID ${{ id: item.externalResultId }}`}
        </Text>
      ) : null}
    </>
  );
  const decide = (item: BotConnectionOutboxSummary, approve: boolean) => {
    const name = connections.get(item.connectionId)?.name ?? gt`Unknown connection`;
    void Dialog.confirm({
      title: approve ? gt`Approve this write?` : gt`Reject this write?`,
      message: approve
        ? gt`${{ name }} can run ${{ operation: item.operation }} once. This can change data outside Puku.`
        : gt`Block ${{ operation: item.operation }} on ${{ name }}.`,
      confirmText: approve ? gt`Approve` : gt`Reject`,
      destructive: !approve,
      onConfirm: () =>
        void change(() =>
          approve ? api.approveAction({ id: item.id }) : api.rejectAction({ id: item.id }),
        ),
    });
  };

  return (
    <>
      <ActivitySection
        title={gt`Pending write approvals`}
        empty={gt`No writes waiting for approval.`}
        items={pending}
      >
        {(item) => (
          <>
            {writeDetails(item)}
            {canManage ? (
              <View className="mt-2 flex-row flex-wrap gap-2">
                <Button
                  label={gt`Approve`}
                  accessibilityHint={item.operation}
                  tone="primary"
                  disabled={busy}
                  onPress={() => decide(item, true)}
                />
                <Button
                  label={gt`Reject`}
                  accessibilityHint={item.operation}
                  disabled={busy}
                  onPress={() => decide(item, false)}
                />
              </View>
            ) : null}
          </>
        )}
      </ActivitySection>

      <ActivitySection
        title={gt`Recent outbound actions`}
        empty={gt`No recent write results.`}
        items={outbound}
      >
        {(item) => (
          <>
            {writeDetails(item)}
            {item.status === "ambiguous" ? (
              <View className="mt-1 gap-1 rounded-xl bg-warning p-3">
                <Text className="text-sm font-t3-medium text-warning-foreground">
                  {gt`Outcome unknown`}
                </Text>
                <Text className="text-sm text-warning-foreground">
                  {gt`This action may already have succeeded. Check the external app before retrying to avoid making the same change twice.`}
                </Text>
              </View>
            ) : item.status === "failed" ? (
              <Text className="text-sm text-danger-foreground">{gt`Failed`}</Text>
            ) : (
              <Text className="text-sm text-foreground">{gt`Sent`}</Text>
            )}
          </>
        )}
      </ActivitySection>

      <ActivitySection
        title={gt`Incoming deliveries`}
        empty={gt`No incoming events yet.`}
        items={activity.deliveries}
      >
        {(item) => {
          const failed = item.state === "failed" || item.state === "dead-letter";
          const connection = connections.get(item.connectionId);
          return (
            <>
              <Text className="text-base font-t3-medium text-foreground">
                {connection?.name ?? gt`Unknown connection`}
              </Text>
              <Text
                className={failed ? "text-sm text-danger-foreground" : "text-sm text-foreground"}
              >
                {deliveryLabels[item.state]}
                {item.errorCode ? ` · ${item.errorCode}` : ""}
              </Text>
              <Text selectable className="text-sm text-foreground-muted">
                {item.externalEventId}
              </Text>
              <Text className="text-xs text-foreground-muted">
                {new Date(item.receivedAt).toLocaleString()}
                {" · "}
                {gt`Attempts: ${{ count: item.attempts }}`}
              </Text>
              {item.nextAttemptAt ? (
                <Text className="text-xs text-foreground-muted">
                  {gt`Next attempt ${{ time: new Date(item.nextAttemptAt).toLocaleString() }}`}
                </Text>
              ) : null}
              {failed && canManage && !connection?.enabled ? (
                <Text className="text-sm text-foreground-muted">{gt`Enable this connection before retrying.`}</Text>
              ) : null}
              {failed && canManage ? (
                <Button
                  size="compact"
                  label={gt`Retry`}
                  accessibilityHint={item.externalEventId}
                  disabled={busy || !connection?.enabled}
                  onPress={() => void change(() => api.retryDelivery({ id: item.id }))}
                />
              ) : null}
            </>
          );
        }}
      </ActivitySection>

      <ActivitySection
        title={gt`Audit trail`}
        empty={gt`No recorded actions yet.`}
        items={activity.audit}
      >
        {(entry) => (
          <>
            <Text selectable className="text-base font-t3-medium text-foreground">
              {entry.action}
            </Text>
            <Text className="text-sm text-foreground">
              {entry.connectionId
                ? (connections.get(entry.connectionId)?.name ?? gt`Removed connection`)
                : gt`Bot`}
              {" · "}
              {outcomes[entry.outcome]}
            </Text>
            {entry.errorCode ? (
              <Text selectable className="text-sm text-danger-foreground">
                {entry.errorCode}
              </Text>
            ) : null}
            <Text className="text-xs text-foreground-muted">
              {new Date(entry.createdAt).toLocaleString()}
            </Text>
          </>
        )}
      </ActivitySection>
    </>
  );
}

function ActivitySection<Item extends { readonly id: string }>(props: {
  readonly title: string;
  readonly empty: string;
  readonly items: readonly Item[];
  readonly children: (item: Item) => ReactNode;
}) {
  const gt = useGT();
  const [shown, setShown] = useState(8);
  return (
    <ListSection title={props.title}>
      {!props.items.length ? (
        <Text className="p-4 text-sm text-foreground-muted">{props.empty}</Text>
      ) : null}
      {props.items.slice(0, shown).map((item) => (
        <View key={item.id} className="gap-1 border-b border-border-subtle px-4 py-3">
          {props.children(item)}
        </View>
      ))}
      {props.items.length > shown ? (
        <Button
          label={gt`Show more`}
          accessibilityHint={props.title}
          tone="text"
          fullWidth
          onPress={() => setShown(shown + 12)}
        />
      ) : null}
    </ListSection>
  );
}
