import { groupReplyState } from "@t3tools/tasks-client/bots/groupTurn";
import { useGT } from "gt-react";
import { CrownIcon } from "lucide-react";

import type { ExperimentalWebAssistantMessageWrapperProps } from "../../../../apps/web/src/product/WebFeature.ts";
import { useQuietThreadProjection } from "../../../../apps/web/src/state/entities.ts";
import { BOT_NAME_CLASS, botAccentColor, botNameStyle } from "./botColors.ts";
import { BotAvatar, useBots } from "./botData.tsx";
import { useBotGroups } from "./groupData.ts";

/**
 * Wraps the chief bot's assistant replies in `bot-group:*` rooms with the same
 * per-bot colored avatar, accent-colored name, Chief crown badge, and chat bubble
 * used for every member bot reply. A silent reply is left out.
 */
export function BotGroupAssistantMessage(props: ExperimentalWebAssistantMessageWrapperProps) {
  const gt = useGT();
  const isGroupRoom = props.threadId.startsWith("bot-group:");
  const { bots } = useBots(props.environmentId);
  const { groups } = useBotGroups(props.environmentId, isGroupRoom);
  const structure = useQuietThreadProjection(
    isGroupRoom ? { environmentId: props.environmentId, threadId: props.threadId } : null,
  );

  if (!isGroupRoom) {
    return <>{props.children}</>;
  }

  const group = groups?.find((item) => item.threadId === props.threadId);
  const { chiefId, hidden } = groupReplyState(props.reply, structure?.projection, group);
  if (hidden) return null;
  const chief = bots.find((item) => item.agent.id === chiefId);

  if (!chief || props.metaOnly) {
    return <>{props.children}</>;
  }

  const accent = botAccentColor(chief.agent.id, chief.appearance);

  return (
    <div className="my-1.5 flex items-start gap-2.5">
      <button
        type="button"
        className="mt-5 shrink-0 rounded-full transition-opacity hover:opacity-80"
        aria-label={gt`Open ${{ name: chief.agent.name }}'s chat`}
        onClick={() => props.onOpenThread(chief.threadId)}
      >
        <BotAvatar id={chief.agent.id} appearance={chief.appearance} state="idle" size={28} />
      </button>
      <div className="flex min-w-0 max-w-[85%] flex-col items-start gap-1">
        <button
          type="button"
          className={`flex items-center gap-1 px-1 text-xs font-semibold hover:underline ${BOT_NAME_CLASS}`}
          style={botNameStyle(accent)}
          onClick={() => props.onOpenThread(chief.threadId)}
        >
          <span>{chief.agent.name}</span>
          <CrownIcon aria-label={gt`Chief bot`} className="size-3 shrink-0" />
        </button>
        <div
          className="min-w-0 rounded-2xl rounded-tl-md border border-border/60 bg-muted/55 px-3.5 py-2"
          style={{ borderLeftColor: accent, borderLeftWidth: 2 }}
        >
          {props.children}
        </div>
      </div>
    </div>
  );
}
