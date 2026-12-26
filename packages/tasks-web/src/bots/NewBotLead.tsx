import { useGT } from "gt-react";
import { useRef } from "react";

import { Button } from "../../../../apps/web/src/components/ui/button.tsx";
import { Input } from "../../../../apps/web/src/components/ui/input.tsx";
import { Textarea } from "../../../../apps/web/src/components/ui/textarea.tsx";

/** The one question a new bot needs answered, with example roles that answer it. */
export function NewBotLead({
  name,
  description,
  disabled,
  busy,
  missing,
  canCreate,
  onNameChange,
  onDescriptionChange,
  onCreate,
}: {
  readonly name: string;
  readonly description: string;
  readonly disabled: boolean;
  readonly busy: boolean;
  /** What the computer lacks before any bot can be created. */
  readonly missing: "provider" | "project" | null;
  readonly canCreate: boolean;
  readonly onNameChange: (name: string) => void;
  readonly onDescriptionChange: (description: string) => void;
  readonly onCreate: () => void;
}) {
  const gt = useGT();
  const field = useRef<HTMLTextAreaElement>(null);
  const examples = [
    {
      role: gt`Release helper`,
      text: gt`Help me ship releases. Collect what changed since the last one, draft the release notes, and tell me what still blocks it.`,
    },
    {
      role: gt`Code reviewer`,
      text: gt`Review my changes before I merge them. Look for bugs, missing tests and unclear code, and explain what to fix first.`,
    },
    {
      role: gt`Research assistant`,
      text: gt`Research the questions I send you. Compare good sources, link them, and give me a short answer with what is still uncertain.`,
    },
    {
      role: gt`Issue triage`,
      text: gt`Triage new issues. Find duplicates, ask for missing details, suggest a priority, and tell me which ones need me.`,
    },
  ];
  // An example never replaces the person's own words.
  const written =
    description.trim() !== "" && !examples.some((entry) => entry.text === description);
  return (
    <form
      className="grid gap-4 rounded-xl border bg-card p-4 text-card-foreground sm:p-6"
      onSubmit={(event) => {
        event.preventDefault();
        if (canCreate) onCreate();
      }}
      onKeyDown={(event) => {
        if (
          event.key === "Enter" &&
          (event.ctrlKey || event.metaKey) &&
          !event.nativeEvent.isComposing
        ) {
          event.preventDefault();
          if (canCreate) onCreate();
        }
      }}
    >
      <label className="grid gap-3 text-lg font-semibold">
        {gt`What should this bot do?`}
        <Textarea
          ref={field}
          autoFocus
          size="lg"
          rows={5}
          value={description}
          disabled={disabled}
          placeholder={gt`Describe its job in your own words`}
          onChange={(event) => onDescriptionChange(event.target.value)}
        />
      </label>
      <div role="group" aria-label={gt`Examples`} className="flex flex-wrap gap-2">
        {examples.map((example) => (
          <Button
            key={example.role}
            size="sm"
            variant="outline"
            disabled={disabled || written}
            aria-pressed={example.text === description}
            onClick={() => {
              onDescriptionChange(example.text);
              field.current?.focus();
            }}
          >
            {example.role}
          </Button>
        ))}
      </div>
      <label className="grid gap-2 text-sm font-medium">
        {gt`Name`}
        <Input
          value={name}
          disabled={disabled}
          placeholder={gt`Leave empty and the bot picks its own`}
          onChange={(event) => onNameChange(event.target.value)}
        />
      </label>
      <div className="flex flex-wrap items-center justify-end gap-3">
        {missing !== null && (
          <p className="mr-auto text-sm text-muted-foreground">
            {missing === "provider" ? gt`Configure a provider first` : gt`Add a project first`}
          </p>
        )}
        <Button type="submit" data-track="bots.create_save" disabled={!canCreate}>
          {busy ? gt`Creating…` : gt`Create bot`}
        </Button>
      </div>
    </form>
  );
}
