import type {
  OrchestrationV2NotificationSource,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import { use, type ReactNode } from "react";

import ChatMarkdown from "../components/ChatMarkdown";
import { TimelineRowCtx } from "../components/chat/timelineRowContext";
import { MESSAGE_HEADING_LEVEL } from "../components/chat/TimelineRowParts";
import type { ChatMessage } from "../types";
import { WEB_PRODUCT } from "./productEntry";

const NOTIFICATION_CARDS = WEB_PRODUCT.features.flatMap((feature) =>
  feature.notificationCard ? [{ id: feature.id, ...feature.notificationCard }] : [],
);

const ASSISTANT_MESSAGE_WRAPPERS = WEB_PRODUCT.features.flatMap((feature) =>
  feature.assistantMessageWrapper
    ? [{ id: feature.id, Component: feature.assistantMessageWrapper }]
    : [],
);

export const hasProductNotificationCard = (kind: OrchestrationV2NotificationSource["kind"]) =>
  NOTIFICATION_CARDS.some((entry) => entry.kinds.includes(kind));

export function ProductAssistantMessageWrapper(props: {
  readonly message: ChatMessage;
  readonly metaOnly?: boolean;
  readonly text: string;
  readonly children: ReactNode;
}) {
  const ctx = use(TimelineRowCtx);
  const threadId = ctx.threadRef?.threadId;
  if (!threadId || ASSISTANT_MESSAGE_WRAPPERS.length === 0) {
    return <>{props.children}</>;
  }
  return ASSISTANT_MESSAGE_WRAPPERS.reduceRight<ReactNode>(
    (acc, { id, Component }) => (
      <Component
        key={id}
        metaOnly={props.metaOnly ?? false}
        environmentId={ctx.activeThreadEnvironmentId}
        threadId={threadId}
        reply={{
          runId: props.message.runId,
          text: props.text,
          streaming: props.message.streaming,
          hasAttachments: Boolean(props.message.attachments?.length),
        }}
        onOpenThread={ctx.onOpenThread}
      >
        {acc}
      </Component>
    ),
    props.children,
  );
}

export function ProductNotificationCard(props: {
  readonly item: Extract<OrchestrationV2TurnItem, { type: "notification" }>;
  readonly createdAt: string;
}) {
  const ctx = use(TimelineRowCtx);
  const entry = NOTIFICATION_CARDS.find((candidate) =>
    candidate.kinds.includes(props.item.source.kind),
  );
  if (!entry) return null;
  const renderMarkdown = (text: string) => (
    <ChatMarkdown
      className="text-foreground"
      text={text}
      cwd={ctx.markdownCwd}
      threadRef={ctx.threadRef ?? undefined}
      skills={ctx.skills}
      isStreaming={false}
      headingLevelOffset={MESSAGE_HEADING_LEVEL}
      onUseArtifactTemplate={ctx.onUseArtifactTemplate}
      onImageExpand={ctx.onImageExpand}
    />
  );
  return (
    <entry.component
      environmentId={ctx.activeThreadEnvironmentId}
      threadId={ctx.threadRef?.threadId}
      notification={props.item}
      createdAt={props.createdAt}
      timestampFormat={ctx.timestampFormat}
      onOpenThread={ctx.onOpenThread}
      renderMarkdown={renderMarkdown}
    />
  );
}
