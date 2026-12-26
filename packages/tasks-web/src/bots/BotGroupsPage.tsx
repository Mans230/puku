import { useCanGoBack, useNavigate } from "@tanstack/react-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { useGT } from "gt-react";
import {
  ArrowLeftIcon,
  CrownIcon,
  FolderIcon,
  MessageSquareIcon,
  MonitorIcon,
  PencilIcon,
  PlusIcon,
  RefreshCwIcon,
  UsersRoundIcon,
} from "lucide-react";
import { type EnvironmentId, type ProjectId } from "@t3tools/contracts";
import { activeBots } from "@t3tools/tasks-client/bots/bots";
import { type Bot, type BotGroup } from "@t3tools/tasks-contracts/v1";
import { WorkspacePageContainer } from "../../../../apps/web/src/components/WorkspacePageContainer.tsx";
import { Button } from "../../../../apps/web/src/components/ui/button.tsx";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../../../../apps/web/src/components/ui/select.tsx";
import {
  useConnectedEnvironmentIds,
  useEnvironments,
  usePrimaryEnvironmentId,
} from "../../../../apps/web/src/state/environments.ts";
import { computerName } from "../../../../apps/web/src/sidebarComputers/useSidebarComputers.ts";
import { useSidebarProjectScope } from "../../../../apps/web/src/sidebarProjects/sidebarProjectScope.ts";
import { readTasksWebClient, useTasksWebAccess } from "../environmentApi.ts";
import { WorkspaceViewLayout } from "../ui/WorkspaceViewLayout.tsx";
import { taskProjectsOf } from "../ui/taskProjects.ts";
import { useSidebarProjectSnapshots } from "../ui/useWorkspaceData.ts";
import { BotAvatar, botPage, botsChanged, errorText, useBots } from "./botData.tsx";
import { BotGroupEditor, BotMessageDialog } from "./BotGroupDialogs.tsx";

export function useBotGroups(environmentId: EnvironmentId, enabled: boolean) {
  const [groups, setGroups] = useState<readonly BotGroup[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const request = useRef(0);

  const refresh = useCallback(() => {
    const current = ++request.current;
    void readTasksWebClient(environmentId)
      .bots.groups({})
      .then(
        (result) => {
          if (current !== request.current) return;
          setGroups(result);
          setError(null);
        },
        (cause: unknown) => {
          if (current === request.current) setError(cause);
        },
      );
  }, [environmentId]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- follow group edits and reconnects on the shared Tasks stream
  useEffect(() => {
    if (!enabled) return;
    const stop = readTasksWebClient(environmentId).tasks.subscribe((change) => {
      if (change.kind === "sync" || change.agentsChanged) refresh();
    }, refresh);
    return () => {
      request.current++;
      stop();
    };
  }, [enabled, environmentId, refresh]);
  return { groups, error, refresh };
}

export function BotGroupsPage({
  environmentId,
  sender,
  canManage,
}: {
  readonly canManage: boolean;
  readonly environmentId: EnvironmentId;
  readonly sender: string | null;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const canGoBack = useCanGoBack();
  const back = () => {
    if (canGoBack) window.history.back();
    else void navigate({ to: "/" });
  };
  const { environments } = useEnvironments();
  const connected = useConnectedEnvironmentIds();
  const primary = usePrimaryEnvironmentId();
  const computers = environments.filter(
    (item) => item.environmentId === environmentId || connected.includes(item.environmentId),
  );
  const access = useTasksWebAccess(environmentId);
  const list = useBots(environmentId);
  const { groups, error, refresh } = useBotGroups(environmentId, access.canReadAgents);
  const snapshots = useSidebarProjectSnapshots(false);
  const projects = taskProjectsOf(snapshots).filter(
    (project) => project.environmentId === environmentId,
  );
  const scope = useSidebarProjectScope();
  const bots = activeBots(list.bots).filter((bot) => bot.agent.enabled);
  const projectIds = [
    ...new Set([
      ...bots.map((bot) => bot.projectId),
      ...(groups ?? []).map((group) => group.projectId),
    ]),
  ];
  const projectName = (id: ProjectId) => projects.find((project) => project.id === id)?.name ?? id;
  const [chosen, setChosen] = useState<ProjectId | null>(null);
  const initialSender = bots.find((bot) => bot.agent.id === sender);
  const projectId =
    (chosen && projectIds.includes(chosen) ? chosen : null) ??
    initialSender?.projectId ??
    projectIds.find((id) =>
      scope?.some((ref) => ref.environmentId === environmentId && ref.projectId === id),
    ) ??
    projectIds[0];
  const unavailable = access.availability === "unavailable" || list.unsupported;
  return (
    <WorkspaceViewLayout
      title={gt`Bot groups`}
      onNavigateBack={back}
      navigateOnEscape={false}
      inset={false}
      leadingAction={{ ariaLabel: gt`Back`, icon: <ArrowLeftIcon />, onClick: back }}
      action={
        access.canReadAgents && !unavailable
          ? {
              ariaLabel: gt`Refresh`,
              icon: <RefreshCwIcon />,
              onClick: refresh,
            }
          : undefined
      }
    >
      <WorkspacePageContainer>
        <div className="flex flex-wrap gap-3 empty:hidden">
          {computers.length > 1 && (
            <div className="min-w-0 flex-1 basis-48 sm:max-w-xs">
              <Select
                value={environmentId}
                onValueChange={(id) => {
                  if (id) void navigate(botPage(id, { groups: true }));
                }}
              >
                <SelectTrigger aria-label={gt`Computer`}>
                  <MonitorIcon />
                  <SelectValue>
                    {computerName(
                      computers.find((item) => item.environmentId === environmentId) ?? {
                        environmentId,
                        label: environmentId,
                      },
                      primary,
                      gt,
                    )}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {computers.map((item) => (
                    <SelectItem key={item.environmentId} value={item.environmentId}>
                      {computerName(item, primary, gt)}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>
          )}
          {projectId && projectIds.length === 1 ? (
            <div className="flex min-w-0 items-center gap-2 text-sm text-muted-foreground">
              <FolderIcon aria-hidden className="size-4 shrink-0" />
              <span className="truncate">{projectName(projectId)}</span>
            </div>
          ) : projectId ? (
            <div className="min-w-0 flex-1 basis-48 sm:max-w-xs">
              <Select value={projectId} onValueChange={setChosen}>
                <SelectTrigger aria-label={gt`Project`}>
                  <FolderIcon />
                  <SelectValue>{projectName(projectId)}</SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {projectIds.map((id) => (
                    <SelectItem key={id} value={id}>
                      {projectName(id)}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>
          ) : null}
        </div>
        {unavailable || list.failed || error !== null ? (
          <div
            role="alert"
            className="flex items-center justify-between gap-3 text-sm text-muted-foreground"
          >
            <span>
              {unavailable
                ? gt`Bots are unavailable on this computer.`
                : list.failed
                  ? gt`Couldn't load bots.`
                  : errorText(error, gt)}
            </span>
            {!unavailable && (
              <Button
                variant="outline"
                onClick={() => {
                  botsChanged();
                  refresh();
                }}
              >{gt`Retry`}</Button>
            )}
          </div>
        ) : null}
        {unavailable || !access.canReadAgents || !list.loaded || !groups ? (
          unavailable || list.failed || error !== null ? null : (
            <p role="status" className="text-sm text-muted-foreground">{gt`Loading…`}</p>
          )
        ) : projectId ? (
          <ProjectGroups
            key={projectId}
            canManage={canManage}
            environmentId={environmentId}
            projectId={projectId}
            bots={bots.filter((bot) => bot.projectId === projectId)}
            allBots={list.bots}
            groups={groups.filter((group) => group.projectId === projectId)}
            initialSender={initialSender?.projectId === projectId ? initialSender : undefined}
            refresh={refresh}
          />
        ) : (
          <div className="flex flex-col items-start gap-4">
            <p className="text-sm text-muted-foreground">{gt`Create bots in the same project to send messages and work together.`}</p>
            {canManage && (
              <Button onClick={() => void navigate(botPage(environmentId))}>
                <PlusIcon />
                {gt`New bot`}
              </Button>
            )}
          </div>
        )}
      </WorkspacePageContainer>
    </WorkspaceViewLayout>
  );
}

type GroupAction =
  | { kind: "edit"; group?: BotGroup }
  | { kind: "message"; group?: BotGroup; sender?: Bot };

function ProjectGroups({
  environmentId,
  projectId,
  bots,
  allBots,
  groups,
  initialSender,
  refresh,
  canManage,
}: {
  readonly canManage: boolean;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly bots: readonly Bot[];
  /** With archived and turned off ones, which can still be group members. */
  readonly allBots: readonly Bot[];
  readonly groups: readonly BotGroup[];
  readonly initialSender: Bot | undefined;
  readonly refresh: () => void;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const [action, setAction] = useState<GroupAction | null>(
    initialSender && bots.length > 1 ? { kind: "message", sender: initialSender } : null,
  );
  const close = () => {
    setAction(null);
    if (action?.kind === "message" && action.sender)
      void navigate({
        to: "/bots",
        search: { environment: environmentId, groups: true },
        replace: true,
      } as never);
  };
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="flex-1 basis-64 text-sm text-muted-foreground">
          {bots.length < 2
            ? gt`Create bots in the same project to send messages and work together.`
            : gt`Send a message between bots or give a group a shared task.`}
        </p>
        <div className="flex flex-wrap gap-2">
          {canManage && bots.length > 1 && (
            <Button variant="outline" onClick={() => setAction({ kind: "message" })}>
              <MessageSquareIcon />
              {gt`Bot-to-bot message`}
            </Button>
          )}
          {canManage && bots.length > 0 && (
            <Button onClick={() => setAction({ kind: "edit" })}>
              <PlusIcon />
              {gt`New group`}
            </Button>
          )}
        </div>
      </div>
      {groups.length === 0 && (
        <div className="flex items-start gap-3 rounded-xl border border-dashed p-5 text-sm">
          <UsersRoundIcon className="size-5 shrink-0 text-muted-foreground" />
          <div className="space-y-1">
            <h2 className="font-medium">{gt`No groups in this project`}</h2>
            <p className="text-muted-foreground">{gt`Choose members and a President Bot to coordinate their work.`}</p>
          </div>
        </div>
      )}
      {groups.map((group) => {
        const members = bots.filter((bot) => group.memberIds.includes(bot.agent.id));
        const president = members.find((bot) => bot.agent.id === group.presidentId);
        return (
          <section
            key={group.id}
            className="space-y-4 rounded-xl border bg-card p-4 text-card-foreground sm:p-5"
          >
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0 space-y-1">
                <h2 className="text-base font-semibold wrap-anywhere">{group.name}</h2>
                {group.description && (
                  <p className="text-sm whitespace-pre-wrap text-muted-foreground wrap-anywhere">
                    {group.description}
                  </p>
                )}
              </div>
              {canManage && (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => setAction({ kind: "edit", group })}
                >
                  <PencilIcon />
                  {gt`Edit group`}
                </Button>
              )}
            </div>
            <div className="flex flex-wrap gap-2">
              {members.map((bot) => (
                <button
                  type="button"
                  key={bot.agent.id}
                  className="inline-flex max-w-full items-center gap-2 rounded-lg bg-muted/60 px-3 py-2 text-sm hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
                  onClick={() =>
                    void navigate({
                      to: "/$environmentId/$threadId",
                      params: { environmentId, threadId: bot.threadId },
                    })
                  }
                >
                  <BotAvatar id={bot.agent.id} appearance={bot.appearance} state="idle" size={24} />
                  <span className="min-w-0 text-left">
                    <span className="block truncate">{bot.agent.name}</span>
                    {bot === president && (
                      <span className="flex items-center gap-1 text-xs text-muted-foreground">
                        <CrownIcon className="size-3.5" />
                        {gt`President Bot`}
                      </span>
                    )}
                  </span>
                </button>
              ))}
            </div>
            {members.length !== group.memberIds.length && (
              <p className="text-sm text-muted-foreground">{gt`Some members are no longer available in this project.`}</p>
            )}
            <div className="flex flex-wrap items-center justify-end gap-2 border-t pt-4 empty:hidden">
              {!president && (
                <p className="mr-auto text-sm text-muted-foreground">{gt`No President Bot assigned`}</p>
              )}
              {canManage && members.length > 1 && (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => setAction({ kind: "message", group })}
                >
                  <MessageSquareIcon />
                  {gt`Message`}
                </Button>
              )}
              {!president && canManage && bots.length > 0 && (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => setAction({ kind: "edit", group })}
                >{gt`Assign President Bot`}</Button>
              )}
              <Button
                size="sm"
                onClick={() =>
                  void navigate(botPage(environmentId, { groups: true, group: group.id }))
                }
              >{gt`Open conversation`}</Button>
            </div>
          </section>
        );
      })}
      {!canManage ? null : action?.kind === "edit" ? (
        <BotGroupEditor
          environmentId={environmentId}
          projectId={projectId}
          bots={allBots}
          group={action.group}
          close={close}
          saved={() => {
            close();
            refresh();
          }}
        />
      ) : action ? (
        <BotMessageDialog
          environmentId={environmentId}
          group={action.group}
          bots={bots.filter(
            (bot) => !action.group || action.group.memberIds.includes(bot.agent.id),
          )}
          sender={action.sender}
          close={close}
        />
      ) : null}
    </>
  );
}
