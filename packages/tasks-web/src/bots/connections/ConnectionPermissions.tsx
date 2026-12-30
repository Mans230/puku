import type {
  BotConnectionOperationSchema,
  BotConnectionPermissions,
  BotConnectionScope,
  BotConnectionWritePolicy,
} from "@t3tools/tasks-contracts/v1";
import { useGT } from "gt-react";
import { useState } from "react";

import { Badge } from "../../../../../apps/web/src/components/ui/badge.tsx";
import { Checkbox } from "../../../../../apps/web/src/components/ui/checkbox.tsx";
import { Input } from "../../../../../apps/web/src/components/ui/input.tsx";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../../../../../apps/web/src/components/ui/select.tsx";

export function ConnectionListField({
  label,
  values,
  placeholder,
  disabled,
  onChange,
}: {
  readonly label: string;
  readonly values: readonly string[];
  readonly placeholder?: string;
  readonly disabled: boolean;
  readonly onChange: (values: string[]) => void;
}) {
  const gt = useGT();
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <label className="grid min-w-0 gap-1.5">
      <span className="font-medium">{label}</span>
      <Input
        autoComplete="off"
        spellCheck={false}
        placeholder={placeholder ?? gt`Separate entries with commas`}
        disabled={disabled}
        value={draft ?? values.join(", ")}
        onChange={(event) => {
          const value = event.target.value;
          setDraft(value);
          onChange([
            ...new Set(
              value
                .split(",")
                .map((item) => item.trim())
                .filter(Boolean),
            ),
          ]);
        }}
        onBlur={() => setDraft(null)}
      />
    </label>
  );
}

function toggle<T extends string>(values: readonly T[], value: T, checked: boolean) {
  return checked ? [...values, value] : values.filter((item) => item !== value);
}

export function ConnectionPermissions({
  permissions,
  onChange,
  operationNames,
  tools,
  supportsInbound,
  disabled,
}: {
  readonly permissions: BotConnectionPermissions;
  readonly onChange: (next: BotConnectionPermissions) => void;
  readonly operationNames: readonly string[];
  readonly tools: readonly BotConnectionOperationSchema[];
  readonly supportsInbound: boolean;
  readonly disabled: boolean;
}) {
  const gt = useGT();
  const scopes: readonly [BotConnectionScope, string][] = [
    ["chat", gt`Main chat`],
    ["task", gt`Background tasks`],
    ["routine", gt`Routines`],
    ["group", gt`Group chief`],
    ["inbound", gt`Incoming events`],
  ];
  const policies: Record<BotConnectionWritePolicy, string> = {
    deny: gt`Read-only`,
    ask: gt`Ask before external writes`,
    allow: gt`Allow writes`,
  };
  const discovered = new Map(tools.map((tool) => [tool.name, tool]));
  const operations = [...new Set([...operationNames, ...discovered.keys()])];

  return (
    <div className="grid gap-5 text-sm">
      <fieldset className="min-w-0 space-y-2">
        <legend className="font-medium">{gt`Where this bot can use the connection`}</legend>
        <div className="grid gap-2.5 sm:grid-cols-2">
          {scopes.map(([scope, label]) => (
            <label
              key={scope}
              className="flex items-center gap-2 has-[[data-disabled]]:text-muted-foreground"
            >
              <Checkbox
                disabled={disabled || (scope === "inbound" && !supportsInbound)}
                checked={permissions.scopes.includes(scope)}
                onCheckedChange={(checked) =>
                  onChange({
                    ...permissions,
                    scopes: toggle(permissions.scopes, scope, checked),
                  })
                }
              />
              {label}
            </label>
          ))}
        </div>
      </fieldset>
      <div className="grid min-w-0 gap-1.5">
        <span className="font-medium">{gt`Write policy`}</span>
        <Select<BotConnectionWritePolicy>
          disabled={disabled}
          value={permissions.writes}
          onValueChange={(writes) => {
            if (writes) onChange({ ...permissions, writes });
          }}
        >
          <SelectTrigger aria-label={gt`Write policy`}>
            <SelectValue>{policies[permissions.writes]}</SelectValue>
          </SelectTrigger>
          <SelectPopup>
            {Object.entries(policies).map(([value, label]) => (
              <SelectItem key={value} value={value}>
                {label}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
        {permissions.writes === "allow" && (
          <p className="text-xs text-warning-foreground">
            {gt`The bot can change external data without asking you first.`}
          </p>
        )}
      </div>
      <div className="grid gap-2.5">
        <ConnectionListField
          label={gt`Allowed operations`}
          values={permissions.operations}
          disabled={disabled}
          onChange={(next) => onChange({ ...permissions, operations: next })}
        />
        {permissions.operations.length === 0 && (
          <p role="status" className="text-xs text-warning-foreground">
            {gt`An empty filter allows every operation, including newly discovered tools. Choose operations below or enter their names to restrict access.`}
          </p>
        )}
        {operations.length > 0 && (
          <div className="grid max-h-56 gap-2.5 overflow-y-auto rounded-lg border border-border/60 p-3">
            {operations.map((name) => {
              const tool = discovered.get(name);
              return (
                <label key={name} className="flex min-w-0 items-start gap-2">
                  <Checkbox
                    disabled={disabled || name.length > 128}
                    checked={permissions.operations.includes(name)}
                    onCheckedChange={(checked) =>
                      onChange({
                        ...permissions,
                        operations: toggle(permissions.operations, name, checked),
                      })
                    }
                  />
                  <span className="grid min-w-0 flex-1 gap-1">
                    <span className="flex flex-wrap items-center gap-1.5">
                      <code className="text-xs wrap-anywhere">{name}</code>
                      {tool && (
                        <Badge
                          size="sm"
                          variant={
                            tool.destructive ? "error" : tool.readOnly ? "secondary" : "warning"
                          }
                        >
                          {tool.destructive
                            ? gt`Destructive`
                            : tool.readOnly
                              ? gt`Read-only`
                              : gt`Write`}
                        </Badge>
                      )}
                    </span>
                    {tool?.description && (
                      <span className="text-xs text-muted-foreground wrap-anywhere">
                        {tool.description}
                      </span>
                    )}
                    {name.length > 128 && (
                      <span className="text-xs text-warning-foreground">{gt`Operation names can have at most 128 characters.`}</span>
                    )}
                  </span>
                </label>
              );
            })}
          </div>
        )}
      </div>
      <div className="grid gap-3">
        <ConnectionListField
          label={gt`Approved destinations`}
          placeholder="#engineering, C012345"
          disabled={disabled}
          values={permissions.allowedDestinations}
          onChange={(allowedDestinations) => onChange({ ...permissions, allowedDestinations })}
        />
        <ConnectionListField
          label={gt`Allowed group IDs`}
          disabled={disabled}
          values={permissions.allowedGroupIds}
          onChange={(allowedGroupIds) => onChange({ ...permissions, allowedGroupIds })}
        />
        <p className="text-xs text-muted-foreground">
          {gt`Separate entries with commas. An empty destination list adds no restriction. Group chiefs need an explicit group ID.`}
        </p>
      </div>
    </div>
  );
}
