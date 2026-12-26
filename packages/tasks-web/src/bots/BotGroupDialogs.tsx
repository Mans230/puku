import { useNavigate } from "@tanstack/react-router";
import { useRef, useState } from "react";
import { useGT } from "gt-react";
import { ArrowRightLeftIcon, SendIcon, Trash2Icon } from "lucide-react";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { type Bot, type BotGroup, type TaskAgentId } from "@t3tools/tasks-contracts/v1";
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
import { BotAvatar, errorText } from "./botData.tsx";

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

function useBotAction() {
  const gt = useGT();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (send: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await send();
    } catch (cause) {
      setError(errorText(cause, gt));
    }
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

export function BotGroupEditor({
  environmentId,
  bots,
  group,
  projectId,
  close,
  saved,
}: BotDialogProps & {
  readonly projectId: ProjectId;
  readonly saved: () => void;
}) {
  const gt = useGT();
  const client = readTasksWebClient(environmentId).bots;
  const [id] = useState(() => group?.id ?? randomUUID());
  const [name, setName] = useState(group?.name ?? "");
  const [description, setDescription] = useState(group?.description ?? "");
  const [ids, setIds] = useState<readonly TaskAgentId[]>(group?.memberIds ?? []);
  const [president, setPresident] = useState(group?.presidentId ?? null);
  const [deleting, setDeleting] = useState(false);
  const { busy, run, error } = useBotAction();
  const members = bots.filter((bot) => ids.includes(bot.agent.id));
  const memberIds = members.map((bot) => bot.agent.id);
  const presidentId = president && memberIds.includes(president) ? president : null;
  const save = () =>
    void run(async () => {
      await client.saveGroup({
        id,
        name: name.trim(),
        description: description.trim(),
        projectId,
        memberIds,
        presidentId,
      });
      saved();
    });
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
          <DialogDescription>{gt`The President Bot receives your task and can ask members for help.`}</DialogDescription>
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
            {gt`Description`}
            <Textarea
              value={description}
              disabled={busy}
              maxLength={2000}
              onChange={(event) => setDescription(event.target.value)}
            />
          </label>
          <fieldset className="space-y-2">
            <legend className="flex w-full justify-between text-sm font-medium">
              {gt`Members`}
              <span className="font-normal text-muted-foreground tabular-nums">
                {members.length} / 32
              </span>
            </legend>
            <div className="max-h-52 overflow-y-auto rounded-lg border p-1">
              {bots.length === 0 && (
                <p className="p-2 text-sm text-muted-foreground">{gt`No bots in this project`}</p>
              )}
              {bots.map((bot) => {
                const botId = bot.agent.id;
                const included = ids.includes(botId);
                return (
                  <label
                    key={botId}
                    className="flex cursor-pointer items-center gap-3 rounded-md px-2 py-2 text-sm hover:bg-muted has-data-disabled:cursor-default"
                  >
                    <Checkbox
                      checked={included}
                      disabled={busy || (!included && members.length >= 32)}
                      onCheckedChange={(checked) => {
                        setIds(checked ? [...ids, botId] : ids.filter((entry) => entry !== botId));
                        if (!checked && president === botId) setPresident(null);
                      }}
                    />
                    <BotName bot={bot} />
                  </label>
                );
              })}
            </div>
          </fieldset>
          <BotPicker
            label={gt`President Bot`}
            bots={members}
            value={presidentId}
            disabled={busy}
            optional
            onPick={setPresident}
          />
          {!deleting && error}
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
          <Button disabled={busy || !name.trim() || !members.length} onClick={save}>
            {group ? gt`Save changes` : gt`Create group`}
          </Button>
        </DialogFooter>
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

export function BotMessageDialog({
  environmentId,
  group,
  bots,
  sender,
  coordinate,
  close,
}: BotDialogProps & {
  readonly sender: Bot | undefined;
  readonly coordinate: boolean;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const { busy, run, error } = useBotAction();
  const [text, setText] = useState("");
  const [from, setFrom] = useState(sender?.agent.id ?? bots[0]?.agent.id ?? null);
  const [to, setTo] = useState(bots.find((bot) => bot.agent.id !== from)?.agent.id ?? null);
  const source = bots.find((bot) => bot.agent.id === from);
  const target = bots.find((bot) => bot.agent.id === to && bot !== source);
  const president = bots.find((bot) => bot.agent.id === group?.presidentId);
  const attempt = useRef<{ key: string; requestId: string } | null>(null);
  const ready = coordinate ? president && group : source && target;
  const send = () =>
    void run(async () => {
      const body = text.trim();
      if (!body || !ready) return;
      // A lost response must not start another turn when the user retries the same message.
      const key = JSON.stringify([group?.id, from, to, body]);
      if (attempt.current?.key !== key) attempt.current = { key, requestId: randomUUID() };
      const input = { text: body, requestId: attempt.current.requestId };
      const client = readTasksWebClient(environmentId).bots;
      const result =
        coordinate && group
          ? await client.coordinate({ ...input, groupId: group.id })
          : await client.sendMessage({
              ...input,
              senderId: source!.agent.id,
              recipientId: target!.agent.id,
              ...(group && { groupId: group.id }),
            });
      await navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId, threadId: result.threadId },
        replace: Boolean(sender),
      });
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
          <DialogTitle>
            {coordinate ? gt`Work together` : gt`Bot-to-bot message`}
            {!coordinate && group && (
              <span className="font-normal text-muted-foreground"> · {group.name}</span>
            )}
          </DialogTitle>
          <DialogDescription>
            {coordinate && group && president
              ? gt`${{ bot: president.agent.name }} will coordinate ${{ group: group.name }} in its chat.`
              : gt`Replies appear in the sending bot's chat.`}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {!coordinate && (
            <div className="grid items-end gap-2 sm:grid-cols-[1fr_auto_1fr]">
              <BotPicker
                label={gt`From`}
                bots={bots}
                value={from}
                disabled={busy}
                onPick={(id) => {
                  if (id === to) setTo(from);
                  setFrom(id);
                }}
              />
              <div className="hidden sm:block">
                <Button
                  size="icon"
                  variant="ghost"
                  aria-label={gt`Swap bots`}
                  title={gt`Swap bots`}
                  disabled={busy || !ready}
                  onClick={() => {
                    setFrom(to);
                    setTo(from);
                  }}
                >
                  <ArrowRightLeftIcon />
                </Button>
              </div>
              <BotPicker
                label={gt`To`}
                bots={bots.filter((bot) => bot.agent.id !== from)}
                value={to}
                disabled={busy}
                onPick={setTo}
              />
            </div>
          )}
          <label className="grid gap-2 text-sm font-medium">
            {coordinate ? gt`Group task` : gt`Message`}
            <Textarea
              rows={5}
              value={text}
              disabled={busy}
              maxLength={8000}
              onChange={(event) => setText(event.target.value)}
              onKeyDown={(event) => {
                if (
                  event.key === "Enter" &&
                  (event.ctrlKey || event.metaKey) &&
                  !event.nativeEvent.isComposing
                ) {
                  event.preventDefault();
                  send();
                }
              }}
            />
          </label>
          {!ready && (
            <p
              role="alert"
              className="text-sm text-muted-foreground"
            >{gt`Some members are no longer available in this project.`}</p>
          )}
          {error}
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={close}>{gt`Cancel`}</Button>
          <Button disabled={busy || !ready || !text.trim()} onClick={send}>
            <SendIcon />
            {busy ? gt`Sending…` : gt`Send`}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
