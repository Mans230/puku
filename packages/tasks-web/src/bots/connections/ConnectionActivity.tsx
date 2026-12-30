import type { BotConnectionsRpcClient } from "@t3tools/tasks-client/rpc";
import type {
  BotConnectionActivity,
  BotConnectionAuditOutcome,
  BotConnectionDeliveryState,
  BotConnectionSummary,
  TaskAgentId,
} from "@t3tools/tasks-contracts/v1";
import { useGT } from "gt-react";
import { RefreshCwIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { Badge } from "../../../../../apps/web/src/components/ui/badge.tsx";
import { Button } from "../../../../../apps/web/src/components/ui/button.tsx";
import { useClientSettings } from "../../../../../apps/web/src/hooks/useSettings.ts";
import { formatDateTimeTimestamp } from "../../../../../apps/web/src/timestampFormat.ts";

export function ConnectionActivity({
  client,
  agentId,
  connections,
  disabled,
  revision,
}: {
  readonly client: BotConnectionsRpcClient;
  readonly agentId: TaskAgentId;
  readonly connections: readonly BotConnectionSummary[];
  readonly disabled: boolean;
  readonly revision: number;
}) {
  const gt = useGT();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const [activity, setActivity] = useState<BotConnectionActivity | null>(null);
  const [failed, setFailed] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [loaded, setLoaded] = useState(0);
  const busy = sending || loaded !== refresh;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- The bot's stream signals that deliveries or approvals changed without carrying the new activity.
  useEffect(() => {
    let current = true;
    void client.activity({ agentId, limit: 30 }).then(
      (next) => {
        if (!current) return;
        setActivity(next);
        setFailed(false);
        setLoaded(refresh);
      },
      () => {
        if (current) {
          setFailed(true);
          setLoaded(refresh);
        }
      },
    );
    return () => {
      current = false;
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- A server change event or explicit refresh invalidates this bot's activity.
  }, [agentId, client, revision, refresh]);

  const locked = disabled || busy || failed;
  const act = async (send: () => Promise<unknown>, message: string) => {
    if (locked) return;
    setSending(true);
    setError(null);
    try {
      await send();
    } catch {
      setError(message);
    }
    setSending(false);
    setRefresh((old) => old + 1);
  };

  const approvals =
    activity?.pendingApprovals ??
    activity?.outbox.filter((action) => action.status === "awaiting-approval") ??
    [];
  const outbound = activity?.outbox.filter(
    ({ status }) => status === "sent" || status === "failed" || status === "ambiguous",
  );
  const names = new Map(connections.map((connection) => [connection.id, connection.name]));
  const states: Record<BotConnectionDeliveryState, string> = {
    received: gt`Received`,
    queued: gt`Queued`,
    running: gt`Running`,
    completed: gt`Completed`,
    ignored: gt`Ignored`,
    failed: gt`Failed`,
    "dead-letter": gt`Retries exhausted`,
  };
  const outcomes: Record<BotConnectionAuditOutcome, string> = {
    allowed: gt`Allowed`,
    denied: gt`Denied`,
    queued: gt`Queued`,
    approved: gt`Approved`,
    rejected: gt`Rejected`,
    error: gt`Error`,
  };
  return (
    <section className="grid gap-3 px-3 py-3 text-sm sm:px-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-medium">{gt`Activity & Pending Approvals`}</h3>
        <Button
          variant="ghost-muted"
          size="icon-xs"
          aria-label={gt`Refresh connection activity`}
          disabled={busy}
          onClick={() => {
            setError(null);
            setRefresh((old) => old + 1);
          }}
        >
          <RefreshCwIcon />
        </Button>
      </div>
      {(error || failed) && (
        <p role="alert" className="text-xs text-destructive">
          {failed ? gt`Couldn’t load the latest activity. Refresh to try again.` : error}
        </p>
      )}
      {!activity && !failed && (
        <p role="status" className="text-xs text-muted-foreground">{gt`Loading activity…`}</p>
      )}
      {activity && (
        <>
          {approvals.length > 0 ? (
            <div className="grid gap-2">
              <h4 className="text-xs font-medium text-warning-foreground">{gt`Pending write approvals`}</h4>
              <p className="text-xs text-muted-foreground">
                {gt`Check the request details before approving. This list shows the operation and its run or request ID.`}
              </p>
              {approvals.map((action) => (
                <div
                  key={action.id}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-warning/30 bg-warning/5 p-3"
                >
                  <div className="min-w-0 space-y-0.5 wrap-anywhere">
                    <p className="font-medium">
                      {names.get(action.connectionId) ?? action.connectionId}
                    </p>
                    <code className="block text-xs">{action.operation}</code>
                    <p className="text-xs text-muted-foreground">
                      {action.originRunId
                        ? gt`Run ${{ run: action.originRunId }}`
                        : gt`Request ${{ id: action.id }}`}
                    </p>
                  </div>
                  <div
                    className="flex flex-wrap gap-2"
                    role="group"
                    aria-label={gt`${{ operation: action.operation }} on ${{ name: names.get(action.connectionId) ?? action.connectionId }}`}
                  >
                    <Button
                      variant="outline"
                      size="xs"
                      disabled={locked}
                      onClick={() =>
                        void act(
                          () => client.rejectAction({ id: action.id }),
                          gt`Couldn’t reject the action. Check its current status.`,
                        )
                      }
                    >
                      {gt`Reject`}
                    </Button>
                    <Button
                      size="xs"
                      disabled={locked}
                      onClick={() =>
                        void act(
                          () => client.approveAction({ id: action.id }),
                          gt`Couldn’t confirm the approval. Check its current status.`,
                        )
                      }
                    >
                      {gt`Approve`}
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          ) : (
            !failed && <p className="text-xs text-muted-foreground">{gt`No pending approvals.`}</p>
          )}
          {outbound && outbound.length > 0 && (
            <div className="space-y-1">
              <h4 className="text-xs font-medium text-muted-foreground">{gt`Recent outbound actions`}</h4>
              <ul className="max-h-56 divide-y divide-border/60 overflow-y-auto">
                {outbound.map((action) => (
                  <li key={action.id} className="space-y-1 py-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="min-w-0 flex-1 basis-36 space-y-0.5 wrap-anywhere">
                        <p>{names.get(action.connectionId) ?? action.connectionId}</p>
                        <code className="block text-xs">{action.operation}</code>
                        <div className="flex flex-wrap gap-x-2 text-xs text-muted-foreground">
                          <span>{gt`Request ${{ id: action.id }}`}</span>
                          {action.originRunId && (
                            <span>{gt`Run ${{ run: action.originRunId }}`}</span>
                          )}
                          {action.externalResultId && (
                            <span>{gt`External ID ${{ id: action.externalResultId }}`}</span>
                          )}
                        </div>
                      </div>
                      {action.status === "ambiguous" ? (
                        <Badge variant="warning">{gt`Ambiguous`}</Badge>
                      ) : action.status === "sent" ? (
                        <Badge variant="success">{gt`Sent`}</Badge>
                      ) : (
                        <Badge variant="error">{gt`Failed`}</Badge>
                      )}
                    </div>
                    {action.status === "ambiguous" && (
                      <p className="text-xs text-warning-foreground">
                        {gt`This action may already have succeeded. Check the external app before retrying to avoid making the same change twice.`}
                      </p>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {activity.deliveries.length > 0 && (
            <div className="space-y-1">
              <h4 className="text-xs font-medium text-muted-foreground">{gt`Recent deliveries`}</h4>
              <ul className="max-h-56 divide-y divide-border/60 overflow-y-auto">
                {activity.deliveries.map((delivery) => {
                  const retryable = delivery.state === "failed" || delivery.state === "dead-letter";
                  return (
                    <li
                      key={delivery.id}
                      className="flex flex-wrap items-center justify-between gap-2 py-2"
                    >
                      <div className="min-w-0 flex-1 basis-36 wrap-anywhere">
                        <p>{names.get(delivery.connectionId) ?? delivery.connectionId}</p>
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                          <time dateTime={delivery.receivedAt}>
                            {formatDateTimeTimestamp(delivery.receivedAt, timestampFormat)}
                          </time>
                          <code>{delivery.externalEventId}</code>
                          {delivery.errorCode && (
                            <code className="text-destructive">{delivery.errorCode}</code>
                          )}
                        </div>
                      </div>
                      <Badge
                        variant={
                          retryable
                            ? "error"
                            : delivery.state === "completed"
                              ? "success"
                              : "secondary"
                        }
                      >
                        {states[delivery.state]}
                      </Badge>
                      {retryable && (
                        <Button
                          size="xs"
                          variant="outline"
                          aria-label={gt`Retry delivery ${{ event: delivery.externalEventId }}`}
                          disabled={locked}
                          onClick={() =>
                            void act(
                              () => client.retryDelivery({ id: delivery.id }),
                              gt`Couldn’t retry the delivery. Check its current status.`,
                            )
                          }
                        >
                          {gt`Retry`}
                        </Button>
                      )}
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
          {activity.audit.length > 0 && (
            <div className="space-y-1">
              <h4 className="text-xs font-medium text-muted-foreground">{gt`Recent audit log`}</h4>
              <ul className="max-h-48 divide-y divide-border/60 overflow-y-auto">
                {activity.audit.map((entry) => (
                  <li key={entry.id} className="flex flex-wrap items-center gap-2 py-2 text-xs">
                    <div className="min-w-0 flex-1 basis-36 space-y-0.5 wrap-anywhere">
                      <p>{entry.action}</p>
                      <div className="flex flex-wrap gap-x-2 text-muted-foreground">
                        <time dateTime={entry.createdAt}>
                          {formatDateTimeTimestamp(entry.createdAt, timestampFormat)}
                        </time>
                        {entry.connectionId && (
                          <span>{names.get(entry.connectionId) ?? entry.connectionId}</span>
                        )}
                        {entry.errorCode && (
                          <code className="text-destructive">{entry.errorCode}</code>
                        )}
                      </div>
                    </div>
                    <Badge variant={entry.outcome === "error" ? "error" : "secondary"}>
                      {outcomes[entry.outcome]}
                    </Badge>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </>
      )}
    </section>
  );
}
