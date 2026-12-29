import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { botConnectionDriver, buildBotWebhookUrl } from "@t3tools/tasks-client/botConnections";
import type { BotConnectionBinding, BotConnectionSummary } from "@t3tools/tasks-contracts/v1";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text, AppTextInput as TextInput } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import * as Dialog from "../../../components/ui/Dialog";
import { ListSection } from "../../../components/ui/ListSection";
import { ListToggleRow } from "../../../components/ui/ListToggleRow";
import { NavigationRow } from "../../../components/ui/NavigationRow";
import { tryCopyTextWithHaptic } from "../../../lib/copyTextWithHaptic";
import { usePreparedConnection } from "../../../state/session";
import { BotMenuRow } from "../BotMenuRow";
import {
  ConnectionSheet,
  type BotConnectionsParams,
  type ConnectionSession,
} from "./BotConnectionsCard";

export function BotConnectionBindingsScreen({ route }: StaticScreenProps<BotConnectionsParams>) {
  const gt = useGT();
  const params = route.params;
  return (
    <ConnectionSheet
      key={JSON.stringify([params.environmentId, params.agentId])}
      params={params}
      view="bindings"
      title={gt`Incoming Events`}
    >
      {(session) => <Bindings session={session} params={params} />}
    </ConnectionSheet>
  );
}

function Bindings({
  session,
  params,
}: {
  readonly session: ConnectionSession;
  readonly params: BotConnectionsParams;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const prepared = usePreparedConnection(session.environmentId);
  const { availability, status, busy, canManage } = session;
  const [adding, setAdding] = useState(false);
  const supported = status.connections.filter(
    (connection) => botConnectionDriver(connection.driver)?.supportsInbound,
  );
  const eligible = supported.filter(
    (connection) => connection.enabled && connection.permissions.scopes.includes("inbound"),
  );
  const localOrigin = prepared._tag === "Some" ? prepared.value.httpBaseUrl : null;
  const showUrls = canManage && validWebhookBase(availability.webhookBaseUrl ?? localOrigin);

  return (
    <>
      <Text className="text-sm text-foreground-muted">
        {gt`Each binding has its own webhook URL. Save the binding, then copy the URL into your app’s event settings.`}
      </Text>
      {canManage && eligible.length > 0 ? (
        adding ? (
          <ListSection title={gt`New binding`}>
            <BindingForm session={session} connections={eligible} onDone={() => setAdding(false)} />
          </ListSection>
        ) : (
          <Button
            tone="primary"
            icon="plus"
            fullWidth
            label={gt`Add binding`}
            disabled={busy}
            onPress={() => setAdding(true)}
          />
        )
      ) : canManage ? (
        <ListSection title={gt`Set up incoming events`}>
          <Text className="px-4 py-3 text-sm text-foreground-muted">
            {gt`Enable a supported connection and turn on Inbound in its permissions.`}
          </Text>
          {supported.length ? (
            supported.map((item) => (
              <NavigationRow
                key={item.id}
                title={item.name}
                disabled={busy}
                onPress={() =>
                  navigation.navigate("BotConnectionEditor", {
                    ...params,
                    connectionId: String(item.id),
                  })
                }
              />
            ))
          ) : (
            <Button
              tone="text"
              label={gt`Connect an app`}
              disabled={busy}
              onPress={() => navigation.navigate("BotConnectionEditor", params)}
            />
          )}
        </ListSection>
      ) : null}
      {!status.bindings.length && !adding ? (
        <Text className="text-sm text-foreground-muted">{gt`No incoming event bindings yet.`}</Text>
      ) : null}
      {status.bindings.map((binding) => {
        const connection = status.connections.find((item) => item.id === binding.connectionId);
        return connection ? (
          <BindingRow
            key={binding.id}
            session={session}
            connection={connection}
            binding={binding}
            url={
              showUrls && binding.publicHookId
                ? buildBotWebhookUrl(availability.webhookBaseUrl, localOrigin, binding.publicHookId)
                : null
            }
          />
        ) : null;
      })}
    </>
  );
}

function validWebhookBase(base: string | null) {
  if (!base || /[\s\\?#]/.test(base)) return false;
  try {
    const url = new URL(base);
    return (
      ["https:", "http:"].includes(url.protocol) && !!url.hostname && !url.username && !url.password
    );
  } catch {
    return false;
  }
}

type FilterName = "eventTypes" | "allowedSenders";

function bindingFilter(filter: BotConnectionBinding["eventFilter"], name: FilterName) {
  const keys =
    name === "eventTypes"
      ? ["eventTypes", "events", "allowedEventTypes"]
      : ["senderIds", "senders", "allowedSenders", "allowedSenderIds"];
  const key = keys.find((candidate) => filter[candidate] !== undefined) ?? name;
  const values = filter[key];
  return {
    key,
    text: Array.isArray(values)
      ? values.filter((value) => typeof value === "string").join(", ")
      : "",
  };
}

function BindingRow({
  session,
  connection,
  binding,
  url,
}: {
  readonly session: ConnectionSession;
  readonly connection: BotConnectionSummary;
  readonly binding: BotConnectionBinding;
  readonly url: string | null;
}) {
  const gt = useGT();
  const [editing, setEditing] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);
  const { busy, canManage, change, api } = session;
  const ready = connection.enabled && connection.permissions.scopes.includes("inbound");
  const events = bindingFilter(binding.eventFilter, "eventTypes").text;
  const senders = bindingFilter(binding.eventFilter, "allowedSenders").text;
  const remove = () =>
    void Dialog.confirm({
      title: gt`Remove this binding?`,
      message: gt`This webhook URL will stop accepting events for ${{ name: connection.name }}.`,
      destructive: true,
      confirmText: gt`Remove`,
      onConfirm: () => void change(() => api.removeBinding({ id: binding.id })),
    });

  return (
    <ListSection title={connection.name}>
      {!ready ? (
        <Text className="bg-warning px-4 py-3 text-sm text-warning-foreground">
          {gt`The connection or its Inbound permission is off.`}
        </Text>
      ) : null}
      {canManage ? (
        <View className="gap-2 border-b border-border-subtle px-4 py-3">
          <Text className="text-base font-t3-medium text-foreground">{gt`Webhook URL`}</Text>
          {url ? (
            <>
              <Text selectable className="text-sm text-foreground-muted">
                {url}
              </Text>
              {!session.availability.webhookBaseUrl ? (
                <Text className="text-sm text-foreground-muted">{gt`The app must be able to reach this computer’s address.`}</Text>
              ) : null}
              <Button
                size="compact"
                label={copied === url ? gt`Copied` : gt`Copy webhook URL`}
                onPress={() =>
                  void tryCopyTextWithHaptic(url).then((success) => {
                    setCopied(success ? url : null);
                    if (!success) Dialog.alert(gt`Couldn’t copy the webhook URL.`);
                  })
                }
              />
            </>
          ) : (
            <Text className="text-sm text-foreground-muted">{gt`No webhook address is available on this computer.`}</Text>
          )}
        </View>
      ) : null}
      {editing && canManage ? (
        <BindingForm
          session={session}
          binding={binding}
          connections={[connection]}
          onDone={() => setEditing(false)}
        />
      ) : (
        <>
          <ListToggleRow
            label={gt`Enabled`}
            value={binding.enabled}
            disabled={busy || !canManage || (!ready && !binding.enabled)}
            onValueChange={(enabled) =>
              void change(() =>
                api.saveBinding({
                  id: binding.id,
                  connectionId: binding.connectionId,
                  expectedRevision: binding.revision,
                  enabled,
                }),
              )
            }
          />
          <View className="gap-1 px-4 pb-3">
            <Text className="text-base text-foreground">
              {binding.replyPolicy === "auto-reply" ? gt`Automatic replies` : gt`Private inbox`}
            </Text>
            <Text selectable className="text-sm text-foreground-muted">
              {binding.externalAccountId
                ? gt`Account: ${{ id: binding.externalAccountId }}`
                : gt`All permitted accounts`}
            </Text>
            <Text selectable className="text-sm text-foreground-muted">
              {binding.externalChannelId
                ? gt`Channel: ${{ id: binding.externalChannelId }}`
                : gt`All permitted channels`}
            </Text>
            {events ? (
              <Text selectable className="text-sm text-foreground-muted">
                {gt`Event types: ${{ events }}`}
              </Text>
            ) : null}
            {senders ? (
              <Text selectable className="text-sm text-foreground-muted">
                {gt`Allowed sender IDs: ${{ senders }}`}
              </Text>
            ) : null}
            {canManage ? (
              <View className="mt-2 flex-row flex-wrap gap-2">
                <Button label={gt`Edit`} disabled={busy} onPress={() => setEditing(true)} />
                <Button label={gt`Remove`} tone="text" disabled={busy} onPress={remove} />
              </View>
            ) : null}
          </View>
        </>
      )}
    </ListSection>
  );
}

function BindingFilterInput(props: {
  readonly label: string;
  readonly placeholder: string;
  readonly value: string;
  readonly disabled: boolean;
  readonly onChange: (values: string[]) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <>
      <Text className="text-sm font-t3-medium text-foreground-muted">{props.label}</Text>
      <TextInput
        accessibilityLabel={props.label}
        placeholder={props.placeholder}
        autoCorrect={false}
        autoCapitalize="none"
        spellCheck={false}
        editable={!props.disabled}
        value={draft ?? props.value}
        onChangeText={(text) => {
          setDraft(text);
          props.onChange([
            ...new Set(
              text
                .split(",")
                .map((item) => item.trim())
                .filter(Boolean),
            ),
          ]);
        }}
        onBlur={() => setDraft(null)}
      />
    </>
  );
}

function BindingForm({
  session,
  binding,
  connections,
  onDone,
}: {
  readonly session: ConnectionSession;
  readonly binding?: BotConnectionBinding;
  readonly connections: readonly BotConnectionSummary[];
  readonly onDone: () => void;
}) {
  const gt = useGT();
  const [revision] = useState(binding?.revision);
  const conflict = revision !== binding?.revision;
  const [id, setId] = useState<string | undefined>(binding?.connectionId ?? connections[0]?.id);
  const [account, setAccount] = useState(binding?.externalAccountId ?? "");
  const [channel, setChannel] = useState(binding?.externalChannelId ?? "");
  const [eventFilter, setEventFilter] = useState<BotConnectionBinding["eventFilter"]>(
    binding?.eventFilter ?? {},
  );
  const events = bindingFilter(eventFilter, "eventTypes");
  const senders = bindingFilter(eventFilter, "allowedSenders");
  const [automatic, setAutomatic] = useState(binding?.replyPolicy === "auto-reply");
  const [enabled, setEnabled] = useState(binding?.enabled ?? true);
  const connection = connections.find((item) => item.id === id);
  const { busy, api, change } = session;
  const save = () => {
    if (!connection || conflict) return;
    void change(async () => {
      await api.saveBinding({
        ...(binding
          ? {
              id: binding.id,
              publicHookId: binding.publicHookId,
              expectedRevision: revision,
            }
          : {}),
        connectionId: connection.id,
        externalAccountId: account.trim() || null,
        externalChannelId: channel.trim() || null,
        eventFilter,
        replyPolicy: automatic ? "auto-reply" : "inbox",
        enabled,
      });
      onDone();
    });
  };
  return (
    <>
      {!binding ? (
        <BotMenuRow
          title={gt`Connection`}
          value={connection?.name ?? gt`Choose a connection`}
          options={connections.map((item) => ({ id: item.id, title: item.name }))}
          selected={id ?? ""}
          disabled={busy}
          onSelect={setId}
        />
      ) : null}
      <View className="gap-2 px-4 py-3">
        <Text className="text-sm text-foreground-muted">{gt`Leave a filter blank to accept all permitted values.`}</Text>
        <TextInput
          accessibilityLabel={gt`Account ID`}
          placeholder={gt`Account ID`}
          autoCorrect={false}
          autoCapitalize="none"
          value={account}
          editable={!busy}
          maxLength={256}
          onChangeText={setAccount}
        />
        <TextInput
          accessibilityLabel={gt`Channel ID`}
          placeholder={gt`Channel ID`}
          autoCorrect={false}
          autoCapitalize="none"
          value={channel}
          editable={!busy}
          maxLength={256}
          onChangeText={setChannel}
        />
        <BindingFilterInput
          label={gt`Event types`}
          placeholder={gt`All event types`}
          value={events.text}
          disabled={busy}
          onChange={(values) => setEventFilter((prev) => ({ ...prev, [events.key]: values }))}
        />
        <BindingFilterInput
          label={gt`Allowed sender IDs`}
          placeholder={gt`All senders`}
          value={senders.text}
          disabled={busy}
          onChange={(values) => setEventFilter((prev) => ({ ...prev, [senders.key]: values }))}
        />
        <Text className="text-sm text-foreground-muted">
          {gt`Separate event types and sender IDs with commas.`}
        </Text>
      </View>
      <ListToggleRow
        label={gt`Automatic replies`}
        description={
          automatic
            ? gt`The bot can reply in the sending channel, subject to write approval.`
            : gt`Private inbox. Keep incoming events in the bot’s chat.`
        }
        value={automatic}
        disabled={busy}
        onValueChange={setAutomatic}
      />
      {automatic && connection?.permissions.writes === "deny" ? (
        <Text className="px-4 text-sm text-warning-foreground">{gt`This connection denies writes. Replies won’t be sent.`}</Text>
      ) : null}
      <ListToggleRow
        label={gt`Enabled`}
        value={enabled}
        disabled={busy}
        onValueChange={setEnabled}
      />
      {conflict ? (
        <Text accessibilityRole="alert" className="px-4 pb-3 text-sm text-danger-foreground">
          {gt`This binding changed on another device. Cancel and reopen it to see the latest settings.`}
        </Text>
      ) : null}
      <View className="flex-row flex-wrap gap-2 px-4 pb-4">
        <Button
          label={gt`Save binding`}
          tone="primary"
          disabled={busy || !connection || conflict}
          onPress={save}
        />
        <Button label={gt`Cancel`} disabled={busy} onPress={onDone} />
      </View>
    </>
  );
}
