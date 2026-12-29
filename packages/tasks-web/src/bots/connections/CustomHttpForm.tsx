import {
  CustomHttpAuthType,
  CustomHttpMethod,
  type CustomHttpConnectionConfig,
  type CustomHttpOperation,
} from "@t3tools/tasks-contracts/v1";
import { T, useGT } from "gt-react";
import { PlusIcon, XIcon } from "lucide-react";
import { useId, useState } from "react";

import { Button } from "../../../../../apps/web/src/components/ui/button.tsx";
import { Checkbox } from "../../../../../apps/web/src/components/ui/checkbox.tsx";
import { Input, type InputProps } from "../../../../../apps/web/src/components/ui/input.tsx";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../../../../../apps/web/src/components/ui/select.tsx";
import { Switch } from "../../../../../apps/web/src/components/ui/switch.tsx";
import type { ConnectorConfigFormProps } from "./SlackConnectionForm.tsx";

export type { ConnectorConfigFormProps };

export function ConnectionSelect<Value extends string>({
  label,
  value,
  choices,
  disabled,
  onChange,
}: {
  readonly label: string;
  readonly value: Value;
  readonly choices: readonly (readonly [Value, string])[];
  readonly disabled: boolean;
  readonly onChange: (value: Value) => void;
}) {
  return (
    <div className="grid min-w-0 gap-1.5">
      <span className="font-medium">{label}</span>
      <Select<Value>
        disabled={disabled}
        value={value}
        onValueChange={(next) => {
          if (next !== null) onChange(next);
        }}
      >
        <SelectTrigger aria-label={label}>
          <SelectValue>{choices.find(([id]) => id === value)?.[1]}</SelectValue>
        </SelectTrigger>
        <SelectPopup>
          {choices.map(([id, name]) => (
            <SelectItem key={id} value={id}>
              {name}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    </div>
  );
}

type TextFieldProps = Pick<
  InputProps,
  "disabled" | "maxLength" | "placeholder" | "inputMode" | "required"
> & {
  readonly label: string;
  readonly value: string;
  readonly onChange: (value: string) => void;
};

export function ConnectionTextField({
  label,
  onChange,
  error,
  ...props
}: TextFieldProps & {
  readonly error?: string | null;
}) {
  const id = useId();
  return (
    <div className="grid min-w-0 gap-1.5">
      <label className="grid gap-1.5">
        <span className="font-medium">{label}</span>
        <Input
          {...props}
          autoComplete="off"
          spellCheck={false}
          aria-invalid={Boolean(error)}
          aria-describedby={error ? id : undefined}
          onChange={(event) => onChange(event.target.value)}
        />
      </label>
      {error && (
        <p id={id} role="alert" className="text-xs text-destructive-foreground">
          {error}
        </p>
      )}
    </div>
  );
}

function ValidatedField({
  value,
  onChange,
  problem,
  ...props
}: TextFieldProps & { readonly problem: (value: string) => string | null }) {
  // Keep rejected text editable, but invalidate the required field in the save draft immediately.
  const [rejected, setRejected] = useState<string | null>(null);
  const text = value || rejected || "";
  return (
    <ConnectionTextField
      {...props}
      value={text}
      error={text && problem(text)}
      onChange={(next) => {
        const invalid = next && problem(next);
        setRejected(invalid ? next : null);
        onChange(invalid ? "" : next);
      }}
    />
  );
}

export function ConnectionEndpointFields({
  config,
  onChange,
  disabled = false,
  mcp = false,
}: ConnectorConfigFormProps & { readonly mcp?: boolean }) {
  const gt = useGT();
  const field = mcp ? "url" : "baseUrl";
  const allowPrivateNetwork = config.allowPrivateNetwork === true;
  const warningId = useId();
  const [rejected, setRejected] = useState<string | null>(null);
  const url = (typeof config[field] === "string" ? config[field] : "") || rejected || "";
  const problem = (value: string, allowPrivate: boolean) => {
    const parsed = URL.canParse(value) ? new URL(value) : null;
    if (!parsed || !/^https?:\/\/[^/]/i.test(value) || /[\s\\]/.test(value)) {
      return gt`Enter a complete URL with a host.`;
    }
    if (parsed.username || parsed.password || /^https?:\/\/[^/]*@/i.test(value)) {
      return gt`Remove the username and password from the URL. Add them in Credentials.`;
    }
    if (parsed.protocol !== "https:" && !(mcp && allowPrivate)) {
      return mcp
        ? gt`Use HTTPS or allow private network access for a local HTTP server.`
        : gt`Use an HTTPS URL.`;
    }
    if (/[?#]/.test(value)) return gt`Remove the query or fragment from the URL.`;
    return null;
  };
  const update = (value: string, allowed: boolean) => {
    const invalid = value && problem(value, allowed);
    setRejected(invalid ? value : null);
    onChange({ ...config, [field]: invalid ? "" : value, allowPrivateNetwork: allowed });
  };
  return (
    <>
      <ConnectionTextField
        label={mcp ? gt`Endpoint URL` : gt`Base URL`}
        inputMode="url"
        required
        maxLength={2048}
        placeholder={mcp ? "https://example.com/mcp" : "https://api.example.com"}
        value={url}
        disabled={disabled}
        error={url && problem(url, allowPrivateNetwork)}
        onChange={(value) => update(value, allowPrivateNetwork)}
      />
      <div className="grid gap-1.5">
        <label className="flex items-center justify-between gap-3">
          <T>Allow private or local network access</T>
          <Switch
            checked={allowPrivateNetwork}
            disabled={disabled}
            aria-describedby={warningId}
            onCheckedChange={(allowed) => update(url, allowed)}
          />
        </label>
        <p id={warningId} className="text-xs text-warning-foreground">
          <T>
            This lets the bot reach services on the Puku server and its private network. Enable it
            only for an endpoint you trust.
          </T>
        </p>
      </div>
    </>
  );
}

const headerPattern = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const sensitiveHeader =
  /(?:^|[-_])(?:authorization|cookie|(?:api|private)[-_]?key|token|secret|password)(?:$|[-_])/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface HeaderRow {
  readonly id: number;
  readonly name: string;
  readonly value: string;
}

function readHeaders(headers: unknown): HeaderRow[] {
  return Object.entries(isRecord(headers) ? headers : {}).map(([name, value], id) => ({
    id,
    name,
    value: typeof value === "string" ? value : "",
  }));
}

function headerProblem(
  row: HeaderRow,
  entries: readonly HeaderRow[],
  apiKeyHeader: string,
  gt: ReturnType<typeof useGT>,
) {
  const key = row.name.toLowerCase();
  if (!key) return null;
  if (!headerPattern.test(key) || key === "__proto__") return gt`Enter a valid header name.`;
  if (
    sensitiveHeader.test(key) ||
    key === apiKeyHeader.toLowerCase() ||
    /^\s*(?:bearer|basic)\s/i.test(row.value)
  ) {
    return gt`Add authentication details in Credentials. Default headers are visible in the configuration.`;
  }
  if (entries.some((other) => other.id < row.id && other.name.toLowerCase() === key)) {
    return gt`This header is already listed.`;
  }
  return null;
}

function DefaultHeaders({
  rows,
  apiKeyHeader,
  disabled,
  onChange,
}: {
  readonly rows: readonly HeaderRow[];
  readonly apiKeyHeader: string;
  readonly disabled: boolean;
  readonly onChange: (rows: readonly HeaderRow[]) => void;
}) {
  const gt = useGT();
  return (
    <div className="grid min-w-0 gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-medium">
          <T>Default headers</T>
        </span>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={disabled}
          onClick={() =>
            onChange([...rows, { id: (rows.at(-1)?.id ?? -1) + 1, name: "", value: "" }])
          }
        >
          <PlusIcon aria-hidden />
          <T>Add header</T>
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">
        <T>Use only non-secret values here. These headers are sent with every request.</T>
      </p>
      {rows.map((row) => {
        const nameError = headerProblem({ ...row, value: "" }, rows, apiKeyHeader, gt);
        const error = nameError ?? headerProblem(row, rows, apiKeyHeader, gt);
        const change = (patch: Partial<Pick<HeaderRow, "name" | "value">>) =>
          onChange(rows.map((other) => (other === row ? { ...row, ...patch } : other)));
        return (
          <div className="grid gap-1.5" key={row.id}>
            <div className="flex min-w-0 items-center gap-2">
              <Input
                size="sm"
                aria-label={gt`Header name`}
                placeholder={gt`Header name`}
                value={row.name}
                autoComplete="off"
                spellCheck={false}
                aria-invalid={Boolean(nameError)}
                disabled={disabled}
                onChange={(event) => change({ name: event.target.value })}
              />
              <Input
                size="sm"
                aria-label={gt`Header value`}
                placeholder={gt`Value`}
                value={row.value}
                autoComplete="off"
                spellCheck={false}
                disabled={disabled || !row.name || !!nameError}
                aria-invalid={Boolean(!nameError && error)}
                onChange={(event) => change({ value: event.target.value })}
              />
              <Button
                variant="ghost-destructive"
                size="icon-sm"
                type="button"
                aria-label={gt`Remove header`}
                disabled={disabled}
                onClick={() => onChange(rows.filter((other) => other !== row))}
              >
                <XIcon aria-hidden />
              </Button>
            </div>
            {error && (
              <p role="alert" className="text-xs text-destructive-foreground">
                {error}
              </p>
            )}
          </div>
        );
      })}
    </div>
  );
}

function readOperations(value: unknown): CustomHttpOperation[] {
  if (!Array.isArray(value)) return [];
  return value.filter(isRecord).map((entry) => ({
    ...entry,
    name: typeof entry.name === "string" ? entry.name : "",
    description: typeof entry.description === "string" ? entry.description : "",
    method: CustomHttpMethod.literals.find((method) => method === entry.method) ?? "GET",
    pathTemplate: typeof entry.pathTemplate === "string" ? entry.pathTemplate : "",
    readOnly: entry.readOnly === true,
  }));
}

function OperationsBuilder({
  initial,
  disabled,
  onChange,
}: {
  readonly initial: unknown;
  readonly disabled: boolean;
  readonly onChange: (operations: readonly CustomHttpOperation[]) => void;
}) {
  const gt = useGT();
  const [rows, setRows] = useState(() =>
    readOperations(initial).map((operation, id) => ({ id, operation })),
  );
  const pathProblem = (path: string) => {
    if (!path.startsWith("/") || path.startsWith("//") || path.includes("://")) {
      return gt`Start with a single / and enter a path without a host or URL.`;
    }
    if (/(?:\.|%2e){2}/i.test(path)) return gt`Path templates cannot contain ..`;
    if (/[\s\\?#]|%2f|%5c/i.test(path)) {
      return gt`Remove spaces, backslashes, encoded slashes, queries and fragments.`;
    }
    if (/[{}]/.test(path.replace(/\{[a-z_][a-z0-9_]*\}/gi, ""))) {
      return gt`Use a name in braces for each path parameter, such as {id}.`;
    }
    return null;
  };
  const duplicate = (row: (typeof rows)[number], entries: typeof rows) =>
    row.operation.name.trim() !== "" &&
    entries.some(
      (other) => other.id < row.id && other.operation.name.trim() === row.operation.name.trim(),
    );
  const update = (entries: typeof rows) => {
    setRows(entries);
    onChange(
      entries.map((row) => ({
        ...row.operation,
        name: duplicate(row, entries) ? "" : row.operation.name,
        pathTemplate: pathProblem(row.operation.pathTemplate) ? "" : row.operation.pathTemplate,
      })),
    );
  };
  return (
    <div className="grid gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-medium">
          <T>Operations</T>
        </span>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={disabled}
          onClick={() =>
            update([
              ...rows,
              {
                id: (rows.at(-1)?.id ?? -1) + 1,
                operation: {
                  name: "",
                  description: "",
                  method: "GET",
                  pathTemplate: "",
                  readOnly: false,
                },
              },
            ])
          }
        >
          <PlusIcon aria-hidden />
          <T>Add operation</T>
        </Button>
      </div>
      {rows.map((row, index) => {
        const { id, operation } = row;
        const edit = (patch: Partial<CustomHttpOperation>) =>
          update(
            rows.map((other) =>
              other === row ? { id, operation: { ...operation, ...patch } } : other,
            ),
          );
        return (
          <fieldset key={id} className="grid min-w-0 gap-3 rounded-lg border p-3">
            <legend className="sr-only">{gt`Operation ${{ number: index + 1 }}`}</legend>
            <div className="grid items-start gap-3 sm:grid-cols-2">
              <ConnectionTextField
                label={gt`Operation name`}
                required
                maxLength={128}
                disabled={disabled}
                value={operation.name}
                error={duplicate(row, rows) ? gt`Use a different name for each operation.` : null}
                onChange={(name) => edit({ name })}
              />
              <ConnectionSelect<CustomHttpMethod>
                label={gt`Method`}
                value={operation.method}
                choices={CustomHttpMethod.literals.map((method) => [method, method])}
                disabled={disabled}
                onChange={(method) => edit({ method })}
              />
            </div>
            <ConnectionTextField
              label={gt`Path template`}
              required
              maxLength={1024}
              placeholder="/issues/{id}"
              value={operation.pathTemplate}
              error={operation.pathTemplate && pathProblem(operation.pathTemplate)}
              disabled={disabled}
              onChange={(pathTemplate) => edit({ pathTemplate })}
            />
            <ConnectionTextField
              label={gt`Description`}
              maxLength={2000}
              value={operation.description}
              disabled={disabled}
              onChange={(description) => edit({ description })}
            />
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label className="flex items-center gap-2">
                <Checkbox
                  disabled={disabled}
                  checked={operation.readOnly}
                  onCheckedChange={(readOnly) => edit({ readOnly })}
                />
                <T>Read-only</T>
              </label>
              <Button
                type="button"
                size="sm"
                variant="ghost-destructive"
                disabled={disabled}
                onClick={() => update(rows.filter((other) => other !== row))}
              >
                <XIcon aria-hidden />
                <T>Remove operation</T>
              </Button>
            </div>
            {operation.readOnly && (
              <p className="text-xs text-warning-foreground">
                <T>
                  Read-only operations skip write approval. Use this only for calls that change
                  nothing.
                </T>
              </p>
            )}
          </fieldset>
        );
      })}
    </div>
  );
}

export function CustomHttpForm({ config, onChange, disabled = false }: ConnectorConfigFormProps) {
  const gt = useGT();
  const authType = CustomHttpAuthType.literals.find((type) => type === config.authType) ?? "none";
  const apiKeyHeader =
    authType === "api-key" && typeof config.apiKeyHeader === "string" ? config.apiKeyHeader : "";
  // A map cannot represent a partially typed header or two rows with the same name.
  const [headers, setHeaders] = useState<readonly HeaderRow[]>(() =>
    readHeaders(config.defaultHeaders),
  );
  const update = (patch: Partial<CustomHttpConnectionConfig>, rows = headers) => {
    const next = { ...config, authType, ...patch };
    if (next.authType !== "api-key") delete next.apiKeyHeader;
    const key = typeof next.apiKeyHeader === "string" ? next.apiKeyHeader : "";
    const defaultHeaders = Object.fromEntries(
      rows
        .filter((row) => row.name && !headerProblem(row, rows, key, gt))
        .map(({ name, value }) => [name, value]),
    );
    onChange({ ...next, defaultHeaders });
  };

  return (
    <div className="grid gap-4 text-sm">
      <ConnectionEndpointFields
        config={{ ...config, authType }}
        disabled={disabled}
        onChange={update}
      />
      <div className="grid items-start gap-3 sm:grid-cols-2">
        <ConnectionSelect<CustomHttpAuthType>
          label={gt`Auth type`}
          value={authType}
          disabled={disabled}
          choices={[
            ["none", gt`None`],
            ["bearer", gt`Bearer token`],
            ["api-key", gt`API key`],
            ["basic", gt`Basic`],
            ["oauth", "OAuth"],
          ]}
          onChange={(authType) => update({ authType })}
        />
        {authType === "api-key" && (
          <ValidatedField
            label={gt`API key header name`}
            required
            disabled={disabled}
            maxLength={128}
            placeholder="X-API-Key"
            value={apiKeyHeader}
            problem={(value) =>
              headerPattern.test(value)
                ? null
                : gt`Enter a header name only. Add the API key in Credentials.`
            }
            onChange={(apiKeyHeader) => update({ apiKeyHeader })}
          />
        )}
      </div>
      <DefaultHeaders
        rows={headers}
        apiKeyHeader={apiKeyHeader}
        disabled={disabled}
        onChange={(rows) => {
          setHeaders(rows);
          update({}, rows);
        }}
      />
      <OperationsBuilder
        initial={config.operations}
        disabled={disabled}
        onChange={(operations) => update({ operations })}
      />
    </div>
  );
}
