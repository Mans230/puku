import { buildBotConnectionCredentialWrite } from "@t3tools/tasks-client/botConnections";
import type { BotConnectionsRpcClient } from "@t3tools/tasks-client/rpc";
import type {
  BotConnectionCredentialSummary,
  BotConnectionCredentialWrite,
  BotConnectionOAuthStatus,
  BotConnectionSummary,
  BotConnectorCatalogEntry,
  BotConnectorCredentialSlot,
} from "@t3tools/tasks-contracts/v1";
import { useGT } from "gt-react";
import { CheckIcon, CopyIcon, ExternalLinkIcon } from "lucide-react";
import { useEffect, useImperativeHandle, useRef, useState, type Ref } from "react";

import { Badge } from "../../../../../apps/web/src/components/ui/badge.tsx";
import { Button } from "../../../../../apps/web/src/components/ui/button.tsx";
import { Input } from "../../../../../apps/web/src/components/ui/input.tsx";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../../../../../apps/web/src/components/ui/select.tsx";
import { useCopyToClipboard } from "../../../../../apps/web/src/hooks/useCopyToClipboard.ts";
import { useStableCallback } from "../../../../../apps/web/src/hooks/useStableCallback.ts";
import { ensureLocalApi } from "../../../../../apps/web/src/localApi.ts";
import { connectorName } from "./ConnectionCatalog.tsx";
import { ConnectionListField } from "./ConnectionPermissions.tsx";

type Mode = BotConnectionCredentialWrite["_tag"];
type CredentialSlot = BotConnectorCredentialSlot & { readonly signIn?: boolean };
type CredentialsRead =
  | { readonly writes: BotConnectionCredentialWrite[] }
  | { readonly error: string };

export interface CredentialsHandle {
  readonly read: (signingIn: boolean) => CredentialsRead;
  readonly clear: (options?: { readonly keepScopes: boolean }) => void;
}

function slotsFor(
  driver: BotConnectorCatalogEntry,
  config: Readonly<Record<string, unknown>>,
  stored: readonly BotConnectionCredentialSummary[],
  supportsOAuth: boolean,
  gt: ReturnType<typeof useGT>,
) {
  const copy: Record<string, readonly [string, string?]> = {
    "bot-token": [
      gt`Bot token`,
      driver.id === "slack" ? gt`Use the bot token that starts with xoxb-.` : "",
    ],
    "signing-secret": [gt`Signing secret`, gt`Verifies incoming Slack events and interactions.`],
    "app-token": [gt`App-level token`, gt`Use an xapp- token for Socket Mode.`],
    "public-key": [gt`Public key`, gt`Verifies incoming Discord interactions.`],
    "webhook-secret": [gt`Webhook secret`, gt`Verifies incoming webhook requests.`],
    token:
      driver.kind === "mcp"
        ? [gt`Token`, gt`Sent to the remote MCP server as a bearer token.`]
        : [gt`Access token`, gt`Use a token authorized for the selected repositories.`],
    "api-key": [
      gt`API key`,
      driver.kind === "mcp" ? gt`Sent to the remote MCP server in X-API-Key.` : "",
    ],
    email: [gt`Account email`, gt`Use the Atlassian account associated with this API token.`],
    "api-token": [driver.id === "notion" ? gt`Integration token` : gt`API token`],
    "oauth-token": [gt`OAuth token`],
    "bearer-token": [gt`Bearer token`],
    username: [gt`Username`],
    password: [gt`Password`],
  };
  const slots = new Map<string, CredentialSlot>();
  for (const item of driver.credentialSlots) {
    const [label, description = ""] = copy[item.slot] ?? [item.label, item.description];
    slots.set(item.slot, { ...item, label, description });
  }
  const add = (slot: string, label: string, description = "", required = false) => {
    if (!slots.has(slot)) slots.set(slot, { slot, label, description, required, secret: true });
  };
  if (driver.id === "custom-mcp") {
    const stdio = config.transport === "stdio";
    const keys = stdio ? config.envKeys : config.headerKeys;
    if (Array.isArray(keys)) {
      for (const key of keys) {
        if (typeof key !== "string" || !key) continue;
        if (stdio) add(`env:${key}`, gt`Environment variable ${{ key }}`, "", true);
        else add(`header:${key}`, gt`Header ${{ key }}`, "", key.toLowerCase() !== "x-api-key");
      }
    }
  }
  if (driver.id === "github" || driver.id === "linear" || driver.id === "jira") {
    add("webhook-secret", gt`Webhook secret`, gt`Verifies incoming webhook requests.`);
  }
  if (supportsOAuth) {
    const oauth = (slot: string, label: string, required = true) =>
      slots.set(slot, { slot, label, required, signIn: true, description: "", secret: true });
    oauth("oauth-client-id", gt`OAuth client ID`);
    oauth("oauth-client-secret", gt`OAuth client secret`, false);
    if (driver.id === "custom-http" || driver.id === "custom-mcp") {
      oauth("oauth-issuer", gt`OAuth issuer URL`);
      oauth("oauth-authorization-endpoint", gt`Authorization endpoint`);
      oauth("oauth-token-endpoint", gt`Token endpoint`);
    }
  }
  // Credentials for a removed custom header or variable can still be cleared.
  for (const item of stored) if (item.configured) add(item.slot, item.slot);
  return [...slots.values()];
}

// Uncontrolled inputs keep values out of React snapshots, including the dialog's retained children.
function eraseOnDetach(input: HTMLInputElement | null) {
  if (input)
    return () => {
      input.value = "";
    };
}

function CredentialStatus({
  stored,
  needsAuth,
}: {
  readonly stored: BotConnectionCredentialSummary | undefined;
  readonly needsAuth: boolean;
}) {
  const gt = useGT();
  if (needsAuth && stored?.source === "oauth")
    return <Badge variant="warning">{gt`Sign in again`}</Badge>;
  if (!stored?.configured) return <Badge variant="secondary">{gt`Not configured`}</Badge>;
  if (stored.source === "reference")
    return <Badge variant="info">{gt`1Password / reference`}</Badge>;
  return <Badge variant="success">{gt`Configured`}</Badge>;
}

function credentialValue(form: HTMLFormElement | null, slot: string) {
  const input = form?.elements.namedItem(`credential-${slot}`);
  return input instanceof HTMLInputElement ? input.value : "";
}

function readCredentials(
  form: HTMLFormElement | null,
  slots: readonly CredentialSlot[],
  modes: Readonly<Record<string, Mode>>,
  stored: readonly BotConnectionCredentialSummary[],
  signingIn: boolean,
  gt: ReturnType<typeof useGT>,
): CredentialsRead {
  const writes: BotConnectionCredentialWrite[] = [];
  for (const { slot, label, signIn, required } of slots) {
    const value = credentialValue(form, slot);
    const mode = modes[slot] ?? (value ? "replace" : "keep");
    if (
      signingIn &&
      signIn &&
      required &&
      (mode === "clear" ||
        (mode === "keep" && !stored.some((item) => item.slot === slot && item.configured)))
    ) {
      return { error: gt`Enter ${{ label }} before signing in.` };
    }
    if (mode === "keep") continue;
    const write = buildBotConnectionCredentialWrite({
      slot,
      mode,
      ...(mode === "reference" ? { reference: value } : { value }),
    });
    if (!write) {
      return {
        error:
          mode === "reference"
            ? gt`Enter a provider and a reference for ${{ label }}, such as 1password:op://vault/item/field.`
            : gt`Enter a valid value for ${{ label }} or choose Keep unchanged.`,
      };
    }
    writes.push(write);
  }
  return { writes };
}

export function ConnectionCredentials({
  ref,
  driver,
  connection,
  config,
  client,
  callbackUrl,
  disabled,
  active,
  onDirtyChange,
  onStart,
  onChanged,
}: {
  readonly ref: Ref<CredentialsHandle>;
  readonly driver: BotConnectorCatalogEntry;
  readonly connection: BotConnectionSummary | null;
  readonly config: Readonly<Record<string, unknown>>;
  readonly client: BotConnectionsRpcClient;
  readonly callbackUrl: string | null;
  readonly disabled: boolean;
  readonly active: boolean;
  readonly onDirtyChange: (dirty: boolean) => void;
  readonly onStart: (scopes: readonly string[]) => Promise<BotConnectionOAuthStatus | undefined>;
  readonly onChanged: () => void;
}) {
  const gt = useGT();
  const form = useRef<HTMLFormElement>(null);
  const [modes, setModes] = useState<Record<string, Mode>>({});
  const [oauthScopes, setOAuthScopes] = useState<readonly string[]>([]);
  const supportsOAuth =
    driver.authModes.includes("oauth") &&
    (driver.kind !== "http" || config.authType === "oauth") &&
    (driver.kind !== "mcp" || config.transport !== "stdio");
  const stored = connection?.credentials ?? [];
  const slots = slotsFor(driver, config, stored, supportsOAuth, gt);
  const reportEdits = (nextModes = modes, scopes = oauthScopes) => {
    onDirtyChange(
      scopes.length > 0 ||
        slots.some(({ slot }) => {
          const mode = nextModes[slot];
          return mode ? mode !== "keep" : !!credentialValue(form.current, slot);
        }),
    );
  };
  const clear: CredentialsHandle["clear"] = (options) => {
    form.current?.reset();
    setModes({});
    if (!options?.keepScopes) setOAuthScopes([]);
  };
  useImperativeHandle(ref, () => ({
    read: (signingIn) => readCredentials(form.current, slots, modes, stored, signingIn, gt),
    clear,
  }));
  const renderSlot = ({ slot, label, description, required, secret, signIn }: CredentialSlot) => {
    const saved = stored.find((item) => item.slot === slot);
    const mode = modes[slot] ?? (saved?.configured ? "keep" : "replace");
    const actions: Record<Mode, string> = {
      keep: gt`Keep unchanged`,
      replace: saved?.configured ? gt`Replace` : gt`Enter value`,
      reference: gt`Secret reference`,
      clear: gt`Clear`,
    };
    return (
      <div key={slot} className="space-y-2 py-3 first:pt-0 last:pb-0">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <span className="font-medium wrap-anywhere">{label}</span>
            {required && (
              <span className="text-xs text-muted-foreground">
                {signIn
                  ? gt`Required for sign-in`
                  : supportsOAuth && driver.kind === "app" && slot !== "signing-secret"
                    ? gt`Required for manual setup`
                    : gt`Required`}
              </span>
            )}
            {signIn && !required && (
              <span className="text-xs text-muted-foreground">{gt`Optional`}</span>
            )}
            <CredentialStatus stored={saved} needsAuth={connection?.status === "needs-auth"} />
          </div>
          <div>
            <Select<Mode>
              value={mode}
              disabled={disabled}
              onValueChange={(next) => {
                if (next && next !== mode) {
                  const nextModes = { ...modes, [slot]: next };
                  reportEdits(nextModes);
                  setModes(nextModes);
                }
              }}
            >
              <SelectTrigger size="sm" aria-label={gt`How to update ${{ label }}`}>
                <SelectValue>{actions[mode]}</SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {Object.entries(actions).map(
                  ([value, name]) =>
                    (value !== "clear" || saved?.configured) && (
                      <SelectItem key={value} value={value}>
                        {name}
                      </SelectItem>
                    ),
                )}
              </SelectPopup>
            </Select>
          </div>
        </div>
        {description && <p className="text-xs text-muted-foreground">{description}</p>}
        {mode === "replace" || mode === "reference" ? (
          <Input
            key={mode}
            nativeInput
            ref={eraseOnDetach}
            onChange={() => reportEdits()}
            name={`credential-${slot}`}
            aria-label={mode === "reference" ? gt`Secret reference for ${{ label }}` : label}
            type={mode === "replace" && secret ? "password" : "text"}
            autoComplete={mode === "replace" && secret ? "new-password" : "off"}
            autoCapitalize="none"
            spellCheck={false}
            maxLength={mode === "reference" ? 512 : 16384}
            placeholder={mode === "reference" ? "1password:op://vault/item/field" : undefined}
            disabled={disabled}
          />
        ) : mode === "clear" ? (
          <p className="text-xs text-warning-foreground">{gt`Saving will remove this credential.`}</p>
        ) : null}
      </div>
    );
  };
  return (
    <form
      ref={form}
      autoComplete="off"
      onSubmit={(event) => event.preventDefault()}
      className="space-y-4 text-sm"
    >
      {supportsOAuth && (
        <div className="space-y-3 rounded-lg border border-border/60 p-3">
          <OAuthCallback url={callbackUrl} />
          <div className="divide-y divide-border/60">
            {slots.filter((slot) => slot.signIn).map(renderSlot)}
          </div>
          {driver.id !== "google" && (
            <ConnectionListField
              label={gt`OAuth scopes`}
              disabled={disabled}
              values={oauthScopes}
              onChange={(scopes) => {
                reportEdits(modes, scopes);
                setOAuthScopes(scopes);
              }}
            />
          )}
          <OAuthControls
            connection={connection}
            provider={connectorName(driver, gt)}
            client={client}
            active={active}
            disabled={disabled}
            callbackUrl={callbackUrl}
            onStart={() =>
              onStart(
                driver.id === "google" && Array.isArray(config.scopes)
                  ? config.scopes.filter((scope): scope is string => typeof scope === "string")
                  : oauthScopes,
              )
            }
            onChanged={onChanged}
          />
        </div>
      )}
      <div className="divide-y divide-border/60">
        {slots.filter((slot) => !slot.signIn).map(renderSlot)}
      </div>
    </form>
  );
}

function OAuthCallback({ url }: { readonly url: string | null }) {
  const gt = useGT();
  const { isCopied, copyToClipboard } = useCopyToClipboard();
  return (
    <div className="space-y-1.5">
      <h4 className="font-medium">{gt`OAuth callback URL`}</h4>
      {url ? (
        <>
          <div className="flex min-w-0 items-center gap-2 rounded-md bg-muted/50 px-2 py-1">
            <code className="min-w-0 flex-1 select-all text-xs wrap-anywhere" dir="ltr">
              {url}
            </code>
            <Button
              size="icon-xs"
              variant="ghost-muted"
              aria-label={isCopied ? gt`Copied` : gt`Copy OAuth callback URL`}
              onClick={() => copyToClipboard(url)}
            >
              {isCopied ? <CheckIcon /> : <CopyIcon />}
            </Button>
          </div>
          <p className="text-xs text-muted-foreground">{gt`Register this exact URL in your OAuth app. Connecting saves your changes before opening the browser.`}</p>
        </>
      ) : (
        <p className="text-xs text-warning-foreground">{gt`This environment hasn’t provided a callback URL. Enable Puku Connect or configure a public HTTPS callback address on the server.`}</p>
      )}
    </div>
  );
}

function OAuthControls({
  connection,
  provider,
  client,
  active,
  disabled,
  callbackUrl,
  onStart,
  onChanged,
}: {
  readonly connection: BotConnectionSummary | null;
  readonly provider: string;
  readonly client: BotConnectionsRpcClient;
  readonly active: boolean;
  readonly disabled: boolean;
  readonly callbackUrl: string | null;
  readonly onStart: () => Promise<BotConnectionOAuthStatus | undefined>;
  readonly onChanged: () => void;
}) {
  const gt = useGT();
  const connectionId = connection?.id;
  const [state, setState] = useState<BotConnectionOAuthStatus["state"]>(() =>
    connection?.credentials.some((slot) => slot.configured && slot.source === "oauth")
      ? "connected"
      : "idle",
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const generation = useRef(0);

  const check = useStableCallback(() => {
    // Focus can return from the confirmation dialog before the active request has settled.
    if (busy || !connectionId) return;
    const request = ++generation.current;
    void client.oauthStatus({ connectionId }).then(
      (result) => {
        if (request !== generation.current) return;
        setState(result.state);
        setError(result.state === "error");
        if (state !== result.state) onChanged();
      },
      () => {
        if (request === generation.current && state === "pending") setError(true);
      },
    );
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- The provider completes sign-in in another window. Check the grant when this window regains focus.
  useEffect(() => {
    if (!active) return;
    window.addEventListener("focus", check);
    return () => {
      generation.current++;
      window.removeEventListener("focus", check);
    };
  }, [active, check]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Sign-in can finish while this tab stays focused. The live revision invalidates the grant status.
  useEffect(() => {
    if (active && connectionId) check();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- A new connection revision can attach or revoke a grant.
  }, [active, connectionId, connection?.revision, check]);

  const run = async (action: "start" | "cancel" | "disconnect" | "check") => {
    if (disabled || busy) return;
    const request = ++generation.current;
    setError(false);
    setBusy(true);
    try {
      if (
        action === "disconnect" &&
        !(await ensureLocalApi().dialogs.confirm(
          gt`Disconnect ${{ provider }} from this bot? This removes its saved sign-in immediately.`,
          { variant: "destructive" },
        ))
      )
        return;
      if (request !== generation.current) return;
      const result = await (action === "start"
        ? onStart()
        : !connectionId
          ? undefined
          : action === "disconnect"
            ? client.disconnectOAuth({ connectionId })
            : action === "cancel"
              ? client.cancelOAuth({ connectionId })
              : client.oauthStatus({ connectionId }));
      if (!result || request !== generation.current) return;
      if (action === "start" && result.state === "pending") {
        const url = new URL(result.authorizationUrl ?? "");
        if (
          url.protocol !== "https:" ||
          url.username ||
          url.password ||
          !callbackUrl ||
          url.searchParams.get("redirect_uri") !== callbackUrl
        ) {
          setError(true);
          return;
        }
        await ensureLocalApi().shell.openExternal(url.href);
        if (request !== generation.current) return;
      }
      setState(result.state);
      setError(result.state === "error");
      onChanged();
    } catch {
      if (request === generation.current) setError(true);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        {state === "pending" ? (
          <>
            <span className="text-xs text-muted-foreground">{gt`Finish signing in in your browser.`}</span>
            <Button
              size="sm"
              variant="outline"
              disabled={busy || disabled}
              onClick={() => void run("check")}
            >
              {gt`Check sign-in`}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={busy || disabled}
              onClick={() => void run("cancel")}
            >
              {gt`Cancel sign-in`}
            </Button>
          </>
        ) : (
          <>
            {(state !== "connected" || connection?.status === "needs-auth") && (
              <Button
                size="sm"
                variant="outline"
                disabled={busy || disabled || !callbackUrl}
                onClick={() => void run("start")}
              >
                <ExternalLinkIcon />
                {gt`Connect with ${{ provider }}`}
              </Button>
            )}
            {state === "connected" && (
              <>
                {connection?.status === "needs-auth" ? (
                  <Badge variant="warning">{gt`Sign in again`}</Badge>
                ) : (
                  <Badge variant="success">{gt`Signed in`}</Badge>
                )}
                <Button
                  size="sm"
                  variant="destructive-outline"
                  disabled={busy || disabled}
                  onClick={() => void run("disconnect")}
                >
                  {gt`Disconnect`}
                </Button>
              </>
            )}
          </>
        )}
      </div>
      {error && (
        <p
          role="alert"
          className="text-xs text-destructive"
        >{gt`Couldn’t update this sign-in. Check the provider setup and try again.`}</p>
      )}
    </div>
  );
}
