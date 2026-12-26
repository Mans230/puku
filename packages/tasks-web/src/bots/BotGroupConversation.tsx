import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  CrownIcon,
  MessageSquareIcon,
  PencilIcon,
  SendIcon,
  UserIcon,
} from "lucide-react";
import { useRef, useState } from "react";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { activeBots } from "@t3tools/tasks-client/bots/bots";
import type { Bot, BotGroup, BotGroupMessage, TaskAgentId } from "@t3tools/tasks-contracts/v1";
import { Button } from "../../../../apps/web/src/components/ui/button.tsx";
import { Textarea } from "../../../../apps/web/src/components/ui/textarea.tsx";
import { randomUUID } from "../../../../apps/web/src/lib/utils.ts";
import { formatRelativeTimeLabel } from "../../../../apps/web/src/timestampFormat.ts";
import { readTasksWebClient, useTasksWebAccess } from "../environmentApi.ts";
import { TaskOutput } from "../ui/TaskOutput.tsx";
import { taskProjectsOf } from "../ui/taskProjects.ts";
import type { TasksWebProject } from "../ui/shared.ts";
import { useSidebarProjectSnapshots } from "../ui/useWorkspaceData.ts";
import { WorkspaceViewLayout } from "../ui/WorkspaceViewLayout.tsx";
import { BotAvatar, botPage, errorText, useBots } from "./botData.tsx";
import { BotGroupEditor, BotMessageDialog, useBotAction } from "./BotGroupDialogs.tsx";
import { useBotGroups } from "./BotGroupsPage.tsx";
import { useBotGroupFeed } from "./useBotGroupFeed.ts";

/** `/bots?groups=true&group=<id>`: what the person and a group's bots said to each other. */
export function BotGroupConversation({
  environmentId,
  groupId,
  canManage,
}: {
  readonly environmentId: EnvironmentId;
  readonly groupId: string;
  readonly canManage: boolean;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const access = useTasksWebAccess(environmentId);
  const { bots, loaded, failed, unsupported } = useBots(environmentId);
  const { groups, error, refresh } = useBotGroups(environmentId, access.canReadAgents);
  const group = groups?.find((entry) => entry.id === groupId);
  // Kept here, so the editor and what was typed stay when another client deletes the group.
  const [editing, setEditing] = useState<BotGroup | null>(null);
  const back = () => void navigate(botPage(environmentId, { groups: true }));
  const unavailable = access.availability === "unavailable" || unsupported;
  return (
    <WorkspaceViewLayout
      title={group?.name ?? gt`Bot groups`}
      onNavigateBack={back}
      navigateOnEscape={false}
      inset={false}
      leadingAction={{ ariaLabel: gt`Back`, icon: <ArrowLeftIcon />, onClick: back }}
    >
      {group && loaded ? (
        <Conversation
          key={group.id}
          environmentId={environmentId}
          group={group}
          bots={bots}
          canManage={canManage}
          onEdit={() => setEditing(group)}
        />
      ) : (
        <p role="status" className="p-6 text-sm text-muted-foreground">
          {unavailable
            ? gt`Bots are unavailable on this computer.`
            : failed
              ? gt`Couldn't load bots.`
              : error !== null
                ? errorText(error, gt)
                : groups && !group
                  ? gt`This group no longer exists.`
                  : gt`Loading…`}
        </p>
      )}
      {editing && canManage ? (
        <BotGroupEditor
          environmentId={environmentId}
          projectId={editing.projectId}
          bots={bots}
          group={editing}
          close={() => setEditing(null)}
          saved={() => {
            setEditing(null);
            refresh();
          }}
        />
      ) : null}
    </WorkspaceViewLayout>
  );
}

function Conversation({
  environmentId,
  group,
  bots,
  canManage,
  onEdit,
}: {
  readonly environmentId: EnvironmentId;
  readonly group: BotGroup;
  readonly bots: ReadonlyArray<Bot>;
  readonly canManage: boolean;
  readonly onEdit: () => void;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const [messaging, setMessaging] = useState(false);
  const snapshots = useSidebarProjectSnapshots(false);
  const project = taskProjectsOf(snapshots).find(
    (entry) => entry.environmentId === environmentId && entry.id === group.projectId,
  );
  const projectBots = activeBots(bots).filter(
    (bot) => bot.agent.enabled && bot.projectId === group.projectId,
  );
  const members = projectBots.filter((bot) => group.memberIds.includes(bot.agent.id));
  const president = members.find((bot) => bot.agent.id === group.presidentId);
  const feed = useBotGroupFeed(
    environmentId,
    group.id,
    members.map((bot) => bot.threadId),
  );
  const openChat = (threadId: ThreadId) =>
    void navigate({ to: "/$environmentId/$threadId", params: { environmentId, threadId } });
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="mx-auto flex w-full max-w-3xl flex-wrap items-center justify-between gap-2 border-b px-4 py-2">
        <div className="flex flex-wrap items-center gap-1">
          {members.map((bot) => (
            <Button
              key={bot.agent.id}
              size="sm"
              variant="ghost"
              onClick={() => openChat(bot.threadId)}
            >
              <BotAvatar id={bot.agent.id} appearance={bot.appearance} state="idle" size={18} />
              {bot.agent.name}
              {bot === president && (
                <CrownIcon role="img" aria-label={gt`President Bot`} className="size-3.5" />
              )}
            </Button>
          ))}
        </div>
        {canManage && (
          <div className="flex gap-1">
            {members.length > 1 && (
              <Button size="sm" variant="ghost" onClick={() => setMessaging(true)}>
                <MessageSquareIcon />
                {gt`Bot-to-bot message`}
              </Button>
            )}
            <Button size="sm" variant="ghost" onClick={onEdit}>
              <PencilIcon />
              {gt`Edit group`}
            </Button>
          </div>
        )}
      </div>
      {/* Reversed, so the browser keeps the newest message in view as others arrive. */}
      <div className="flex min-h-0 flex-1 flex-col-reverse overflow-y-auto scrollbar-gutter-both">
        <div className="mx-auto w-full max-w-3xl px-4 py-6">
          {feed.unsupported ? (
            <p className="text-sm text-muted-foreground">{gt`This computer runs an older Up.computer that can't show the group's conversation. Update it, or read the replies in the President Bot's chat.`}</p>
          ) : (
            <>
              {feed.messages === null && feed.error === null ? (
                <p role="status" className="text-sm text-muted-foreground">{gt`Loading…`}</p>
              ) : feed.messages?.length === 0 ? (
                <p className="text-center text-sm text-muted-foreground">
                  {president
                    ? gt`Nothing here yet. Tell ${{ bot: president.agent.name }} what the group should do.`
                    : gt`Nothing here yet.`}
                </p>
              ) : null}
              <ol role="log" aria-label={gt`Conversation`} className="space-y-6 empty:hidden">
                {feed.messages?.map((message) => (
                  <GroupMessage
                    key={`${message.messageId}:${message.kind}`}
                    environmentId={environmentId}
                    message={message}
                    bots={bots}
                    project={project}
                    onOpenChat={openChat}
                  />
                ))}
              </ol>
              {feed.error !== null && (
                <div role="alert" className="mt-4 flex items-center justify-between gap-3">
                  <p className="text-sm text-destructive">{errorText(feed.error, gt)}</p>
                  <Button size="sm" variant="outline" onClick={feed.refresh}>{gt`Retry`}</Button>
                </div>
              )}
            </>
          )}
        </div>
      </div>
      {canManage && (
        <div className="mx-auto w-full max-w-3xl px-4 pt-2 pb-4">
          {president ? (
            <GroupComposer
              environmentId={environmentId}
              group={group}
              president={president}
              onSent={(threadId) => (feed.unsupported ? openChat(threadId) : feed.refresh())}
            />
          ) : (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-dashed p-4">
              <p className="min-w-0 flex-1 basis-64 text-sm text-muted-foreground">{gt`A President Bot takes your message and shares the work with the others. This group has none.`}</p>
              <Button size="sm" onClick={onEdit}>
                <CrownIcon />
                {gt`Choose a President Bot`}
              </Button>
            </div>
          )}
        </div>
      )}
      {messaging ? (
        <BotMessageDialog
          environmentId={environmentId}
          group={group}
          bots={members}
          sender={undefined}
          close={() => setMessaging(false)}
        />
      ) : null}
    </div>
  );
}

function GroupMessage({
  environmentId,
  message,
  bots,
  project,
  onOpenChat,
}: {
  readonly environmentId: EnvironmentId;
  readonly message: BotGroupMessage;
  readonly bots: ReadonlyArray<Bot>;
  readonly project: TasksWebProject | undefined;
  readonly onOpenChat: (threadId: ThreadId) => void;
}) {
  const gt = useGT();
  const sender = bots.find((bot) => bot.agent.id === message.senderId);
  const recipient = bots.find((bot) => bot.agent.id === message.recipientId);
  const nameOf = (id: TaskAgentId | null, bot: Bot | undefined) =>
    id === null ? gt`You` : (bot?.agent.name ?? gt`Removed bot`);
  const status = message.kind === "reply" ? "done" : message.status;
  const recipientName = nameOf(message.recipientId, recipient);
  return (
    <li className="flex gap-3">
      <span className="flex size-8 shrink-0 items-center justify-center">
        {message.senderId === null ? (
          <span className="flex size-7 items-center justify-center rounded-full bg-muted">
            <UserIcon aria-hidden className="size-4 text-muted-foreground" />
          </span>
        ) : (
          <BotAvatar id={message.senderId} appearance={sender?.appearance} state="idle" size={28} />
        )}
      </span>
      <div className="min-w-0 flex-1">
        <p className="flex min-h-8 flex-wrap items-center gap-x-1.5 text-sm">
          <span className="font-medium">{nameOf(message.senderId, sender)}</span>
          <ArrowRightIcon
            role="img"
            aria-label={gt({ context: "between a message's sender and recipient" })`to`}
            className="size-3.5 text-muted-foreground"
          />
          {message.recipientId !== null && (
            <BotAvatar
              id={message.recipientId}
              appearance={recipient?.appearance}
              state="idle"
              size={16}
            />
          )}
          <span className="text-muted-foreground">{recipientName}</span>
          <span className="text-xs text-muted-foreground">
            {formatRelativeTimeLabel(message.createdAt)}
          </span>
        </p>
        <div className="-mx-3">
          <TaskOutput
            text={message.text}
            environmentId={environmentId}
            cwd={project?.workspaceRoot}
            fileWindow={project && { projectName: project.name, projectId: project.id }}
          />
        </div>
        {status === "done" ? null : (
          <div
            data-status={status}
            className="flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground"
          >
            <span className={status === "failed" ? "text-destructive" : undefined}>
              {status === "queued"
                ? gt`Waiting for ${{ bot: recipientName }} to finish other work`
                : status === "working"
                  ? gt`${{ bot: recipientName }} is working on it`
                  : status === "needs-input"
                    ? gt`${{ bot: recipientName }} needs your input`
                    : gt`${{ bot: recipientName }} couldn't finish`}
            </span>
            {status === "needs-input" || status === "failed" ? (
              <Button
                size="xs"
                variant={status === "failed" ? "ghost" : "outline"}
                aria-label={gt`Open ${{ bot: recipientName }}'s chat`}
                onClick={() => onOpenChat(message.threadId)}
              >{gt`Open chat`}</Button>
            ) : null}
          </div>
        )}
      </div>
    </li>
  );
}

function GroupComposer({
  environmentId,
  group,
  president,
  onSent,
}: {
  readonly environmentId: EnvironmentId;
  readonly group: BotGroup;
  readonly president: Bot;
  readonly onSent: (threadId: ThreadId) => void;
}) {
  const gt = useGT();
  const { busy, run, error } = useBotAction();
  const [text, setText] = useState("");
  const attempt = useRef<{ text: string; requestId: string } | null>(null);
  const send = () =>
    void run(async () => {
      const body = text.trim();
      if (!body) return;
      // A lost response must not start another turn when the person sends the same text again.
      if (attempt.current?.text !== body) attempt.current = { text: body, requestId: randomUUID() };
      const result = await readTasksWebClient(environmentId).bots.coordinate({
        groupId: group.id,
        text: body,
        requestId: attempt.current.requestId,
      });
      attempt.current = null;
      setText("");
      onSent(result.threadId);
    });
  return (
    <div className="space-y-2">
      {error}
      <div className="flex items-end gap-2">
        <div className="min-w-0 flex-1">
          <Textarea
            aria-label={gt`Message ${{ bot: president.agent.name }}`}
            placeholder={gt`Tell ${{ bot: president.agent.name }} what the group should do`}
            rows={2}
            value={text}
            readOnly={busy}
            maxLength={8000}
            onChange={(event) => setText(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                send();
              }
            }}
          />
        </div>
        <Button size="icon" aria-label={gt`Send`} disabled={busy || !text.trim()} onClick={send}>
          <SendIcon />
        </Button>
      </div>
    </div>
  );
}
