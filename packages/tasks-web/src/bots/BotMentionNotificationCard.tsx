import type { EnvironmentId } from "@t3tools/contracts";
import { botMentionTarget } from "@t3tools/tasks-client/bots/mentionTarget";
import { useGT } from "gt-react";
import { CircleAlertIcon, MessageCircleIcon } from "lucide-react";

import { InlineButton } from "../../../../apps/web/src/components/ui/button.tsx";
import type { ExperimentalWebNotificationCardProps } from "../../../../apps/web/src/product/WebFeature.ts";
import { formatShortTimestamp } from "../../../../apps/web/src/timestampFormat.ts";
import { BOT_NAME_CLASS, botAccentColor, botNameStyle } from "./botColors.ts";
import { BotAvatar, useBots } from "./botData.tsx";

function BotFace(props: {
  readonly environmentId: EnvironmentId;
  readonly agentId: string;
  readonly size: number;
}) {
  const { bots } = useBots(props.environmentId);
  const bot = bots.find((item) => item.agent.id === props.agentId);
  return (
    <span
      className="flex shrink-0 items-center justify-center text-muted-foreground"
      style={{ width: props.size, height: props.size }}
    >
      <BotAvatar id={props.agentId} appearance={bot?.appearance} state="idle" size={props.size} />
    </span>
  );
}

/**
 * Renders bot mention / group handoff notifications:
 * - Inside a group chat (`bot-group:*`): clean centered handoff dividers ("Assigned to [avatar] Name")
 *   and per-bot colored chat bubbles with the bot's own avatar and accent-colored name.
 * - Outside a group chat (1:1 bot-to-bot DM or `@mention` from another thread): compact relay card.
 */
export function BotMentionNotificationCard(props: ExperimentalWebNotificationCardProps) {
  const gt = useGT();
  const { notification } = props;
  const { bots } = useBots(props.environmentId);
  const isGroupRoom = Boolean(props.threadId?.startsWith("bot-group:"));
  if (notification.source.kind !== "bot_mention") return null;
  const { source } = notification;
  const bot = bots.find((item) => item.agent.id === source.agentId);
  const targetChatThreadId = botMentionTarget(source, notification.outcome, bot?.threadId);
  const accent = botAccentColor(source.agentId, bot?.appearance);
  const replied = source.step === "reply" && notification.outcome === "completed";

  const time = (
    <span className="shrink-0 font-mono text-3xs text-muted-foreground/80">
      {formatShortTimestamp(props.createdAt, props.timestampFormat)}
    </span>
  );

  // Group chat UX: centered handoff dividers + distinct per-bot colored bubbles.
  if (isGroupRoom) {
    if (source.step === "sent") {
      const detail = notification.detail?.trim();
      return (
        <div
          data-v2-item-type="notification"
          className="my-2 flex flex-col items-center gap-1 text-center"
        >
          <div className="flex max-w-full items-center gap-1.5 text-xs text-muted-foreground">
            <span className="truncate">{notification.summary}</span>
            <BotFace environmentId={props.environmentId} agentId={source.agentId} size={18} />
            {time}
          </div>
          {detail ? (
            <p className="max-w-lg rounded-lg bg-muted/40 px-2.5 py-1 text-xs whitespace-pre-wrap break-words text-muted-foreground">
              {detail}
            </p>
          ) : null}
        </div>
      );
    }

    if (replied) {
      return (
        <div data-v2-item-type="notification" className="my-1.5 flex items-start gap-2.5">
          <button
            type="button"
            className="mt-5 shrink-0 rounded-full transition-opacity hover:opacity-80"
            aria-label={gt`Open ${{ name: source.name }}'s chat`}
            onClick={() => props.onOpenThread(targetChatThreadId)}
          >
            <BotFace environmentId={props.environmentId} agentId={source.agentId} size={28} />
          </button>
          <div className="flex min-w-0 max-w-[85%] flex-col items-start gap-1">
            <div className="flex items-center gap-1.5 px-1">
              <button
                type="button"
                className={`text-xs font-semibold hover:underline ${BOT_NAME_CLASS}`}
                style={botNameStyle(accent)}
                onClick={() => props.onOpenThread(targetChatThreadId)}
              >
                {source.name}
              </button>
              {time}
            </div>
            <div
              className="min-w-0 rounded-2xl rounded-tl-md border border-border/60 bg-muted/55 px-3.5 py-2.5 text-sm text-foreground"
              style={{ borderLeftColor: accent, borderLeftWidth: 2 }}
            >
              {notification.detail ? props.renderMarkdown(notification.detail) : null}
            </div>
          </div>
        </div>
      );
    }
  }

  const openChat = (
    <InlineButton
      tone="muted"
      aria-label={gt`Open ${{ name: source.name }}'s chat`}
      onClick={() => props.onOpenThread(targetChatThreadId)}
    >
      {gt`Open chat`}
    </InlineButton>
  );

  if (source.step === "sent") {
    // Only the summary tells who sent it: the server writes this for a person's message.
    const byPerson = notification.summary === `Sent to ${source.name}`;
    return (
      <div data-v2-item-type="notification" className="flex flex-col gap-1 px-0.5 py-1">
        <div className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
          <BotFace environmentId={props.environmentId} agentId={source.agentId} size={16} />
          <span className="min-w-0 flex-1 truncate">
            {byPerson ? gt`You asked ${{ name: source.name }}` : notification.summary}
          </span>
          {time}
        </div>
        {notification.detail ? (
          <p className="ps-6 text-xs whitespace-pre-wrap break-words text-foreground">
            {notification.detail}
          </p>
        ) : null}
      </div>
    );
  }
  return (
    <div
      data-v2-item-type="notification"
      className="flex flex-col gap-1.5 rounded-md border border-border/70 px-2.5 py-2"
    >
      {/* The Open chat button takes the row's text size. */}
      <div className="flex min-w-0 items-center gap-2 text-xs">
        {source.step === "request" ? (
          <MessageCircleIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
        ) : replied ? (
          <BotFace environmentId={props.environmentId} agentId={source.agentId} size={20} />
        ) : (
          <CircleAlertIcon aria-hidden className="size-4 shrink-0 text-destructive" />
        )}
        <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
          {replied ? source.name : notification.summary}
        </span>
        {openChat}
        {time}
      </div>
      {notification.detail ? (
        replied ? (
          props.renderMarkdown(notification.detail)
        ) : (
          <p className="text-xs whitespace-pre-wrap break-words text-muted-foreground">
            {notification.detail}
          </p>
        )
      ) : null}
    </div>
  );
}
