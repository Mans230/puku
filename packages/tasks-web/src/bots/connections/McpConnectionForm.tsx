import { computeStdioLaunchDigest } from "@t3tools/tasks-client/botConnections";
import { CustomMcpTransport } from "@t3tools/tasks-contracts/v1";
import { T, useGT } from "gt-react";
import { useId, useState } from "react";

import {
  Alert,
  AlertDescription,
  AlertTitle,
} from "../../../../../apps/web/src/components/ui/alert.tsx";
import { Checkbox } from "../../../../../apps/web/src/components/ui/checkbox.tsx";
import { Input } from "../../../../../apps/web/src/components/ui/input.tsx";
import { Textarea } from "../../../../../apps/web/src/components/ui/textarea.tsx";
import {
  ConnectionEndpointFields,
  ConnectionSelect,
  ConnectionTextField,
} from "./CustomHttpForm.tsx";
import type { ConnectorConfigFormProps } from "./SlackConnectionForm.tsx";

export type { ConnectorConfigFormProps };

function strings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

function validKey(name: string, env: boolean) {
  if (env) return /^[A-Za-z_][A-Za-z0-9_]{0,59}$/.test(name) && name !== "__proto__";
  return (
    /^[A-Za-z0-9-]{1,57}$/.test(name) &&
    !/^(?:authorization|cookie|host|mcp-session-id)$/i.test(name)
  );
}

function CredentialNames({
  env,
  names,
  disabled,
  onChange,
}: {
  readonly env: boolean;
  readonly names: readonly string[];
  readonly disabled: boolean;
  readonly onChange: (keys: string[]) => void;
}) {
  const gt = useGT();
  const helpId = useId();
  const [draft, setDraft] = useState<string | null>(null);
  const invalid = names.some((name) => !validKey(name, env));
  return (
    <div className="grid gap-1.5">
      <label className="grid gap-1.5">
        <span className="font-medium">
          {env ? gt`Environment variable names` : gt`Custom header names`}
        </span>
        <Input
          autoComplete="off"
          spellCheck={false}
          disabled={disabled}
          value={draft ?? names.join(", ")}
          placeholder={env ? "API_KEY, REGION" : "X-API-Key, X-Project"}
          aria-invalid={invalid}
          aria-describedby={helpId}
          onChange={(event) => {
            const value = event.target.value;
            setDraft(value);
            const keys = value
              .split(",")
              .map((key) => key.trim())
              .filter(Boolean);
            // A blank name blocks saving without exposing a pasted value or dropping other credential slots.
            if (keys.some((key) => !validKey(key, env))) {
              onChange([...names.filter((key) => validKey(key, env)), ""]);
              return;
            }
            const unique = new Map<string, string>();
            for (const key of keys) {
              const identity = env ? key : key.toLowerCase();
              if (!unique.has(identity)) unique.set(identity, key);
            }
            onChange([...unique.values()]);
          }}
          onBlur={() => {
            if (!invalid) setDraft(null);
          }}
        />
      </label>
      <p id={helpId} className="text-xs text-muted-foreground">
        <T>Separate names with commas. Add their values in the Credentials tab.</T>
      </p>
      {invalid && (
        <p role="alert" className="text-xs text-destructive-foreground">
          {env
            ? gt`Use variable names up to 60 characters with letters, digits and underscores. Omit the values.`
            : gt`Use custom header names up to 57 characters with letters, digits and hyphens. For Authorization, use the token in Credentials.`}
        </p>
      )}
    </div>
  );
}

function StdioFields({ config, onChange, disabled = false }: ConnectorConfigFormProps) {
  const gt = useGT();
  const warningId = useId();
  const [argumentDraft, setArgumentDraft] = useState<string | null>(null);
  const command = typeof config.command === "string" ? config.command : "";
  const args = strings(config.args);
  const cwd = typeof config.cwd === "string" ? config.cwd : "";
  const envKeys = strings(config.envKeys);
  const invalidCommand = /\p{Cc}/u.test(command);
  const invalidDirectory = /\p{Cc}/u.test(cwd);
  const invalidArgs = args.some((arg) => arg.length > 512 || /\p{Cc}/u.test(arg));
  const canApprove =
    command.trim() !== "" &&
    !invalidCommand &&
    !invalidDirectory &&
    !invalidArgs &&
    envKeys.every((key) => validKey(key, true));
  const launch = { command, args, ...(cwd ? { cwd } : {}), envKeys };
  const digest = () =>
    computeStdioLaunchDigest({
      command,
      args,
      cwd: cwd || undefined,
      envKeys,
    });
  const edit = (patch: Partial<typeof launch>) => {
    const next = { ...launch, ...patch };
    if (!next.cwd?.trim()) delete next.cwd;
    onChange({ transport: "stdio", ...next, commandApproved: false });
  };
  return (
    <>
      <ConnectionTextField
        label={gt`Executable command`}
        required
        maxLength={512}
        disabled={disabled}
        placeholder="npx"
        value={command}
        error={invalidCommand ? gt`Remove control characters from the command.` : null}
        onChange={(command) => edit({ command })}
      />
      <div className="grid gap-1.5">
        <label className="grid gap-1.5">
          <span className="font-medium">
            <T>Arguments, one per line</T>
          </span>
          <Textarea
            autoComplete="off"
            spellCheck={false}
            rows={3}
            disabled={disabled}
            aria-invalid={invalidArgs}
            value={argumentDraft ?? args.join("\n")}
            onChange={(event) => {
              const value = event.target.value;
              setArgumentDraft(value);
              edit({ args: value.split("\n").filter((arg) => arg.trim()) });
            }}
            onBlur={() => setArgumentDraft(null)}
          />
        </label>
        {invalidArgs && (
          <p role="alert" className="text-xs text-destructive-foreground">
            <T>Use up to 512 characters per argument and remove control characters.</T>
          </p>
        )}
        <p className="text-xs text-muted-foreground">
          <T>
            Commands and arguments are visible in the configuration. Pass secrets through
            environment variables.
          </T>
        </p>
      </div>
      <ConnectionTextField
        label={gt`Working directory (optional)`}
        disabled={disabled}
        value={cwd}
        maxLength={1024}
        error={invalidDirectory ? gt`Remove control characters from the working directory.` : null}
        onChange={(cwd) => edit({ cwd })}
      />
      <CredentialNames
        env
        names={envKeys}
        disabled={disabled}
        onChange={(envKeys) => edit({ envKeys })}
      />
      <div className="grid gap-2.5">
        <Alert id={warningId} variant="warning" size="compact" role="note">
          <AlertTitle>
            <T>This command runs local code on the Puku server.</T>
          </AlertTitle>
          <AlertDescription>
            <T>
              It runs as your OS user with a minimal, isolated set of environment variables. It can
              still access local files. Approve only a command you trust.
            </T>
          </AlertDescription>
        </Alert>
        <label className="flex items-start gap-2">
          <Checkbox
            disabled={disabled || !canApprove}
            aria-describedby={warningId}
            checked={config.commandApproved === true && config.commandApprovalDigest === digest()}
            onCheckedChange={(approved) =>
              onChange({
                transport: "stdio",
                ...launch,
                commandApproved: approved,
                ...(approved ? { commandApprovalDigest: digest() } : {}),
              })
            }
          />
          {gt`I approve running this command on the host`}
        </label>
      </div>
    </>
  );
}

export function McpConnectionForm({
  config,
  onChange,
  disabled = false,
}: ConnectorConfigFormProps) {
  const gt = useGT();
  const transport = CustomMcpTransport.literals.find((kind) => kind === config.transport) ?? "http";
  const remote = {
    transport,
    url: typeof config.url === "string" ? config.url : "",
    headerKeys: strings(config.headerKeys),
    allowPrivateNetwork: config.allowPrivateNetwork === true,
  };
  return (
    <div className="grid gap-4 text-sm">
      <ConnectionSelect<CustomMcpTransport>
        label={gt`Transport`}
        choices={[
          ["http", gt`Streamable HTTP`],
          ["stdio", gt`Local stdio`],
          ["sse", gt`Legacy HTTP+SSE`],
        ]}
        value={transport}
        disabled={disabled}
        onChange={(next) => {
          if (next === transport) return;
          if (next === "stdio") {
            onChange({
              transport: next,
              command: "",
              args: [],
              envKeys: [],
              commandApproved: false,
            });
          } else {
            onChange({ ...remote, transport: next });
          }
        }}
      />
      {transport === "stdio" ? (
        <StdioFields config={config} onChange={onChange} disabled={disabled} />
      ) : (
        <>
          <ConnectionEndpointFields mcp config={remote} onChange={onChange} disabled={disabled} />
          <CredentialNames
            env={false}
            names={remote.headerKeys}
            disabled={disabled}
            onChange={(headerKeys) => onChange({ ...remote, headerKeys })}
          />
        </>
      )}
    </div>
  );
}
