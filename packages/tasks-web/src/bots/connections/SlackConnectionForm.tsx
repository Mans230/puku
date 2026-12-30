import type { SlackConnectionConfig } from "@t3tools/tasks-contracts/v1";
import { T, useGT } from "gt-react";

import {
  Alert,
  AlertDescription,
  AlertTitle,
} from "../../../../../apps/web/src/components/ui/alert.tsx";
import { Input } from "../../../../../apps/web/src/components/ui/input.tsx";
import { Switch } from "../../../../../apps/web/src/components/ui/switch.tsx";
import { ConnectionListField } from "./ConnectionPermissions.tsx";

export interface ConnectorConfigFormProps {
  readonly config: Readonly<Record<string, unknown>>;
  readonly onChange: (next: Record<string, unknown>) => void;
  readonly disabled?: boolean;
}

export function SlackConnectionForm({
  config,
  onChange,
  disabled = false,
}: ConnectorConfigFormProps) {
  const gt = useGT();
  const channelIds = Array.isArray(config.allowedChannelIds)
    ? config.allowedChannelIds.filter((id): id is string => typeof id === "string")
    : [];

  const field = (key: keyof SlackConnectionConfig, label: string, placeholder?: string) => (
    <label className="grid min-w-0 gap-1.5">
      <span className="font-medium">{label}</span>
      <Input
        autoComplete="off"
        spellCheck={false}
        maxLength={128}
        required={key === "workspaceId"}
        disabled={disabled}
        placeholder={placeholder}
        value={typeof config[key] === "string" ? config[key] : ""}
        onChange={(event) => {
          const next = { ...config };
          const value = event.target.value;
          if (value.trim() || key === "workspaceId") next[key] = value;
          else delete next[key];
          onChange(next);
        }}
      />
    </label>
  );

  return (
    <div className="grid gap-4 text-sm">
      <div className="grid items-start gap-3 sm:grid-cols-2">
        {field("workspaceName", gt`Workspace name`)}
        {field("workspaceId", gt`Workspace ID`, "T0123456789")}
        {field("defaultChannelId", gt`Default channel ID`, "C0123456789")}
        <div className="grid gap-1.5">
          {field("botUserId", gt`Bot user ID`, "U0123456789")}
          <p className="text-xs text-muted-foreground">
            <T>Prevents the bot from replying to its own messages.</T>
          </p>
        </div>
      </div>
      <div className="grid gap-1.5">
        <ConnectionListField
          label={gt`Allowed channel IDs`}
          disabled={disabled}
          placeholder="C0123456789, C9876543210"
          values={channelIds}
          onChange={(allowedChannelIds) => onChange({ ...config, allowedChannelIds })}
        />
        <p className="text-xs text-muted-foreground">
          <T>Separate IDs with commas. Leave blank to allow any channel the bot can access.</T>
        </p>
      </div>
      <label className="flex items-center justify-between gap-3">
        <T>Allow direct messages</T>
        <Switch
          checked={config.allowDirectMessages === true}
          disabled={disabled}
          onCheckedChange={(allowDirectMessages) => onChange({ ...config, allowDirectMessages })}
        />
      </label>
      <Alert size="compact" variant="info" role="note">
        <AlertTitle>
          <T>Slack setup</T>
        </AlertTitle>
        <AlertDescription>
          <ol className="grid list-decimal gap-1.5 ps-4">
            <li>
              <T>
                Add the bot scopes <code>chat:write</code>, <code>channels:history</code>,{" "}
                <code>channels:read</code> and <code>app_mentions:read</code>. Install the app in
                your workspace.
              </T>
            </li>
            <li>
              <T>
                Add the bot token and signing secret in Credentials. Allow incoming events in
                Permissions, save the connection and add a webhook under Incoming events.
              </T>
            </li>
            <li>
              <T>
                In Slack, turn on Event Subscriptions. Use the public webhook URL as the Events API
                Request URL and subscribe to <code>app_mention</code>.
              </T>
            </li>
          </ol>
        </AlertDescription>
      </Alert>
    </div>
  );
}
