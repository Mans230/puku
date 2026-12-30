import type { EnvironmentId } from "@t3tools/contracts";
import { isLocalLoopbackHost } from "@t3tools/shared/hostClassification";
import { buildBotWebhookUrl } from "@t3tools/tasks-client/botConnections";
import type { BotConnectionsRpcClient } from "@t3tools/tasks-client/rpc";
import type {
  BotConnectionBinding,
  BotConnectionBindingWriteInput,
  BotConnectionReplyPolicy,
  BotConnectionSummary,
} from "@t3tools/tasks-contracts/v1";
import { useGT } from "gt-react";
import { CheckIcon, CopyIcon, PencilIcon, PlusIcon, Trash2Icon } from "lucide-react";
import { useState } from "react";

import { Alert, AlertDescription } from "../../../../../apps/web/src/components/ui/alert.tsx";
import { Badge } from "../../../../../apps/web/src/components/ui/badge.tsx";
import { Button } from "../../../../../apps/web/src/components/ui/button.tsx";
import { Input } from "../../../../../apps/web/src/components/ui/input.tsx";
import { Radio, RadioGroup } from "../../../../../apps/web/src/components/ui/radio-group.tsx";
import { Switch } from "../../../../../apps/web/src/components/ui/switch.tsx";
import { useCopyToClipboard } from "../../../../../apps/web/src/hooks/useCopyToClipboard.ts";
import { ensureLocalApi } from "../../../../../apps/web/src/localApi.ts";
import { useEnvironmentHttpBaseUrl } from "../../../../../apps/web/src/state/environments.ts";
import { ConnectionListField } from "./ConnectionPermissions.tsx";

interface BindingListProps {
  readonly bindings: readonly BotConnectionBinding[];
  readonly disabled: boolean;
}

interface BindingEditorProps extends BindingListProps {
  readonly connection: BotConnectionSummary;
  readonly client: BotConnectionsRpcClient;
  readonly environmentId: EnvironmentId | null;
  readonly webhookBaseUrl: string | null;
  readonly onChanged: () => void;
  readonly onEditingChange: (editing: boolean) => void;
}

interface BindingSummaryProps extends BindingListProps {
  readonly connections: readonly BotConnectionSummary[];
  readonly onConfigure: (connection: BotConnectionSummary) => void;
}

export function ConnectionBindings(props: BindingEditorProps | BindingSummaryProps) {
  const gt = useGT();
  if ("connection" in props) return <BindingEditor {...props} />;

  if (!props.connections.length)
    return (
      <p className="text-xs text-muted-foreground">
        {gt`Connect an app that supports incoming events to set up a webhook.`}
      </p>
    );
  return (
    <div className="grid gap-2">
      {props.connections.map((connection) => {
        const hooks = props.bindings.filter((binding) => binding.connectionId === connection.id);
        const enabled = hooks.filter((hook) => hook.enabled);
        const canReceive = connection.enabled && connection.permissions.scopes.includes("inbound");
        return (
          <div key={connection.id} className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <span className="text-sm wrap-anywhere">{connection.name}</span>
              <span className="text-xs text-muted-foreground">
                {!hooks.length
                  ? gt`No webhooks`
                  : !canReceive
                    ? gt`Incoming events off`
                    : gt`${{ active: enabled.length }} of ${{ count: hooks.length }} enabled`}
              </span>
              {canReceive && enabled.some((hook) => hook.replyPolicy === "auto-reply") && (
                <Badge variant="warning">{gt`Automatic replies`}</Badge>
              )}
            </div>
            <Button
              size="xs"
              variant="ghost-muted"
              disabled={props.disabled}
              aria-label={gt`Configure incoming events for ${{ name: connection.name }}`}
              onClick={() => props.onConfigure(connection)}
            >
              {hooks.length ? <PencilIcon /> : <PlusIcon />}
              {hooks.length ? gt`Manage webhooks` : gt`Add webhook`}
            </Button>
          </div>
        );
      })}
    </div>
  );
}

function HookAddress({ url }: { readonly url: string }) {
  const gt = useGT();
  const { isCopied, copyToClipboard } = useCopyToClipboard();
  const label = url.startsWith("/") ? gt`Copy webhook path` : gt`Copy webhook URL`;
  return (
    <div className="flex min-w-0 items-center gap-2 rounded-md bg-muted/50 px-2 py-1">
      <code className="min-w-0 flex-1 select-all text-xs wrap-anywhere" dir="ltr">
        {url}
      </code>
      <Button
        size="icon-xs"
        variant="ghost-muted"
        aria-label={isCopied ? gt`Copied` : label}
        title={label}
        onClick={() => copyToClipboard(url)}
      >
        {isCopied ? <CheckIcon /> : <CopyIcon />}
      </Button>
    </div>
  );
}

function bindingInput(binding: BotConnectionBinding): BotConnectionBindingWriteInput {
  const { revision, ...rest } = binding;
  return { ...rest, expectedRevision: revision };
}

function BindingEditor({
  connection,
  bindings,
  environmentId,
  webhookBaseUrl,
  client,
  disabled,
  onChanged,
  onEditingChange,
}: BindingEditorProps) {
  const gt = useGT();
  const [draft, setDraft] = useState<BotConnectionBindingWriteInput | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const locked = disabled || busy;
  const hooks = bindings.filter((binding) => binding.connectionId === connection.id);
  const environmentUrl = useEnvironmentHttpBaseUrl(environmentId);
  const source = webhookBaseUrl ?? environmentUrl;
  const endpoint = source && URL.canParse(source) ? new URL(source) : null;
  const baseUrl =
    endpoint &&
    (endpoint.protocol === "https:" || endpoint.protocol === "http:") &&
    !endpoint.username &&
    !endpoint.password &&
    !endpoint.search &&
    !endpoint.hash
      ? endpoint.href
      : null;
  const edit = (next: BotConnectionBindingWriteInput | null) => {
    setError(false);
    setDraft(next);
    onEditingChange(next !== null);
  };
  const change = async (action: () => Promise<unknown>) => {
    if (locked) return;
    setBusy(true);
    onEditingChange(true);
    setError(false);
    try {
      await action();
      edit(null);
      onChanged();
    } catch {
      onEditingChange(draft !== null);
      setError(true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="grid gap-3 text-sm">
      {!connection.permissions.scopes.includes("inbound") && (
        <Alert variant="info" size="compact" role="note">
          <AlertDescription>{gt`Enable Incoming events in Permissions and save the connection to receive webhooks.`}</AlertDescription>
        </Alert>
      )}
      <p className="text-xs text-muted-foreground">
        {gt`Each webhook has its own filters. Saving a webhook updates it immediately.`}
      </p>
      {hooks.map((hook) => (
        <div key={hook.id} className="grid min-w-0 gap-2 rounded-lg border border-border/60 p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <span className="font-medium wrap-anywhere">
                {hook.externalChannelId ?? gt`All channels`}
              </span>
              <Badge variant={hook.replyPolicy === "auto-reply" ? "warning" : "secondary"}>
                {hook.replyPolicy === "auto-reply" ? gt`Automatic replies` : gt`Private inbox`}
              </Badge>
            </div>
            <div className="flex items-center gap-2">
              <Switch
                checked={hook.enabled}
                aria-label={gt`Enable webhook ${{ id: hook.publicHookId }}`}
                disabled={locked || draft !== null}
                onCheckedChange={(enabled) =>
                  void change(() => client.saveBinding({ ...bindingInput(hook), enabled }))
                }
              />
              <Button
                variant="ghost-muted"
                size="icon-xs"
                aria-label={gt`Edit webhook ${{ id: hook.publicHookId }}`}
                disabled={locked || draft !== null}
                onClick={() => edit(bindingInput(hook))}
              >
                <PencilIcon />
              </Button>
              <Button
                variant="ghost-destructive"
                size="icon-xs"
                aria-label={gt`Remove webhook ${{ id: hook.publicHookId }}`}
                disabled={locked || draft !== null}
                onClick={() =>
                  void change(async () => {
                    if (
                      await ensureLocalApi().dialogs.confirm(
                        gt`Remove this webhook? The URL will stop receiving events.`,
                        { variant: "destructive" },
                      )
                    ) {
                      await client.removeBinding({ id: hook.id });
                    }
                  })
                }
              >
                <Trash2Icon />
              </Button>
            </div>
          </div>
          {hook.externalAccountId && (
            <p className="text-xs text-muted-foreground wrap-anywhere">
              {gt`Account ${{ account: hook.externalAccountId }}`}
            </p>
          )}
          <HookAddress
            url={buildBotWebhookUrl(
              webhookBaseUrl === null ? null : baseUrl,
              webhookBaseUrl === null ? baseUrl : null,
              hook.publicHookId,
            )}
          />
        </div>
      ))}
      {hooks.length > 0 && (
        <p className="text-xs text-muted-foreground">
          {!baseUrl
            ? gt`Add this path to the public HTTPS address of the bot’s environment.`
            : endpoint && isLocalLoopbackHost(endpoint.hostname)
              ? gt`Only this computer can call this address. Use a public HTTPS address for external apps.`
              : gt`The sending app must be able to reach this address.`}
        </p>
      )}
      {draft ? (
        <HookForm
          draft={draft}
          disabled={locked}
          onChange={setDraft}
          onCancel={() => edit(null)}
          onSave={() =>
            void change(() =>
              client.saveBinding({
                ...draft,
                externalChannelId: draft.externalChannelId?.trim() || null,
                externalAccountId: draft.externalAccountId?.trim() || null,
              }),
            )
          }
        />
      ) : (
        <div>
          <Button
            size="sm"
            variant="outline"
            disabled={locked}
            onClick={() =>
              edit({ connectionId: connection.id, enabled: true, replyPolicy: "inbox" })
            }
          >
            <PlusIcon />
            {gt`Add webhook`}
          </Button>
        </div>
      )}
      {error && (
        <p
          role="alert"
          className="text-xs text-destructive"
        >{gt`Couldn’t update the webhook. Check the filters and reopen the connection if it changed elsewhere.`}</p>
      )}
    </div>
  );
}

function HookForm({
  draft,
  disabled,
  onChange,
  onCancel,
  onSave,
}: {
  readonly draft: BotConnectionBindingWriteInput;
  readonly disabled: boolean;
  readonly onChange: (next: BotConnectionBindingWriteInput) => void;
  readonly onCancel: () => void;
  readonly onSave: () => void;
}) {
  const gt = useGT();
  const filter = (label: string, placeholder: string, key: string, aliases: string[]) => {
    const field =
      [key, ...aliases].find((candidate) => draft.eventFilter?.[candidate] !== undefined) ?? key;
    const values = draft.eventFilter?.[field];
    return (
      <ConnectionListField
        label={label}
        placeholder={placeholder}
        values={
          Array.isArray(values)
            ? values.filter((item): item is string => typeof item === "string")
            : []
        }
        disabled={disabled}
        onChange={(next) =>
          onChange({ ...draft, eventFilter: { ...draft.eventFilter, [field]: next } })
        }
      />
    );
  };
  return (
    <div className="grid gap-3 rounded-lg border border-border/60 p-3">
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="grid min-w-0 gap-1">
          {gt`Channel ID`}
          <Input
            value={draft.externalChannelId ?? ""}
            disabled={disabled}
            maxLength={256}
            placeholder={gt`All channels`}
            onChange={(event) => onChange({ ...draft, externalChannelId: event.target.value })}
          />
        </label>
        <label className="grid min-w-0 gap-1">
          {gt`Account ID`}
          <Input
            value={draft.externalAccountId ?? ""}
            disabled={disabled}
            maxLength={256}
            placeholder={gt`All accounts`}
            onChange={(event) => onChange({ ...draft, externalAccountId: event.target.value })}
          />
        </label>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        {filter(gt`Event types`, gt`All event types`, "eventTypes", [
          "events",
          "allowedEventTypes",
        ])}
        {filter(gt`Allowed sender IDs`, gt`All senders`, "senderIds", [
          "senders",
          "allowedSenders",
          "allowedSenderIds",
        ])}
      </div>
      <p className="text-xs text-muted-foreground">{gt`Separate event types and sender IDs with commas.`}</p>
      <RadioGroup
        aria-label={gt`Reply mode`}
        disabled={disabled}
        value={draft.replyPolicy ?? "inbox"}
        onValueChange={(replyPolicy: BotConnectionReplyPolicy) =>
          onChange({ ...draft, replyPolicy })
        }
      >
        <label className="flex items-center gap-2">
          <Radio value="inbox" />
          {gt`Private inbox`}
        </label>
        <label className="flex items-center gap-2">
          <Radio value="auto-reply" />
          {gt`Automatic replies`}
        </label>
      </RadioGroup>
      {draft.replyPolicy === "auto-reply" && (
        <Alert variant="warning" size="compact">
          <AlertDescription>
            {gt`The bot can post its replies back to the sending channel or thread. Anyone there can see them. Restrict who can trigger replies and review the write policy.`}
          </AlertDescription>
        </Alert>
      )}
      <label className="flex items-center justify-between gap-2">
        {gt`Enable webhook`}
        <Switch
          disabled={disabled}
          checked={draft.enabled ?? true}
          onCheckedChange={(enabled) => onChange({ ...draft, enabled })}
        />
      </label>
      <div className="flex flex-wrap justify-end gap-2">
        <Button
          size="sm"
          variant="ghost"
          disabled={disabled}
          onClick={onCancel}
        >{gt`Cancel webhook edit`}</Button>
        <Button size="sm" disabled={disabled} onClick={onSave}>{gt`Save webhook`}</Button>
      </div>
    </div>
  );
}
