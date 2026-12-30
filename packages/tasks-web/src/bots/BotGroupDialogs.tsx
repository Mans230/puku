import { useNavigate } from "@tanstack/react-router";
import { useRef, useState } from "react";
import { useGT } from "gt-react";
import { Trash2Icon } from "lucide-react";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { mergeGroupSettings, sameGroup } from "@t3tools/tasks-client/bots/groupList";
import { isBotArchived } from "@t3tools/tasks-client/bots/bots";
import {
  type Bot,
  type BotGroup,
  defaultBotGroupSettings,
  validGroupFolders,
  type BotGroupAction,
  type BotGroupWriteInput,
  type TaskAgentId,
} from "@t3tools/tasks-contracts/v1";
import { Button } from "../../../../apps/web/src/components/ui/button.tsx";
import { Checkbox } from "../../../../apps/web/src/components/ui/checkbox.tsx";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../../../../apps/web/src/components/ui/dialog.tsx";
import {
  AlertDialog,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../../../../apps/web/src/components/ui/alert-dialog.tsx";
import { Input } from "../../../../apps/web/src/components/ui/input.tsx";
import { Textarea } from "../../../../apps/web/src/components/ui/textarea.tsx";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../../../../apps/web/src/components/ui/select.tsx";
import { randomUUID } from "../../../../apps/web/src/lib/utils.ts";
import { readTasksWebClient } from "../environmentApi.ts";
import { BotAvatar, botPage, errorText } from "./botData.tsx";
import { groupLists } from "./groupData.ts";

interface BotDialogProps {
  readonly environmentId: EnvironmentId;
  readonly bots: readonly Bot[];
  readonly group: BotGroup | undefined;
  readonly close: () => void;
}

function BotName({ bot }: { readonly bot: Bot }) {
  return (
    <span className="flex min-w-0 items-center gap-2">
      <BotAvatar id={bot.agent.id} appearance={bot.appearance} state="idle" size={20} />
      <span className="truncate">{bot.agent.name}</span>
    </span>
  );
}

function BotPicker({
  label,
  bots,
  value,
  disabled,
  onPick,
  optional,
}: {
  readonly label: string;
  readonly bots: readonly Bot[];
  readonly value: TaskAgentId | null;
  readonly disabled: boolean;
  readonly onPick: (id: TaskAgentId | null) => void;
  readonly optional?: boolean;
}) {
  const gt = useGT();
  const selected = bots.find((bot) => bot.agent.id === value);
  return (
    <div className="min-w-0 space-y-2">
      <p className="text-sm font-medium">{label}</p>
      <Select
        value={selected?.agent.id ?? ""}
        disabled={disabled || !bots.length}
        onValueChange={(id) => onPick(bots.find((bot) => bot.agent.id === id)?.agent.id ?? null)}
      >
        <SelectTrigger aria-label={label}>
          <SelectValue>
            {selected ? <BotName bot={selected} /> : optional ? gt`None` : gt`Choose a bot`}
          </SelectValue>
        </SelectTrigger>
        <SelectPopup alignItemWithTrigger={false}>
          {optional && <SelectItem value="">{gt`None`}</SelectItem>}
          {bots.map((bot) => (
            <SelectItem key={bot.agent.id} value={bot.agent.id}>
              <BotName bot={bot} />
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    </div>
  );
}

/** One bot request at a time, with its failure in plain words. */
export function useBotAction() {
  const gt = useGT();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Two clicks can land before the busy state renders.
  const running = useRef(false);
  const run = async (send: () => Promise<void>) => {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setError(null);
    try {
      await send();
    } catch (cause) {
      setError(errorText(cause, gt));
    }
    running.current = false;
    setBusy(false);
  };
  return {
    busy,
    run,
    error: error && (
      <p role="alert" className="text-sm text-destructive wrap-anywhere">
        {error}
      </p>
    ),
  };
}

type GroupFields = Pick<
  BotGroup,
  "name" | "description" | "memberIds" | "presidentId" | "settings"
>;

/** Puts the edits made to `base` on top of `latest`, so an untouched field is not reverted. */
function rebaseGroup(base: GroupFields, edited: GroupFields, latest: GroupFields): GroupFields {
  return {
    name: edited.name === base.name ? latest.name : edited.name,
    description: edited.description === base.description ? latest.description : edited.description,
    settings: mergeGroupSettings(
      base.settings,
      edited.settings ?? defaultBotGroupSettings,
      latest.settings,
    ),
    memberIds: [
      ...latest.memberIds.filter(
        (id) => edited.memberIds.includes(id) || !base.memberIds.includes(id),
      ),
      ...edited.memberIds.filter(
        (id) => !base.memberIds.includes(id) && !latest.memberIds.includes(id),
      ),
    ],
    presidentId: edited.presidentId === base.presidentId ? latest.presidentId : edited.presidentId,
  };
}

/** `bots` holds every bot, so members that became inactive can be shown and kept. */
export function BotGroupEditor({
  environmentId,
  bots,
  group: opened,
  projectId,
  close,
  saved,
}: BotDialogProps & {
  readonly projectId: ProjectId;
  /** Gets no group after a deletion. An action opens the chat itself and calls only `close`. */
  readonly saved: (updated?: BotGroup) => void;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const client = readTasksWebClient(environmentId).bots;
  // The version being edited, not the page's, which moves on when another client saves.
  const [group, setGroup] = useState(opened);
  const [notice, setNotice] = useState<string | null>(null);
  const [id] = useState(() => group?.id ?? randomUUID());
  const [name, setName] = useState(group?.name ?? "");
  const [description, setDescription] = useState(group?.description ?? "");
  const [settings, setSettings] = useState(group?.settings ?? defaultBotGroupSettings);
  const [folders, setFolders] = useState(() => settings.folders.join("\n"));
  const [action, setAction] = useState<BotGroupAction | null>(null);
  const paths = [
    ...new Set(
      folders
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean),
    ),
  ];
  const validPaths = validGroupFolders(paths);
  const draft = { ...settings, folders: paths };
  const [ids, setIds] = useState<readonly TaskAgentId[]>(group?.memberIds ?? []);
  const [president, setPresident] = useState(group?.presidentId ?? null);
  const [deleting, setDeleting] = useState(false);
  const { busy, run, error } = useBotAction();
  const available = bots.filter(
    (bot) => bot.projectId === projectId && bot.agent.enabled && !isBotArchived(bot),
  );
  const inactiveIds = (group?.memberIds ?? []).filter(
    (memberId) => !available.some((bot) => bot.agent.id === memberId),
  );
  const members = available.filter((bot) => ids.includes(bot.agent.id));
  const memberIds = group
    ? ids.filter((id) => members.some((bot) => bot.agent.id === id) || inactiveIds.includes(id))
    : members.map((bot) => bot.agent.id);
  const presidentId = president !== null && memberIds.includes(president) ? president : null;
  // An archived president keeps its post until someone picks another.
  const presidents = bots.filter(
    (bot) => members.includes(bot) || (bot.agent.id === presidentId && !available.includes(bot)),
  );
  const toggle = (botId: TaskAgentId, checked: boolean) => {
    setIds(checked ? [...ids, botId] : ids.filter((entry) => entry !== botId));
    if (!checked && president === botId) setPresident(null);
    // A group without a president has nobody to write to, so a new one starts with its first member.
    if (checked && !group && ids.length === 0) setPresident(botId);
  };
  /** Whether the failed save is settled: it went through after all, or `notice` explains it. */
  const recover = async (input: BotGroupWriteInput) => {
    const latest = (await client.groups({})).find((entry) => entry.id === id);
    if (latest?.updatedAt === group?.updatedAt) return false;
    if (latest && sameGroup(latest, input)) {
      saved(latest);
      return true;
    }
    setGroup(latest);
    if (!latest) {
      setNotice(
        gt`This group was deleted while you were editing. Your changes are still here. Save them as a new group, or cancel.`,
      );
      return true;
    }
    const next = rebaseGroup(
      group ?? latest,
      {
        name: input.name,
        description: input.description,
        memberIds: ids,
        presidentId: president,
        settings: draft,
      },
      latest,
    );
    setName(next.name);
    setDescription(next.description);
    setSettings(next.settings ?? defaultBotGroupSettings);
    setFolders(next.settings?.folders.join("\n") ?? "");
    setIds(next.memberIds);
    setPresident(next.presidentId);
    setNotice(
      gt`This group changed while you were editing. Your changes are still here, on top of the latest version. Check it, then save again.`,
    );
    return true;
  };
  const save = () => {
    setNotice(null);
    void run(async () => {
      const input = {
        id,
        name: name.trim(),
        description: description.trim(),
        settings: draft,
        projectId,
        memberIds,
        presidentId,
        expectedUpdatedAt: group?.updatedAt ?? null,
      };
      try {
        saved(await client.saveGroup(input));
      } catch (cause) {
        if (await recover(input).catch(() => false)) return;
        throw cause;
      }
    });
  };
  const runAction = (request: BotGroupAction) =>
    void run(async () => {
      if (!group) return;
      const threadId = await client.openGroup({ id, action: request });
      close();
      groupLists.opened(environmentId, group, threadId);
      await navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId, threadId },
        replace: true,
      });
    });
  const clean =
    group && sameGroup(group, { name, description, memberIds, presidentId, settings: draft });
  const retryOptions = [
    { id: "wait", title: gt`Wait for me` },
    { id: "backup", title: gt`Retry up to 3 times, then use a backup model` },
    { id: "lead", title: gt`Retry up to 3 times, then ask the Chief bot` },
  ] as const;
  const remove = () =>
    void run(async () => {
      await client.removeGroup({ id });
      saved();
    });

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) close();
      }}
    >
      <DialogPopup showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>{group ? gt`Edit group` : gt`New group`}</DialogTitle>
          <DialogDescription>{gt`The Chief bot coordinates the group and can assign work to members.`}</DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <label className="grid gap-2 text-sm font-medium">
            {gt`Group name`}
            <Input
              value={name}
              disabled={busy}
              maxLength={100}
              onChange={(event) => setName(event.target.value)}
            />
          </label>
          <label className="grid gap-2 text-sm font-medium">
            {gt`Title`}
            <Textarea
              value={description}
              placeholder={gt`Describe this group`}
              disabled={busy}
              maxLength={2000}
              onChange={(event) => setDescription(event.target.value)}
            />
          </label>
          <label className="grid gap-2 text-sm font-medium">
            {gt`Instructions`}
            <Textarea
              value={settings.instructions}
              disabled={busy}
              maxLength={8000}
              placeholder={gt`What will this group work on?`}
              onChange={(event) => setSettings({ ...settings, instructions: event.target.value })}
            />
          </label>
          <fieldset className="space-y-2">
            <legend className="flex w-full justify-between text-sm font-medium">
              {gt`Members`}
              <span className="font-normal text-muted-foreground tabular-nums">
                {memberIds.length} / 32
              </span>
            </legend>
            <div className="max-h-52 overflow-y-auto rounded-lg border p-1">
              {available.length + inactiveIds.length === 0 && (
                <p className="p-2 text-sm text-muted-foreground">{gt`No bots in this project`}</p>
              )}
              {available.map((bot) => {
                const botId = bot.agent.id;
                const included = ids.includes(botId);
                return (
                  <label
                    key={botId}
                    className="flex cursor-pointer items-center gap-3 rounded-md px-2 py-2 text-sm hover:bg-muted has-data-disabled:cursor-default"
                  >
                    <Checkbox
                      checked={included}
                      disabled={busy || (!included && memberIds.length >= 32)}
                      onCheckedChange={(checked) => toggle(botId, checked)}
                    />
                    <BotName bot={bot} />
                  </label>
                );
              })}
              {inactiveIds.map((botId) => {
                const bot = bots.find((entry) => entry.agent.id === botId);
                const included = ids.includes(botId);
                return (
                  <label
                    key={botId}
                    className="flex cursor-pointer items-center gap-3 rounded-md px-2 py-2 text-sm text-muted-foreground hover:bg-muted has-data-disabled:cursor-default"
                  >
                    <Checkbox
                      checked={included}
                      disabled={busy || (!included && memberIds.length >= 32)}
                      onCheckedChange={(checked) => toggle(botId, checked)}
                    />
                    {bot ? <BotName bot={bot} /> : <span>{gt`Removed bot`}</span>}
                    {bot && (
                      <span className="ml-auto shrink-0 text-xs">
                        {isBotArchived(bot)
                          ? gt({ context: "label on an archived bot" })`Archived`
                          : bot.agent.enabled
                            ? gt({
                                context: "label on a bot that moved to another project",
                              })`Unavailable`
                            : gt({ context: "label on a bot that is turned off" })`Turned off`}
                      </span>
                    )}
                  </label>
                );
              })}
            </div>
          </fieldset>
          <BotPicker
            label={gt`Chief bot`}
            bots={presidents}
            value={presidentId}
            disabled={busy}
            optional
            onPick={setPresident}
          />
          <div className="grid gap-2 text-sm font-medium">
            {gt`No reply from a bot`}
            <Select
              value={settings.retry}
              disabled={busy}
              onValueChange={(id) => {
                const option = retryOptions.find((entry) => entry.id === id);
                if (option) setSettings({ ...settings, retry: option.id });
              }}
            >
              <SelectTrigger aria-label={gt`No reply from a bot`}>
                <SelectValue>
                  {retryOptions.find((entry) => entry.id === settings.retry)?.title}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup alignItemWithTrigger={false}>
                {retryOptions.map((option) => (
                  <SelectItem key={option.id} value={option.id}>
                    {option.title}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
            <p className="text-xs font-normal text-muted-foreground">{gt`Only unanswered questions are retried. Tasks are never repeated.`}</p>
          </div>
          <div className="grid gap-2 text-sm font-medium">
            {gt`Bots at once`}
            <Select
              value={String(settings.maxConcurrent)}
              disabled={busy}
              onValueChange={(id) => {
                if (id) setSettings({ ...settings, maxConcurrent: Number(id) });
              }}
            >
              <SelectTrigger aria-label={gt`Bots at once`}>
                <SelectValue>
                  {settings.maxConcurrent === 2 ? gt`2 (default)` : settings.maxConcurrent}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup alignItemWithTrigger={false}>
                {Array.from({ length: 8 }, (_, i) => (
                  <SelectItem key={i} value={String(i + 1)}>
                    {i === 1 ? gt`2 (default)` : i + 1}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </div>
          <label className="grid gap-2 text-sm font-medium">
            {gt`Shared memories`}
            <Textarea
              value={settings.memories}
              disabled={busy}
              maxLength={8000}
              placeholder={gt`Facts every member should remember`}
              onChange={(event) => setSettings({ ...settings, memories: event.target.value })}
            />
          </label>
          <label className="grid gap-2 text-sm font-medium">
            {gt`Project folders`}
            <Textarea
              value={folders}
              aria-invalid={!validPaths}
              disabled={busy}
              maxLength={6012}
              placeholder={gt`One folder per line`}
              onChange={(event) => setFolders(event.target.value)}
            />
            {validPaths ? (
              <span className="text-xs font-normal text-muted-foreground">{gt`Add up to 12 paths relative to this project. Members use them as context with their existing permissions.`}</span>
            ) : (
              <span
                role="alert"
                className="text-xs font-normal text-destructive"
              >{gt`Use up to 12 paths inside this project, each 500 characters or fewer.`}</span>
            )}
          </label>
          {group && (
            <div className="flex flex-wrap gap-2 border-t pt-3">
              <Button
                disabled={busy || !clean}
                size="sm"
                variant="outline"
                onClick={() => {
                  close();
                  void navigate(botPage(environmentId, { groups: true, group: group.id }));
                }}
              >{gt`Earlier conversations`}</Button>
              {group.threadId && (
                <>
                  <Button
                    disabled={busy || !clean}
                    size="sm"
                    variant="outline"
                    onClick={() => setAction({ type: "new", threadId: group.threadId! })}
                  >{gt`New conversation`}</Button>
                  <Button
                    disabled={busy || !clean}
                    size="sm"
                    variant="outline"
                    onClick={() => runAction({ type: "compact", threadId: group.threadId! })}
                  >{gt`Compact context`}</Button>
                  <Button
                    disabled={busy || !clean}
                    size="sm"
                    variant="ghost-destructive"
                    onClick={() => setAction({ type: "deleteHistory", threadId: group.threadId! })}
                  >{gt`Delete history`}</Button>
                </>
              )}
            </div>
          )}
          {!deleting && !action && error}
          {notice && (
            <p role="alert" className="text-sm wrap-anywhere">
              {notice}
            </p>
          )}
        </DialogPanel>
        <DialogFooter>
          {group && (
            <div className="sm:mr-auto">
              <Button variant="ghost-destructive" disabled={busy} onClick={() => setDeleting(true)}>
                <Trash2Icon />
                {gt`Delete group`}
              </Button>
            </div>
          )}
          <Button variant="outline" disabled={busy} onClick={close}>{gt`Cancel`}</Button>
          <Button
            disabled={busy || !name.trim() || !memberIds.length || !validPaths}
            onClick={save}
          >
            {group ? gt`Save changes` : gt`Create group`}
          </Button>
        </DialogFooter>
        {action && (
          <AlertDialog
            open
            onOpenChange={(open) => {
              if (!open && !busy) setAction(null);
            }}
          >
            <AlertDialogPopup>
              <AlertDialogHeader>
                <AlertDialogTitle>
                  {action.type === "new"
                    ? gt`Start a new conversation?`
                    : gt`Delete this conversation?`}
                </AlertDialogTitle>
                <AlertDialogDescription>
                  {action.type === "new"
                    ? gt`The group keeps its setup and shared memories. Earlier messages stay in history.`
                    : gt`This removes the current group chat. Earlier conversations and the bots’ own chats stay.`}
                </AlertDialogDescription>
                {error}
              </AlertDialogHeader>
              <AlertDialogFooter>
                <Button
                  variant="outline"
                  disabled={busy}
                  onClick={() => setAction(null)}
                >{gt`Cancel`}</Button>
                <Button
                  variant={action.type === "new" ? "default" : "destructive"}
                  disabled={busy}
                  onClick={() => runAction(action)}
                >
                  {action.type === "new" ? gt`New conversation` : gt`Delete history`}
                </Button>
              </AlertDialogFooter>
            </AlertDialogPopup>
          </AlertDialog>
        )}
        {group && deleting && (
          <AlertDialog
            open
            onOpenChange={(open) => {
              if (!open && !busy) setDeleting(false);
            }}
          >
            <AlertDialogPopup>
              <AlertDialogHeader>
                <AlertDialogTitle>{gt`Delete ${{ name: group.name }}?`}</AlertDialogTitle>
                <AlertDialogDescription>{gt`The bots and their chats will stay in this project.`}</AlertDialogDescription>
                {error}
              </AlertDialogHeader>
              <AlertDialogFooter>
                <Button
                  variant="outline"
                  disabled={busy}
                  onClick={() => setDeleting(false)}
                >{gt`Cancel`}</Button>
                <Button
                  variant="destructive"
                  disabled={busy}
                  onClick={remove}
                >{gt`Delete group`}</Button>
              </AlertDialogFooter>
            </AlertDialogPopup>
          </AlertDialog>
        )}
      </DialogPopup>
    </Dialog>
  );
}
