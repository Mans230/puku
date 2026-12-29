import { useFocusEffect, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import {
  configuredSecretSources,
  secretRequestReference,
  type SecretRequestSource,
} from "@t3tools/client-runtime/secret-request";
import { ProjectId } from "@t3tools/contracts";
import { listensOnLoopback, normalizeHostname } from "@t3tools/shared/hostClassification";
import {
  botConnectionDriver,
  buildBotConnectionCredentialWrites,
  computeStdioLaunchDigest,
  defaultBotConnectionPermissions,
  validateBotConnectionForm,
  type BotConnectionCredentialDraft,
  type BotConnectionFormIssue,
} from "@t3tools/tasks-client/botConnections";
import {
  BOT_CONNECTOR_CATALOG,
  CustomHttpOperation,
  type BotConnectionPermissions,
  type BotConnectionCredentialSummary,
  type BotConnectionOAuthStatus,
  type BotConnectionOperationSchema,
  type BotConnectionScope,
  type BotConnectionSummary,
  type BotConnectionWritePolicy,
  type BotConnectorCatalogEntry,
  type BotConnectorCredentialSlot,
  type BotConnectorDriverId,
  type CustomHttpAuthType,
  type CustomHttpMethod,
  type CustomMcpTransport,
} from "@t3tools/tasks-contracts/v1";
import * as Schema from "effect/Schema";
import { useGT, useMessages } from "gt-react-native";
import { useCallback, useEffect, useRef, useState } from "react";
import { AppState, View } from "react-native";

import { AppText as Text, AppTextInput as TextInput } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { Chip } from "../../../components/ui/Chip";
import * as Dialog from "../../../components/ui/Dialog";
import { ListActionRow } from "../../../components/ui/ListActionRow";
import { ListSection } from "../../../components/ui/ListSection";
import { ListToggleRow } from "../../../components/ui/ListToggleRow";
import { tryOpenExternalUrl } from "../../../lib/openExternalUrl";
import { uuidv4 } from "../../../lib/uuid";
import { useEnvironmentServerConfig } from "../../../state/entities";
import { BotMenuRow } from "../BotMenuRow";
import {
  ConnectionFrame,
  ConnectionSheet,
  ConnectionStatus,
  type BotConnectionsParams,
  type ConnectionSession,
} from "./BotConnectionsCard";
import { ConnectorPicker } from "./BotConnectionsScreen";

export type BotConnectionEditorParams = BotConnectionsParams & {
  readonly connectionId?: string;
};

type Config = Readonly<Record<string, unknown>>;
const decodeHttpOperations = Schema.decodeUnknownOption(Schema.Array(CustomHttpOperation));

function formIssueMessage(
  issue: BotConnectionFormIssue,
  driver: BotConnectorDriverId,
  gt: ReturnType<typeof useGT>,
) {
  switch (issue) {
    case "invalid-driver":
      return gt`This connector is unavailable.`;
    case "invalid-name":
      return gt`Enter a connection name of up to 120 characters.`;
    case "invalid-permissions":
      return gt`Use up to 128 characters per group ID or operation name and 256 per destination.`;
    case "invalid-config":
      return gt`Check the configuration fields and the length of each entry.`;
    case "invalid-endpoint":
      return driver === "jira"
        ? gt`Enter your Jira site URL, such as https://team.atlassian.net.`
        : driver === "custom-mcp"
          ? gt`Enter a server URL without credentials, a query or a fragment. HTTP requires private network access.`
          : gt`Enter an HTTPS URL without credentials, a query or a fragment.`;
    case "invalid-header":
      return gt`Use unique, non-reserved header names. Enter authentication values under Credentials.`;
    case "invalid-operation":
      return gt`Give each HTTP operation a unique name and a path such as ${{ path: "/items/{id}" }}. Enter query parameters separately.`;
    case "invalid-command":
      return gt`Check the command and remove control characters from the launch settings.`;
    case "invalid-env-key":
      return gt`Use letters, numbers and underscores in environment variable names. Start with a letter or underscore.`;
    case "approval-required":
      return gt`Review and approve the command before continuing.`;
  }
}

function oauthCallback(base: string | null | undefined, driver: BotConnectorDriverId) {
  if (!base || !/^https?:\/\/[^/]/i.test(base) || /[\s\\?#\p{Cc}]/u.test(base)) return null;
  try {
    const url = new URL(
      `/api/extensions/upcomputer.tasks/bot-oauth/${encodeURIComponent(driver)}/callback`,
      base,
    );
    if (!url.hostname || url.username || url.password) return null;
    const host = normalizeHostname(url.hostname);
    return {
      url: url.href,
      canSignIn:
        url.protocol === "https:" && !listensOnLoopback(host) && !host.endsWith(".localhost"),
    };
  } catch {
    return null;
  }
}

function validSignInUrl(raw: string, redirectUri: string) {
  if (!/^https:\/\/[^/]/i.test(raw) || /[\s\\]/.test(raw)) return false;
  try {
    const url = new URL(raw);
    return (
      url.protocol === "https:" &&
      !!url.hostname &&
      !url.username &&
      !url.password &&
      url.searchParams.get("redirect_uri") === redirectUri
    );
  } catch {
    return false;
  }
}

type Field = {
  readonly key: string;
  readonly label: string;
  readonly kind?: "list" | "toggle" | "url" | "args";
  readonly max?: number;
  readonly required?: boolean;
};

function appFields(driver: BotConnectorDriverId, gt: ReturnType<typeof useGT>): Field[] {
  const workspace = { key: "workspaceId", label: gt`Workspace ID` };
  const workspaceName = { key: "workspaceName", label: gt`Workspace name` };
  const api: Field = { key: "apiBaseUrl", label: gt`API base URL`, kind: "url" };
  const channelFields: Field[] = [
    { key: "defaultChannelId", label: gt`Default channel ID` },
    { key: "allowedChannelIds", label: gt`Allowed channel IDs`, kind: "list" },
    { key: "botUserId", label: gt`Bot user ID` },
    { key: "allowDirectMessages", label: gt`Allow direct messages`, kind: "toggle" },
  ];
  switch (driver) {
    case "slack":
      return [{ ...workspace, required: true }, workspaceName, ...channelFields];
    case "discord":
      return [
        { key: "guildId", label: gt`Server ID` },
        { key: "guildName", label: gt`Server name` },
        ...channelFields,
      ];
    case "telegram":
      return [
        { key: "botUsername", label: gt`Bot username` },
        { key: "defaultChatId", label: gt`Default chat ID` },
        { key: "allowedChatIds", label: gt`Allowed chat IDs`, kind: "list" },
        { key: "allowGroups", label: gt`Allow groups`, kind: "toggle" },
      ];
    case "github":
      return [
        { key: "owner", label: gt`Owner` },
        { key: "allowedRepositories", label: gt`Allowed repositories`, kind: "list" },
        { key: "defaultRepository", label: gt`Default repository`, max: 200 },
        api,
      ];
    case "linear":
      return [
        workspace,
        { key: "workspaceSlug", label: gt`Workspace slug` },
        { key: "teamIds", label: gt`Team IDs`, kind: "list" },
        { key: "defaultTeamId", label: gt`Default team ID` },
        api,
      ];
    case "jira":
      return [
        { key: "siteUrl", label: gt`Site URL`, kind: "url", required: true },
        { key: "projectKeys", label: gt`Project keys`, kind: "list" },
        { key: "defaultProjectKey", label: gt`Default project key` },
        { key: "apiVersion", label: gt`API version (2 or 3)`, max: 1 },
      ];
    case "notion":
      return [
        workspace,
        workspaceName,
        { key: "databaseIds", label: gt`Database IDs`, kind: "list" },
        { key: "defaultDatabaseId", label: gt`Default database ID` },
        { key: "apiVersion", label: gt`API version`, max: 32 },
      ];
    case "google":
      return [
        { key: "accountEmail", label: gt`Account email`, max: 256 },
        { key: "scopes", label: gt`OAuth scopes`, kind: "list" },
        { key: "defaultCalendarId", label: gt`Default calendar ID`, max: 256 },
        { key: "defaultDriveFolderId", label: gt`Default Drive folder ID`, max: 256 },
      ];
    case "custom-http":
    case "custom-mcp":
      return [];
  }
}

function customFields(
  driver: BotConnectorDriverId,
  config: Config,
  gt: ReturnType<typeof useGT>,
): Field[] {
  const network: Field = {
    key: "allowPrivateNetwork",
    label: gt`Allow private network`,
    kind: "toggle",
  };
  if (driver === "custom-http") {
    const fields: Field[] = [{ key: "baseUrl", label: gt`Base URL`, kind: "url", required: true }];
    if (config.authType === "api-key")
      fields.push({ key: "apiKeyHeader", label: gt`API key header`, required: true });
    return [...fields, network];
  }
  if (driver !== "custom-mcp") return appFields(driver, gt);
  return config.transport === "stdio"
    ? [
        { key: "command", label: gt`Command`, max: 512, required: true },
        { key: "args", label: gt`Arguments, one per line`, kind: "args" },
        { key: "cwd", label: gt`Working directory`, max: 1024 },
        { key: "envKeys", label: gt`Environment variable names`, kind: "list" },
      ]
    : [
        { key: "url", label: gt`Server URL`, kind: "url", required: true },
        { key: "headerKeys", label: gt`Header names`, kind: "list" },
        network,
      ];
}

const fieldText = (value: unknown, separator = ", ") =>
  typeof value === "string" ? value : Array.isArray(value) ? value.join(separator) : "";
const items = (value: unknown) => [
  ...new Set(
    fieldText(value)
      .split(/[,\n]/)
      .map((token) => token.trim())
      .filter(Boolean),
  ),
];

function normalizeConfig(fields: Field[], config: Config, driver: BotConnectorDriverId) {
  const result: Record<string, unknown> =
    driver === "custom-mcp" ? { transport: config.transport } : { ...config };
  for (const { key, kind } of fields) {
    const value = config[key];
    if (kind === "toggle") result[key] = value === true;
    else if (kind === "list") result[key] = items(value);
    else if (fieldText(value).trim()) result[key] = fieldText(value).trim();
    else delete result[key];
  }
  if (driver === "custom-http" && config.authType !== "api-key") delete result.apiKeyHeader;
  return result;
}

// Approve and submit the same launch. Keep argument order and whitespace intact.
function stdioLaunch(config: Config) {
  const cwd = fieldText(config.cwd).trim();
  return {
    command: fieldText(config.command).trim(),
    args: fieldText(config.args, "\n").split(/\r?\n/).filter(Boolean),
    ...(cwd ? { cwd } : {}),
    envKeys: items(config.envKeys),
  };
}

const httpSlots: Record<CustomHttpAuthType, readonly string[]> = {
  none: [],
  bearer: ["bearer-token"],
  "api-key": ["api-key"],
  basic: ["username", "password"],
  oauth: ["oauth-token"],
};

function activeCredentialSlots(
  driver: BotConnectorCatalogEntry,
  config: Config,
): readonly BotConnectorCredentialSlot[] {
  if (driver.id === "custom-http") {
    const names = httpSlots[config.authType as CustomHttpAuthType] ?? [];
    return driver.credentialSlots.filter((entry) => names.includes(entry.slot));
  }
  if (driver.id !== "custom-mcp") return driver.credentialSlots;
  const local = config.transport === "stdio";
  const names = items(local ? config.envKeys : config.headerKeys);
  return [
    ...(local ? [] : driver.credentialSlots),
    ...names.map((key) => ({
      slot: `${local ? "env" : "header"}:${key}`,
      label: key,
      required: true,
      secret: true,
      description: "",
    })),
  ];
}

type CredentialSlot = BotConnectorCredentialSlot & {
  readonly inactive?: boolean;
  readonly signIn?: boolean;
};

function credentialSlots(
  driver: BotConnectorCatalogEntry,
  config: Config,
  stored: readonly BotConnectionCredentialSummary[],
  oauth: boolean,
  gt: ReturnType<typeof useGT>,
): CredentialSlot[] {
  const slots = new Map<string, CredentialSlot>(
    activeCredentialSlots(driver, config).map((slot) => [slot.slot, slot]),
  );
  if (["github", "linear", "jira"].includes(driver.id) && !slots.has("webhook-secret")) {
    slots.set("webhook-secret", {
      slot: "webhook-secret",
      label: gt`Webhook secret`,
      description: gt`Verifies requests from this app when incoming events are enabled.`,
      secret: true,
      required: false,
    });
  }
  // The server resolves the OAuth client from credential slots, including custom endpoints.
  if (oauth) {
    const add = (slot: string, label: string, required = true) =>
      slots.set(slot, { slot, label, required, signIn: true, description: "", secret: true });
    add("oauth-client-id", gt`OAuth client ID`);
    add("oauth-client-secret", gt`OAuth client secret`, false);
    if (driver.kind !== "app") {
      add("oauth-issuer", gt`OAuth issuer URL`);
      add("oauth-authorization-endpoint", gt`Authorization endpoint`);
      add("oauth-token-endpoint", gt`Token endpoint`);
    }
  }
  // Keep old auth methods and removed headers available for explicit clearing.
  for (const { slot, configured } of stored) {
    if (!configured || slots.has(slot)) continue;
    slots.set(slot, {
      slot,
      label: driver.credentialSlots.find((entry) => entry.slot === slot)?.label ?? slot,
      description: gt`Stored for an earlier configuration. Clear this value if you no longer need it.`,
      required: false,
      secret: true,
      inactive: true,
    });
  }
  return [...slots.values()];
}

function FieldInput(props: {
  readonly label: string;
  readonly value: string;
  readonly disabled: boolean;
  readonly onChange: (value: string) => void;
  readonly placeholder?: string;
  readonly max?: number;
  readonly multiline?: boolean;
  readonly url?: boolean;
}) {
  return (
    <View className="gap-1.5 px-4 py-2">
      <Text className="text-sm font-t3-medium text-foreground-muted">{props.label}</Text>
      <TextInput
        accessibilityLabel={props.label}
        autoCapitalize="none"
        autoCorrect={false}
        maxLength={props.max}
        keyboardType={props.url ? "url" : "default"}
        multiline={props.multiline}
        editable={!props.disabled}
        placeholder={props.placeholder}
        value={props.value}
        onChangeText={props.onChange}
        className={
          props.multiline
            ? "min-h-24 text-base text-foreground"
            : "min-h-12 text-base text-foreground"
        }
      />
    </View>
  );
}

type OperationDraft = {
  readonly key: string;
  readonly operation: CustomHttpOperation;
  readonly query: string;
};
const createOperation = (operation: CustomHttpOperation): OperationDraft => ({
  key: uuidv4(),
  operation,
  query: operation.queryParams?.map((param) => param.name).join(", ") ?? "",
});

function httpOperations(drafts: readonly OperationDraft[]): CustomHttpOperation[] {
  return drafts.map(({ operation, query }) => ({
    ...operation,
    name: operation.name.trim(),
    pathTemplate: operation.pathTemplate.trim(),
    queryParams: items(query).map(
      (name) =>
        operation.queryParams?.find((param) => param.name === name) ?? {
          name,
          required: false,
          description: "",
        },
    ),
  }));
}

function HttpOperations({
  value,
  onChange,
  disabled,
}: {
  readonly value: readonly OperationDraft[];
  readonly onChange: (draft: readonly OperationDraft[]) => void;
  readonly disabled: boolean;
}) {
  const gt = useGT();
  const methods: readonly CustomHttpMethod[] = ["GET", "POST", "PUT", "PATCH", "DELETE"];
  return (
    <ListSection
      title={gt`HTTP operations`}
      footer={gt`Use Read-only for operations that never change data.`}
    >
      {value.map((draft) => {
        const { operation, key, query } = draft;
        const patch = (update: Partial<CustomHttpOperation>, nextQuery = query) =>
          onChange(
            value.map((item) =>
              item.key === key
                ? { key, operation: { ...operation, ...update }, query: nextQuery }
                : item,
            ),
          );
        return (
          <View key={key} className="border-b border-border-subtle py-2">
            <FieldInput
              label={gt`Operation name`}
              value={operation.name}
              disabled={disabled}
              max={128}
              onChange={(name) => patch({ name })}
            />
            <FieldInput
              label={gt`Description`}
              value={operation.description}
              disabled={disabled}
              max={2000}
              onChange={(description) => patch({ description })}
            />
            <BotMenuRow
              title={gt`Method`}
              options={methods.map((method) => ({ id: method, title: method }))}
              value={operation.method}
              selected={operation.method}
              disabled={disabled}
              onSelect={(method) => patch({ method: method as CustomHttpMethod, readOnly: false })}
            />
            <FieldInput
              label={gt`Path template`}
              value={operation.pathTemplate}
              disabled={disabled}
              placeholder="/items/{id}"
              max={1024}
              onChange={(pathTemplate) => patch({ pathTemplate })}
            />
            <FieldInput
              label={gt`Query parameter names`}
              value={query}
              disabled={disabled}
              placeholder={gt`Separate with commas`}
              onChange={(text) => patch({}, text)}
            />
            <ListToggleRow
              label={gt`Read-only`}
              value={operation.readOnly}
              disabled={disabled}
              onValueChange={(readOnly) => patch({ readOnly })}
            />
            <ListActionRow
              tone="danger"
              label={gt`Remove operation`}
              disabled={disabled}
              onPress={() => onChange(value.filter((item) => item.key !== key))}
            />
          </View>
        );
      })}
      <ListActionRow
        icon="plus"
        label={gt`Add operation`}
        disabled={disabled}
        onPress={() =>
          onChange([
            ...value,
            createOperation({
              name: "",
              description: "",
              method: "GET",
              pathTemplate: "/",
              readOnly: false,
            }),
          ])
        }
      />
    </ListSection>
  );
}

type SecretDraft = { readonly value: string; readonly source: string | null } | "clear";

function CredentialField({
  slot,
  saved,
  needsAuth,
  disabled,
  sources,
  onEdit,
}: {
  readonly slot: CredentialSlot;
  readonly saved: BotConnectionCredentialSummary | undefined;
  readonly needsAuth: boolean;
  readonly disabled: boolean;
  readonly sources: readonly SecretRequestSource[];
  readonly onEdit: (name: string, edit: SecretDraft | null) => void;
}) {
  const gt = useGT();
  const configured = saved?.configured === true;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Removing a named environment variable or header must discard the value entered for that slot.
  useEffect(() => () => onEdit(slot.slot, null), [slot.slot, onEdit]);
  const [mode, setMode] = useState<"keep" | "replace" | "clear">(configured ? "keep" : "replace");
  const [sourceId, setSourceId] = useState<string | null>(null);
  const source = sources.find((item) => item.id === sourceId);
  const badge =
    mode === "clear"
      ? gt`Clears on save`
      : needsAuth && saved?.source === "oauth"
        ? gt`Sign in again`
        : !configured
          ? gt`Not configured`
          : saved.source === "reference"
            ? "1Password"
            : gt`Configured`;
  const start = (next: typeof mode) => {
    onEdit(slot.slot, next === "clear" ? "clear" : null);
    setMode(next);
    setSourceId(null);
  };
  return (
    <View className="gap-2 border-b border-border-subtle px-4 py-3">
      <View className="flex-row flex-wrap items-center justify-between gap-2">
        <Text className="shrink text-base font-t3-medium text-foreground">
          {slot.required && slot.signIn
            ? gt`${{ field: slot.label }} (required for sign-in)`
            : slot.required
              ? gt`${{ field: slot.label }} (required)`
              : slot.label}
        </Text>
        <Chip label={badge} />
      </View>
      {slot.description ? (
        <Text className="text-sm text-foreground-muted">{slot.description}</Text>
      ) : null}
      {mode === "replace" ? (
        <>
          {sources.length > 0 ? (
            <BotMenuRow
              title={gt`Source`}
              selected={sourceId ?? ""}
              value={source?.label ?? gt`Value`}
              disabled={disabled}
              options={[
                { id: "", title: gt`Value` },
                ...sources.map((item) => ({ id: item.id, title: item.label })),
              ]}
              onSelect={(next) => {
                if ((next || null) !== sourceId) {
                  onEdit(slot.slot, null);
                  setSourceId(next || null);
                }
              }}
            />
          ) : null}
          <TextInput
            key={sourceId ?? ""}
            accessibilityLabel={source ? gt`${{ field: slot.label }} reference` : slot.label}
            placeholder={
              source?.referencePlaceholder ?? (configured ? gt`Enter a replacement` : slot.label)
            }
            secureTextEntry
            autoCapitalize="none"
            autoComplete="off"
            textContentType="none"
            importantForAutofill="no"
            autoCorrect={false}
            spellCheck={false}
            editable={!disabled}
            maxLength={source ? 511 - source.id.length : 16384}
            onChangeText={(value) => onEdit(slot.slot, value ? { value, source: sourceId } : null)}
          />
        </>
      ) : null}
      {configured ? (
        <View className="flex-row flex-wrap gap-2">
          {mode === "keep" ? (
            <>
              {!slot.inactive ? (
                <Button
                  size="compact"
                  label={gt`Rotate`}
                  accessibilityHint={slot.label}
                  disabled={disabled}
                  onPress={() => start("replace")}
                />
              ) : null}
              <Button
                size="compact"
                tone="text"
                label={gt`Clear`}
                accessibilityHint={slot.label}
                disabled={disabled}
                onPress={() => start("clear")}
              />
            </>
          ) : (
            <Button
              size="compact"
              label={gt`Keep existing`}
              accessibilityHint={slot.label}
              disabled={disabled}
              onPress={() => start("keep")}
            />
          )}
        </View>
      ) : null}
    </View>
  );
}

function useCredentialDraft() {
  const gt = useGT();
  const edits = useRef(new Map<string, SecretDraft>());
  const [version, setVersion] = useState(0);
  const [dirty, setDirty] = useState(false);
  const clear = useCallback(() => {
    edits.current.clear();
    setVersion((previous) => previous + 1);
    setDirty(false);
  }, []);
  // The inputs are uncontrolled. Remounting them also empties the native text buffers.
  useFocusEffect(
    useCallback(() => {
      const listener = AppState.addEventListener("change", (state) => {
        if (state !== "active") clear();
      });
      return () => {
        listener.remove();
        clear();
      };
    }, [clear]),
  );
  const edit = useCallback((slot: string, value: SecretDraft | null) => {
    if (value === null) edits.current.delete(slot);
    else edits.current.set(slot, value);
    setDirty(edits.current.size > 0);
  }, []);
  const writes = (
    slots: readonly BotConnectorCredentialSlot[],
    sources: readonly SecretRequestSource[],
  ) => {
    const drafts: BotConnectionCredentialDraft[] = [];
    for (const { slot } of slots) {
      const draft = edits.current.get(slot);
      if (!draft) continue;
      if (draft === "clear") drafts.push({ mode: "clear", slot });
      else if (draft.source === null) drafts.push({ mode: "replace", slot, value: draft.value });
      else {
        const source = sources.find((item) => item.id === draft.source);
        const ref = source && secretRequestReference(source, draft.value);
        if (!ref) {
          Dialog.alert(
            gt`Invalid secret reference`,
            source?.invalidReferenceMessage ?? gt`Choose a configured secret provider.`,
          );
          return null;
        }
        drafts.push({ mode: "reference", slot, reference: `${ref.provider}:${ref.reference}` });
      }
    }
    const writes = buildBotConnectionCredentialWrites(drafts);
    if (!writes) Dialog.alert(gt`Check the credential values. Save up to 32 changes at a time.`);
    return writes;
  };
  return { version, dirty, clear, edit, writes };
}

function OAuth({
  session,
  connection,
  callback,
  onStart,
  dirty,
}: {
  readonly session: ConnectionSession;
  readonly connection: BotConnectionSummary | undefined;
  readonly callback: ReturnType<typeof oauthCallback>;
  readonly onStart: () => void;
  readonly dirty: boolean;
}) {
  const gt = useGT();
  const { busy, api, change } = session;
  const [state, setState] = useState<BotConnectionOAuthStatus["state"]>("idle");
  const id = connection?.id;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- The server receives the browser callback. A refresh also runs when the app returns to the foreground.
  useEffect(() => {
    if (!connection) return;
    let active = true;
    void api.oauthStatus({ connectionId: connection.id }).then(
      (result) => {
        if (active) setState(result.state);
      },
      () => {
        if (active) setState("error");
      },
    );
    return () => {
      active = false;
    };
  }, [api, connection]);
  const connected =
    state === "connected" ||
    connection?.credentials.some((slot) => slot.configured && slot.source === "oauth");
  const again = state === "error" || connection?.status === "needs-auth";
  return (
    <View className="gap-2 border-b border-border-subtle px-4 py-3">
      <View className="flex-row flex-wrap items-center gap-2">
        <Text className="text-base font-t3-medium text-foreground">{gt`Browser sign-in`}</Text>
        <Chip
          label={
            state === "pending"
              ? gt`Waiting for sign-in`
              : again
                ? gt`Sign in again`
                : connected
                  ? gt`Configured`
                  : gt`Not configured`
          }
        />
      </View>
      <Text className="text-sm font-t3-medium text-foreground">{gt`OAuth callback URL`}</Text>
      <Text selectable className="text-sm text-foreground-muted">
        {callback?.url ?? gt`Unavailable`}
      </Text>
      {!callback?.canSignIn ? (
        <Text
          accessibilityRole="alert"
          className="rounded-xl bg-warning p-3 text-sm text-warning-foreground"
        >
          {gt`To sign in on this device, configure a reachable HTTPS callback URL on the server. You can also sign in from the desktop app or use a token or API key if supported.`}
        </Text>
      ) : null}
      {state === "pending" && id ? (
        <>
          {callback?.canSignIn ? (
            <Text className="text-sm text-foreground-muted">{gt`Complete sign-in in your browser, then return here.`}</Text>
          ) : null}
          <View className="flex-row flex-wrap gap-2">
            <Button
              size="compact"
              label={gt`Check status`}
              disabled={busy}
              onPress={() => void session.refresh()}
            />
            <Button
              size="compact"
              label={gt`Cancel sign-in`}
              disabled={busy}
              onPress={() => void change(() => api.cancelOAuth({ connectionId: id }))}
            />
          </View>
        </>
      ) : (
        <View className="flex-row flex-wrap gap-2">
          <Button
            size="compact"
            label={
              dirty || !id
                ? gt`Save and sign in`
                : again || connected
                  ? gt`Sign in again`
                  : gt`Sign in`
            }
            disabled={busy || !callback?.canSignIn}
            onPress={onStart}
          />
          {connected && id ? (
            <Button
              size="compact"
              label={gt`Disconnect`}
              disabled={busy}
              onPress={() =>
                void Dialog.confirm({
                  title: gt`Disconnect this account?`,
                  message: gt`This bot will lose access to the signed-in account.`,
                  confirmText: gt`Disconnect`,
                  destructive: true,
                  onConfirm: () => void change(() => api.disconnectOAuth({ connectionId: id })),
                })
              }
            />
          ) : null}
        </View>
      )}
    </View>
  );
}

type AccessDraft = {
  readonly scopes: readonly BotConnectionScope[];
  readonly writes: BotConnectionWritePolicy;
  readonly groups: string;
  readonly destinations: string;
  readonly operations: string;
  readonly restricted: boolean;
};

function accessDraft(permissions: BotConnectionPermissions): AccessDraft {
  return {
    scopes: permissions.scopes,
    writes: permissions.writes,
    groups: permissions.allowedGroupIds.join(", "),
    destinations: permissions.allowedDestinations.join(", "),
    operations: permissions.operations.join(", "),
    restricted: permissions.operations.length > 0,
  };
}

function Permissions({
  value,
  onChange,
  disabled,
  driver,
  tools,
  operations,
}: {
  readonly value: AccessDraft;
  readonly onChange: (draft: AccessDraft) => void;
  readonly disabled: boolean;
  readonly driver: BotConnectorCatalogEntry;
  readonly tools: readonly BotConnectionOperationSchema[];
  readonly operations: readonly CustomHttpOperation[];
}) {
  const gt = useGT();
  const scopes: Record<BotConnectionScope, string> = {
    chat: gt`Chat`,
    task: gt`Task`,
    routine: gt`Routine`,
    group: gt`Group`,
    inbound: gt`Inbound`,
  };
  const writeLabels = { deny: gt`Deny`, ask: gt`Ask`, allow: gt`Allow` };
  const allowed = items(value.operations);
  const names =
    driver.kind === "http"
      ? operations.map((op) => op.name).filter(Boolean)
      : tools.length
        ? tools.map((tool) => tool.name)
        : driver.kind === "mcp"
          ? []
          : driver.defaultOperations;
  const patch = (change: Partial<AccessDraft>) => onChange({ ...value, ...change });
  return (
    <>
      <ListSection title={gt`Permissions`}>
        {(["chat", "task", "routine", "group", "inbound"] as const).map((scope) => (
          <ListToggleRow
            key={scope}
            label={scopes[scope]}
            value={value.scopes.includes(scope)}
            disabled={disabled || (scope === "inbound" && !driver.supportsInbound)}
            onValueChange={(enabled) =>
              patch({
                scopes: enabled
                  ? [...value.scopes, scope]
                  : value.scopes.filter((entry) => entry !== scope),
              })
            }
          />
        ))}
        {value.scopes.includes("group") ? (
          <>
            <FieldInput
              label={gt`Allowed group IDs`}
              placeholder={gt`Separate with commas`}
              disabled={disabled}
              value={value.groups}
              onChange={(groups) => patch({ groups })}
            />
            <Text className="px-4 pb-3 text-sm text-foreground-muted">{gt`Only listed groups can use this connection.`}</Text>
          </>
        ) : null}
        <BotMenuRow
          title={gt`Write policy`}
          value={writeLabels[value.writes]}
          selected={value.writes}
          disabled={disabled}
          options={Object.entries(writeLabels).map(([id, title]) => ({ id, title }))}
          description={
            value.writes === "deny"
              ? gt`Block writes.`
              : value.writes === "ask"
                ? gt`Require approval before writing.`
                : gt`Send writes without asking.`
          }
          onSelect={(writes) => patch({ writes: writes as BotConnectionWritePolicy })}
        />
        <FieldInput
          label={gt`Allowed destinations`}
          placeholder={gt`Separate with commas`}
          value={value.destinations}
          disabled={disabled}
          onChange={(destinations) => patch({ destinations })}
        />
        <Text className="px-4 pb-4 text-sm text-foreground-muted">{gt`Leave blank to allow all destinations the connection can reach.`}</Text>
      </ListSection>
      <ListSection title={gt`Operations`}>
        <ListToggleRow
          label={gt`Restrict operations`}
          description={
            value.restricted
              ? gt`Only allow the operations you select.`
              : gt`All available operations follow the write policy.`
          }
          value={value.restricted}
          disabled={disabled}
          onValueChange={(restricted) => {
            if (restricted || !allowed.length) return patch({ restricted });
            void Dialog.confirm({
              title: gt`Allow all operations?`,
              message: gt`The bot can also use future operations. The write policy still applies.`,
              confirmText: gt`Allow all`,
              onConfirm: () => patch({ restricted: false }),
            });
          }}
        />
        {value.restricted ? (
          <>
            <FieldInput
              label={gt`Allowed operation names`}
              placeholder={gt`Separate with commas`}
              disabled={disabled}
              value={value.operations}
              onChange={(text) => patch({ operations: text })}
            />
            {[...new Set(names)].map((name) => {
              const tool = tools.find((entry) => entry.name === name);
              return (
                <ListToggleRow
                  key={name}
                  label={name}
                  description={
                    tool
                      ? tool.destructive
                        ? gt`Destructive`
                        : tool.readOnly
                          ? gt`Read-only`
                          : gt`Write`
                      : undefined
                  }
                  value={allowed.includes(name)}
                  disabled={disabled}
                  onValueChange={(include) =>
                    patch({
                      operations: (include
                        ? [...allowed, name]
                        : allowed.filter((entry) => entry !== name)
                      ).join(", "),
                    })
                  }
                />
              );
            })}
          </>
        ) : (
          tools.map((tool) => (
            <View key={tool.name} className="gap-1 border-t border-border-subtle px-4 py-3">
              <Text selectable className="text-base font-t3-medium text-foreground">
                {tool.name}
              </Text>
              <Text className="text-sm text-foreground-muted">
                {tool.destructive ? gt`Destructive` : tool.readOnly ? gt`Read-only` : gt`Write`}
              </Text>
            </View>
          ))
        )}
      </ListSection>
    </>
  );
}

export function BotConnectionEditorScreen({ route }: StaticScreenProps<BotConnectionEditorParams>) {
  const gt = useGT();
  const params = route.params;
  return (
    <ConnectionSheet
      key={JSON.stringify([params.environmentId, params.agentId, params.connectionId])}
      params={params}
      view="editor"
      title={params.connectionId ? gt`Edit connection` : gt`Connect App or MCP`}
    >
      {(session) => <Editor session={session} params={params} />}
    </ConnectionSheet>
  );
}

function Editor({
  session,
  params,
}: {
  readonly session: ConnectionSession;
  readonly params: BotConnectionEditorParams;
}) {
  const gt = useGT();
  const { api, status } = session;
  const [picked, setPicked] = useState<BotConnectorCatalogEntry>();
  const [catalog, setCatalog] =
    useState<readonly BotConnectorCatalogEntry[]>(BOT_CONNECTOR_CATALOG);
  const [reloaded, setReloaded] = useState<BotConnectionSummary>();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Prefer the connected server's catalog, including its credential slots.
  useEffect(() => {
    let active = true;
    void api.catalog({}).then(
      (entries) => {
        if (active && entries.length) setCatalog(entries);
      },
      () => {},
    );
    return () => {
      active = false;
    };
  }, [api]);
  const existing = status.connections.find(
    (item) => item.id === (params.connectionId ?? reloaded?.id),
  );
  const driver = existing ? botConnectionDriver(existing.driver, catalog) : picked;
  if (!driver || (params.connectionId && !existing)) {
    return (
      <ConnectionFrame title={gt`Connect App or MCP`} subtitle={params.name} busy={session.busy}>
        {params.connectionId ? (
          <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
            {existing ? gt`This connector is unavailable.` : gt`This connection no longer exists.`}
          </Text>
        ) : (
          <ConnectorPicker catalog={catalog} onPick={setPicked} />
        )}
      </ConnectionFrame>
    );
  }
  return (
    <ConnectionForm
      key={JSON.stringify([reloaded?.revision, driver.id])}
      driver={driver}
      initial={existing}
      session={session}
      params={params}
      onReload={setReloaded}
    />
  );
}

function ConnectionForm({
  driver,
  initial,
  session,
  params,
  onReload,
}: {
  readonly driver: BotConnectorCatalogEntry;
  readonly initial: BotConnectionSummary | undefined;
  readonly session: ConnectionSession;
  readonly params: BotConnectionEditorParams;
  readonly onReload: (updated: BotConnectionSummary) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const { status, api, busy, change, environmentId } = session;
  const server = useEnvironmentServerConfig(environmentId);
  const sources = configuredSecretSources(server?.settings.secretProviders ?? {}, m);
  const [saved, setSaved] = useState(initial);
  const [name, setName] = useState(initial?.name ?? driver.name);
  const [enabled, setEnabled] = useState(initial?.enabled ?? true);
  const [config, setConfig] = useState<Config>(
    () =>
      initial?.config ??
      (driver.kind === "mcp"
        ? { transport: "http" }
        : driver.kind === "http"
          ? { authType: "none", defaultHeaders: {} }
          : {}),
  );
  const [operations, setOperations] = useState<readonly OperationDraft[]>(() => {
    const decoded = decodeHttpOperations(initial?.config.operations);
    return decoded._tag === "Some" ? decoded.value.map(createOperation) : [];
  });
  const [access, setAccess] = useState(() =>
    accessDraft(
      initial?.permissions ??
        defaultBotConnectionPermissions(driver.kind, driver.defaultOperations),
    ),
  );
  const [tools, setTools] = useState<readonly BotConnectionOperationSchema[]>([]);
  const [edited, setEdited] = useState(false);
  const secrets = useCredentialDraft();
  const dirty = edited || secrets.dirty;
  const latest = status.connections.find((item) => item.id === saved?.id);
  const current = saved && latest && latest.revision >= saved.revision ? latest : saved;
  const updated = saved && latest && latest.revision > saved.revision ? latest : null;
  const conflict = dirty && updated;
  const locked = busy || !!updated;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- OAuth callbacks and updates from other devices can advance a clean form's saved revision.
  useEffect(() => {
    if (updated && !dirty && !busy) onReload(updated);
  }, [busy, dirty, onReload, updated]);
  const fields = customFields(driver.id, config, gt);
  const launch = driver.kind === "mcp" && config.transport === "stdio" ? stdioLaunch(config) : null;
  const commandApproved =
    launch !== null &&
    config.commandApproved === true &&
    config.commandApprovalDigest === computeStdioLaunchDigest(launch);
  const oauth =
    driver.authModes.includes("oauth") &&
    !launch &&
    (driver.kind !== "http" || config.authType === "oauth");
  const callback = oauth
    ? oauthCallback(session.availability.oauthCallbackBaseUrl, driver.id)
    : null;
  const slots = credentialSlots(driver, config, current?.credentials ?? [], oauth, gt);
  const [oauthSettings, setOAuthSettings] = useState(false);
  const [oauthScopes, setOAuthScopes] = useState("");
  const showOAuthSettings =
    oauth && (driver.id === "google" || driver.kind === "http" || oauthSettings);
  const authLabels: Record<CustomHttpAuthType, string> = {
    none: gt`None`,
    bearer: gt`Bearer token`,
    "api-key": gt`API key`,
    basic: gt`Basic`,
    oauth: "OAuth",
  };
  const transports: Record<CustomMcpTransport, string> = {
    stdio: "stdio",
    http: "HTTP",
    sse: "SSE",
  };
  const http = httpOperations(operations);
  const update = (key: string, value: string | boolean) => {
    setEdited(true);
    setTools([]);
    if (key === "transport" || key === "authType") secrets.clear();
    setConfig({
      ...config,
      [key]: value,
      ...(key === "transport" || launch
        ? { commandApproved: false, commandApprovalDigest: undefined }
        : {}),
    });
  };

  const run = (action: "save" | "test" | "discover" | "oauth") => {
    if (locked || (action === "oauth" && !callback?.canSignIn)) return;
    if (saved && !dirty && action === "save") {
      navigation.goBack();
      return;
    }
    if (launch && !commandApproved) {
      Dialog.alert(gt`Review and approve the command before continuing.`);
      return;
    }
    const next: Record<string, unknown> = launch
      ? {
          transport: "stdio",
          ...launch,
          commandApproved,
          commandApprovalDigest: config.commandApprovalDigest,
        }
      : normalizeConfig(fields, config, driver.id);
    if (driver.kind === "http") next.operations = http;
    const permissions = {
      scopes: access.scopes,
      writes: access.writes,
      allowedGroupIds: items(access.groups),
      allowedDestinations: items(access.destinations),
      operations: access.restricted ? items(access.operations) : [],
    };
    const form = {
      name: name.trim(),
      kind: driver.kind,
      driver: driver.id,
      enabled,
      config: next,
      permissions,
    };
    const persist = !saved || dirty;
    if (persist) {
      const missing = fields.find((field) => field.required && !next[field.key]);
      if (!name.trim() || missing) {
        Dialog.alert(gt`Enter ${{ field: missing?.label ?? gt`a connection name` }}.`);
        return;
      }
      if (access.restricted && !permissions.operations.length) {
        Dialog.alert(gt`Choose at least one operation or turn off Restrict operations.`);
        return;
      }
      const issue =
        driver.kind === "http" && http.length === 0
          ? "invalid-operation"
          : validateBotConnectionForm(form);
      if (issue) {
        Dialog.alert(formIssueMessage(issue, driver.id, gt));
        return;
      }
    }

    void change(async (isCurrent) => {
      let connection = saved;
      const credentials = persist ? secrets.writes(slots, sources) : [];
      if (!credentials) return;
      const scopes = items(driver.id === "google" ? config.scopes : oauthScopes);
      if (action === "oauth") {
        const missing = slots.find((field) => {
          if (!field.signIn || !field.required) return false;
          const edit = credentials.find((item) => item.slot === field.slot);
          return edit
            ? edit._tag === "clear"
            : !current?.credentials.some((item) => item.slot === field.slot && item.configured);
        });
        if (missing) {
          setOAuthSettings(true);
          Dialog.alert(gt`Enter ${{ field: missing.label }} under Credentials before signing in.`);
          return;
        }
        if (scopes.some((scope) => scope.length > 128)) {
          Dialog.alert(gt`Use up to 128 characters per OAuth scope.`);
          return;
        }
      }
      if (persist) {
        secrets.clear();
        connection = await api.save({
          ...(saved ? { id: saved.id, expectedRevision: saved.revision } : {}),
          agentId: status.agentId,
          projectId: saved ? saved.projectId : ProjectId.make(params.projectId),
          ...form,
          ...(credentials.length ? { credentials } : {}),
        });
        if (!isCurrent()) return;
        setSaved(connection);
        setEdited(false);
      }
      if (!connection) return;
      const { id } = connection;
      if (action === "save") navigation.goBack();
      if (action === "test") {
        const result = await api.test({ id });
        if (!isCurrent()) return;
        setSaved(result.connection);
        Dialog.alert(
          connection.name,
          result.ok ? gt`Connection successful.` : (result.errorCode ?? gt`Connection failed.`),
        );
      }
      if (action === "discover") {
        const discovered = await api.discoverTools({ id });
        if (!isCurrent()) return;
        setTools(discovered);
        Dialog.alert(
          discovered.length
            ? gt`Tools discovered: ${{ count: discovered.length }}`
            : gt`No tools found.`,
          discovered.length
            ? gt`Review the list under Operations and choose what the bot can use.`
            : undefined,
        );
      }
      if (action === "oauth" && callback) {
        const result = await api.startOAuth({
          id,
          remoteClient: true,
          redirectUri: callback.url,
          ...(scopes.length ? { scopes } : {}),
        });
        if (!isCurrent()) return;
        const url = result.authorizationUrl;
        if (
          result.state !== "connected" &&
          (result.state !== "pending" ||
            !url ||
            !validSignInUrl(url, callback.url) ||
            !(await tryOpenExternalUrl(url, "provider-auth"))) &&
          isCurrent()
        ) {
          Dialog.alert(
            gt`Couldn’t open sign-in.`,
            gt`Check this connector’s settings and try again.`,
          );
        }
      }
    });
  };
  const remove = () => {
    if (!saved) return;
    void Dialog.confirm({
      title: gt`Delete ${{ name: saved.name }}?`,
      message: gt`This removes the bot’s connection, credentials and incoming event bindings.`,
      confirmText: gt`Delete`,
      destructive: true,
      onConfirm: () =>
        void change(async (isCurrent) => {
          await api.remove({ id: saved.id });
          if (isCurrent()) navigation.goBack();
        }),
    });
  };

  const credentialField = (slot: CredentialSlot) => (
    <CredentialField
      key={JSON.stringify([secrets.version, slot.slot, slot.inactive, saved?.secretRevision])}
      slot={slot}
      saved={current?.credentials.find((entry) => entry.slot === slot.slot)}
      needsAuth={current?.status === "needs-auth"}
      disabled={locked}
      sources={sources}
      onEdit={secrets.edit}
    />
  );

  return (
    <ConnectionFrame
      title={driver.name}
      subtitle={params.name}
      busy={busy}
      confirm={{
        label: gt`Save`,
        onPress: () => run("save"),
        disabled: locked,
        loading: busy,
      }}
    >
      {conflict ? (
        <View className="gap-2 rounded-2xl bg-warning p-4">
          <Text accessibilityRole="alert" className="text-sm text-warning-foreground">
            {gt`This connection changed. Reload the saved settings before editing. Your unsaved changes will be discarded.`}
          </Text>
          <Button label={gt`Reload`} disabled={busy} onPress={() => onReload(conflict)} />
        </View>
      ) : null}
      <ListSection title={gt`Connection`}>
        {current ? (
          <View className="gap-1 px-4 pt-3">
            <ConnectionStatus connection={current} />
            {current.lastCheckedAt ? (
              <Text className="text-xs text-foreground-muted">{gt`Last checked ${{ time: new Date(current.lastCheckedAt).toLocaleString() }}`}</Text>
            ) : null}
          </View>
        ) : null}
        <FieldInput
          label={gt`Name`}
          max={120}
          value={name}
          disabled={locked}
          onChange={(text) => {
            setName(text);
            setEdited(true);
          }}
        />
        <ListToggleRow
          label={gt`Enabled`}
          value={enabled}
          disabled={locked}
          onValueChange={(value) => {
            setEnabled(value);
            setEdited(true);
          }}
        />
      </ListSection>

      <ListSection title={gt`Configuration`}>
        {driver.kind === "http" ? (
          <BotMenuRow
            title={gt`Authentication`}
            value={authLabels[config.authType as CustomHttpAuthType]}
            selected={fieldText(config.authType)}
            options={Object.entries(authLabels).map(([id, title]) => ({ id, title }))}
            disabled={locked}
            onSelect={(value) => update("authType", value)}
          />
        ) : driver.kind === "mcp" ? (
          <BotMenuRow
            title={gt`Transport`}
            value={transports[config.transport as CustomMcpTransport]}
            selected={fieldText(config.transport)}
            options={Object.entries(transports).map(([id, title]) => ({ id, title }))}
            disabled={locked}
            onSelect={(value) => update("transport", value)}
          />
        ) : null}
        {fields.map((field) =>
          field.kind === "toggle" ? (
            <ListToggleRow
              key={field.key}
              label={field.label}
              description={
                field.key === "allowPrivateNetwork"
                  ? gt`Only allow access to private addresses for servers you trust.`
                  : undefined
              }
              value={config[field.key] === true}
              disabled={locked}
              onValueChange={(value) => update(field.key, value)}
            />
          ) : (
            <FieldInput
              key={field.key}
              label={field.required ? gt`${{ field: field.label }} (required)` : field.label}
              value={fieldText(config[field.key], field.kind === "args" ? "\n" : ", ")}
              multiline={field.kind === "args"}
              url={field.kind === "url"}
              placeholder={
                field.kind === "url"
                  ? field.key === "siteUrl"
                    ? "https://team.atlassian.net"
                    : "https://"
                  : field.kind === "list"
                    ? gt`Separate with commas`
                    : undefined
              }
              max={
                field.max ??
                (field.kind === "url"
                  ? 2048
                  : field.kind === "args" || field.kind === "list"
                    ? 16384
                    : 128)
              }
              disabled={locked}
              onChange={(value) => update(field.key, value)}
            />
          ),
        )}
        {launch ? (
          <ListToggleRow
            label={gt`Approve this command`}
            description={gt`This runs on your computer as your OS user. Check the command, arguments, directory and environment names. Enter secrets below, never in arguments.`}
            value={commandApproved}
            disabled={locked || !launch.command}
            onValueChange={(value) => {
              setEdited(true);
              setConfig({
                ...config,
                commandApproved: value,
                commandApprovalDigest: value ? computeStdioLaunchDigest(launch) : undefined,
              });
            }}
          />
        ) : null}
      </ListSection>
      {driver.kind === "http" ? (
        <HttpOperations
          value={operations}
          disabled={locked}
          onChange={(value) => {
            setOperations(value);
            setEdited(true);
          }}
        />
      ) : null}

      {slots.length || oauth ? (
        <ListSection
          title={gt`Credentials`}
          footer={gt`Stored values are never shown. Save to apply replacements or clear a credential.`}
        >
          {slots.filter((slot) => !slot.signIn).map(credentialField)}
          {oauth && !conflict ? (
            <OAuth
              session={session}
              connection={current}
              callback={callback}
              dirty={dirty}
              onStart={() => run("oauth")}
            />
          ) : null}
          {oauth && !showOAuthSettings ? (
            <ListActionRow
              label={gt`OAuth settings`}
              disabled={locked}
              onPress={() => setOAuthSettings(true)}
            />
          ) : null}
          {showOAuthSettings ? (
            <>
              <Text className="px-4 pt-3 text-sm text-foreground-muted">
                {gt`For browser sign-in, use your OAuth app’s client details. Your browser must be able to reach the callback address on this computer.`}
              </Text>
              {driver.id !== "google" ? (
                <FieldInput
                  label={gt`OAuth scopes`}
                  placeholder={gt`Separate with commas`}
                  value={oauthScopes}
                  disabled={locked}
                  onChange={setOAuthScopes}
                />
              ) : null}
              {slots.filter((slot) => slot.signIn).map(credentialField)}
            </>
          ) : null}
        </ListSection>
      ) : null}

      <Permissions
        driver={driver}
        value={access}
        operations={http}
        tools={tools}
        onChange={(value) => {
          setAccess(value);
          setEdited(true);
        }}
        disabled={locked}
      />
      <View className="gap-3">
        <Button
          tone="primary"
          fullWidth
          label={gt`Save`}
          disabled={locked}
          onPress={() => run("save")}
        />
        <Button
          fullWidth
          label={dirty || !saved ? gt`Save and test connection` : gt`Test connection`}
          disabled={locked || !enabled}
          onPress={() => run("test")}
        />
        {driver.supportsToolDiscovery ? (
          <Button
            fullWidth
            label={dirty || !saved ? gt`Save and discover tools` : gt`Discover tools`}
            disabled={locked || !enabled}
            onPress={() => run("discover")}
          />
        ) : null}
      </View>
      {saved ? (
        <ListSection>
          <ListActionRow
            tone="danger"
            label={gt`Delete connection`}
            disabled={locked}
            onPress={remove}
          />
        </ListSection>
      ) : null}
    </ConnectionFrame>
  );
}
