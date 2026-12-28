import { useLayoutEffect, useState } from "react";
import { useNavigate, useParams } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { PlusIcon, UsersRoundIcon } from "lucide-react";
import * as Schema from "effect/Schema";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type ThreadId,
} from "@t3tools/contracts";
import { activeBots } from "@t3tools/tasks-client/bots/bots";
import type { Bot, BotGroup } from "@t3tools/tasks-contracts/v1";
import { useLocalStorage } from "../../../../apps/web/src/hooks/useLocalStorage.ts";
import { useEnvironmentScope } from "../../../../apps/web/src/state/session.ts";
import { SidebarCompactTooltip } from "../../../../apps/web/src/adaptiveSidebar/adaptiveSidebar.tsx";
import {
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
} from "../../../../apps/web/src/components/ui/sidebar.tsx";
import {
  SidebarSectionHeader,
  SidebarSectionHeaderAction,
} from "../../../../apps/web/src/sidebarProjects/SidebarSectionHeader.tsx";
import { useSidebarProjectScope } from "../../../../apps/web/src/sidebarProjects/sidebarProjectScope.ts";
import {
  SIDEBAR_MENU_SCOPE,
  SIDEBAR_SECTION_GAP,
  SIDEBAR_SECTION_HEADER_GAP,
} from "../../../../apps/web/src/sidebarMetrics/sidebarMetrics.ts";
import { claimSidebarThreads } from "../../../../apps/web/src/product/sidebarThreadClaims.ts";
import { useTasksWebAccess } from "../environmentApi.ts";
import { TaskThreadRunCounts } from "../ui/TaskThreadRunCounts.tsx";
import { BotAvatar, botPage, errorText, type BotSectionList } from "./botData.tsx";
import { botsInProjectScope } from "./botProjectScope.ts";
import { BotGroupEditor } from "./BotGroupDialogs.tsx";
import { useBotGroups, useOpenGroup } from "./groupData.ts";

function Faces({ group, bots }: { readonly group: BotGroup; readonly bots: readonly Bot[] }) {
  const lead = group.presidentId;
  const members =
    lead && group.memberIds.includes(lead)
      ? [...group.memberIds.filter((id) => id !== lead).slice(0, 1), lead]
      : group.memberIds.slice(0, 2);
  return (
    <span aria-hidden className="flex w-6 shrink-0 items-center justify-center -space-x-1.5">
      {members.map((id) => (
        <BotAvatar
          key={id}
          id={id}
          appearance={bots.find((bot) => bot.agent.id === id)?.appearance}
          state="idle"
          size={members.length > 1 ? 16 : 20}
        />
      ))}
      {!members.length && <UsersRoundIcon className="size-4" />}
    </span>
  );
}

function GroupRows({ environmentId, bots }: BotSectionList) {
  const gt = useGT();
  const params = useParams({ strict: false });
  const scope = useSidebarProjectScope();
  const canManage = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const needsLead = (group: BotGroup) =>
    !group.threadId &&
    !activeBots(bots).some(
      (bot) =>
        bot.projectId === group.projectId &&
        bot.agent.enabled &&
        bot.agent.id === group.presidentId,
    );
  const { groups = [], refresh, error } = useBotGroups(environmentId, true);
  const chat = useOpenGroup(environmentId, canManage);
  const [editing, edit] = useState<BotGroup>();
  const keys = groups
    .flatMap((group) =>
      group.threadId ? [scopedThreadKey(scopeThreadRef(environmentId, group.threadId))] : [],
    )
    .join("\n");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keep the same chat out of Threads, even when Groups is collapsed
  useLayoutEffect(
    () => claimSidebarThreads("groups:" + environmentId, keys ? keys.split("\n") : []),
    [environmentId, keys],
  );

  return (
    <>
      {botsInProjectScope(environmentId, groups, scope).map((group) => (
        <SidebarMenuItem key={group.id} className="flex items-center gap-1">
          <SidebarCompactTooltip label={group.name}>
            <SidebarMenuButton
              className="min-w-0 flex-1"
              isActive={
                !!group.threadId &&
                params.threadId === group.threadId &&
                params.environmentId === environmentId
              }
              aria-label={group.name}
              data-track="bots.group.open"
              onClick={() => {
                // Only a group's first chat needs a lead bot; the one it has still opens.
                if (canManage && needsLead(group)) edit(group);
                else void chat.open(group);
              }}
            >
              <Faces group={group} bots={bots} />
              <span className="flex-1 truncate">{group.name}</span>
            </SidebarMenuButton>
          </SidebarCompactTooltip>
          {group.threadId && (
            <span className="shrink-0 empty:hidden group-data-[collapsible=icon]:hidden">
              <TaskThreadRunCounts
                environmentId={environmentId}
                threadId={group.threadId}
                fallback={null}
              />
            </span>
          )}
        </SidebarMenuItem>
      ))}
      {error && (
        <li>
          <button type="button" className="px-3 py-1 text-xs" onClick={refresh}>{gt`Retry`}</button>
        </li>
      )}
      {chat.error !== null && (
        <li role="alert" className="px-3 py-1 text-xs text-destructive">
          {errorText(chat.error, gt)}
        </li>
      )}
      {editing && canManage && (
        <BotGroupEditor
          environmentId={environmentId}
          projectId={editing.projectId}
          bots={bots}
          group={editing}
          close={() => edit(undefined)}
          saved={(updated) => {
            edit(undefined);
            refresh();
            if (updated && !needsLead(updated)) void chat.open(updated);
          }}
        />
      )}
    </>
  );
}

export function GroupChatsSection({ lists }: { readonly lists: readonly BotSectionList[] }) {
  const gt = useGT();
  const navigate = useNavigate();
  const [open, setOpen] = useLocalStorage("upcomputer:groups-open", true, Schema.Boolean);
  const environmentId = lists[0]?.environmentId ?? null;
  const canManage = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  return (
    <div className={SIDEBAR_SECTION_GAP}>
      <SidebarSectionHeader
        title={gt`Groups`}
        open={open}
        onToggle={() => setOpen(!open)}
        action={
          environmentId !== null &&
          canManage && (
            <SidebarSectionHeaderAction
              label={gt`New group`}
              track="bots.group.create"
              onClick={() => void navigate(botPage(environmentId, { groups: true }))}
            >
              <PlusIcon />
            </SidebarSectionHeaderAction>
          )
        }
      />
      <div hidden={!open} className={`${SIDEBAR_SECTION_HEADER_GAP} ${SIDEBAR_MENU_SCOPE}`}>
        <SidebarMenu>
          {lists.map((list) => (
            <GroupRows key={list.environmentId} {...list} />
          ))}
        </SidebarMenu>
      </div>
    </div>
  );
}

export function GroupChatHeader({
  environmentId,
  threadId,
  bots,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly bots: readonly Bot[];
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const access = useTasksWebAccess(environmentId);
  const { groups, refresh } = useBotGroups(environmentId, access.canReadAgents);
  const group = groups?.find((item) => item.threadId === threadId);
  const canManage = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const [editing, edit] = useState<BotGroup>();
  return (
    <>
      {group && (
        <button
          type="button"
          className="flex min-w-0 items-center gap-1.5 rounded-full bg-muted px-3 py-1.5 text-sm font-medium hover:bg-accent"
          aria-label={gt`Info`}
          onClick={() => {
            if (canManage) edit(group);
            else void navigate(botPage(environmentId, { groups: true, group: group.id }));
          }}
        >
          <Faces group={group} bots={bots} />
          <span className="max-w-40 truncate">{group.name}</span>
        </button>
      )}
      {editing && canManage && (
        <BotGroupEditor
          key={editing.id}
          environmentId={environmentId}
          bots={bots}
          group={editing}
          projectId={editing.projectId}
          close={() => edit(undefined)}
          saved={(updated) => {
            edit(undefined);
            refresh();
            if (!updated) void navigate({ to: "/", replace: true });
          }}
        />
      )}
    </>
  );
}
