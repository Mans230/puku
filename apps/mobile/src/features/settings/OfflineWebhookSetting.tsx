import { useAtomValue } from "@effect/atom-react";
import { managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import { executeConnectedEnvironmentHttpRequest } from "@t3tools/client-runtime/state/environmentHttpAuth";
import {
  createEnvironmentCommand,
  createEnvironmentQueryAtomFamily,
  isAtomCommandInterrupted,
} from "@t3tools/client-runtime/state/runtime";
import { AuthRelayReadScope, AuthRelayWriteScope, type EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { useGT } from "gt-react-native";
import { useRef, useState } from "react";
import { AppText as Text } from "../../components/ui/AppText";
import { connectionAtomRuntime } from "../../connection/runtime";
import { useEnvironmentQuery } from "../../state/query";
import { relayEnvironmentDiscovery } from "../../state/relay";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import { offlineWebhookPreferences } from "./offlineWebhookPreferences";

const readLink = () =>
  executeConnectedEnvironmentHttpRequest({
    group: "connect",
    method: "GET",
    url: (urls) => urls.linkState(),
    timeoutMs: 8_000,
    request: ({ client, headers }) => client.linkState({ headers }),
  });

const linkState = createEnvironmentQueryAtomFamily(connectionAtomRuntime, {
  label: "offline-webhooks:link",
  idleTtlMs: 0,
  staleTimeMs: 0,
  execute: readLink,
});

const updatePreference = createEnvironmentCommand(connectionAtomRuntime, {
  label: "offline-webhooks:update",
  execute: Effect.fn("offlineWebhooks.update")(function* (
    enabled: boolean,
    registry,
    environmentId,
  ) {
    // The host requires both settings. Preserve any change to publishing since this page opened.
    const link = yield* readLink();
    const provider = registry
      .get(relayEnvironmentDiscovery.stateValueAtom)
      .environments.get(environmentId)?.environment.endpoint.providerKind;
    const payload = offlineWebhookPreferences(link, provider, enabled);
    if (
      !payload ||
      !registry.get(managedRelaySessionAtom) ||
      !readEnvironmentScope(environmentId, AuthRelayWriteScope)
    )
      return false;
    const result = yield* executeConnectedEnvironmentHttpRequest({
      group: "connect",
      method: "POST",
      url: (urls) => urls.preferences(),
      timeoutMs: 8_000,
      request: ({ client, headers }) => client.preferences({ headers, payload }),
    });
    return result.holdWebhooksWhileOffline === enabled;
  }),
});

export function OfflineWebhookSetting({
  environmentId,
  denial,
}: {
  readonly environmentId: EnvironmentId;
  readonly denial: string | undefined;
}) {
  const gt = useGT();
  const session = useAtomValue(managedRelaySessionAtom);
  const canRead = useEnvironmentScope(environmentId, AuthRelayReadScope);
  const canWrite = useEnvironmentScope(environmentId, AuthRelayWriteScope);
  const provider = useAtomValue(relayEnvironmentDiscovery.stateValueAtom).environments.get(
    environmentId,
  )?.environment.endpoint.providerKind;
  const query = useEnvironmentQuery(
    session && canRead ? linkState({ environmentId, input: {} }) : null,
  );
  const update = useAtomCommand(updatePreference, { reportFailure: false });
  const [pending, setPending] = useState(false);
  const busy = useRef(false);
  const [failed, setFailed] = useState(false);
  const [disabledNotice, setDisabledNotice] = useState(false);
  const link = query.data;
  if (!link || !offlineWebhookPreferences(link, provider, true)) return null;
  const disabled = pending || query.isPending || !!query.error || !canWrite || !!denial;
  async function change(enabled: boolean) {
    if (busy.current || disabled || !readEnvironmentScope(environmentId, AuthRelayWriteScope))
      return;
    busy.current = true;
    setPending(true);
    setFailed(false);
    setDisabledNotice(false);
    const result = await update({ environmentId, input: enabled });
    setFailed(result._tag === "Failure" ? !isAtomCommandInterrupted(result) : !result.value);
    setDisabledNotice(result._tag === "Success" && result.value && !enabled);
    query.refresh();
    busy.current = false;
    setPending(false);
  }
  return (
    <>
      <SettingsSwitchRow
        label={gt`Hold webhooks while offline`}
        subtitle={gt`Keep webhook requests for up to 24 hours while this environment is offline, then deliver them. Off: UpComputer Connect only forwards requests and stores nothing.`}
        value={link.holdWebhooksWhileOffline ?? false}
        disabled={disabled}
        onValueChange={(enabled) => void change(enabled)}
      />
      {failed || query.error ? (
        <Text accessibilityRole="alert" className="px-4 pb-3 text-sm text-danger-foreground">
          {gt`Could not update UpComputer Connect access.`}
        </Text>
      ) : denial || !canWrite || disabledNotice ? (
        <Text accessibilityLiveRegion="polite" className="px-4 pb-3 text-sm text-foreground-muted">
          {denial ??
            (!canWrite
              ? gt`Your session does not have permission to manage UpComputer Connect access.`
              : gt`Requests to an offline environment now fail. Anything already held is still delivered.`)}
        </Text>
      ) : null}
    </>
  );
}
