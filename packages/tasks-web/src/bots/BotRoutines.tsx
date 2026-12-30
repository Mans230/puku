import { useNavigate } from "@tanstack/react-router";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type ScheduledTask,
} from "@t3tools/contracts";
import type { Bot } from "@t3tools/tasks-contracts/v1";
import { useGT, useMessages } from "gt-react";
import { InboxIcon, PencilIcon, PlusIcon } from "lucide-react";
import { useState } from "react";

import { errorToastDescription } from "../../../../apps/web/src/components/errors/ErrorDetails.tsx";
import { WebhookDeliveriesDialog } from "../../../../apps/web/src/components/settings/ScheduledTasksSettings.tsx";
import { formatDateTimeTimestamp } from "../../../../apps/web/src/timestampFormat.ts";
import { scheduleLabel } from "../../../../apps/web/src/components/settings/scheduledTasksSettings.logic.ts";
import {
  SettingsRow,
  SettingsSection,
} from "../../../../apps/web/src/components/settings/settingsLayout.tsx";
import { Button } from "../../../../apps/web/src/components/ui/button.tsx";
import { Switch } from "../../../../apps/web/src/components/ui/switch.tsx";
import { toastManager } from "../../../../apps/web/src/components/ui/toast.tsx";
import { useClientSettings } from "../../../../apps/web/src/hooks/useSettings.ts";
import { useEnvironmentQuery } from "../../../../apps/web/src/state/query.ts";
import { serverEnvironment } from "../../../../apps/web/src/state/server.ts";
import { useEnvironmentScope } from "../../../../apps/web/src/state/session.ts";
import { useAtomCommand } from "../../../../apps/web/src/state/use-atom-command.ts";
import { routineControlsDisabled } from "./routineControls.ts";

/** The scheduled prompts that continue the bot's own chat. */
export function BotRoutines({
  bot,
  environmentId,
  archived,
}: {
  readonly bot: Bot;
  readonly environmentId: EnvironmentId;
  readonly archived: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const query = useEnvironmentQuery(
    serverEnvironment.scheduledTasksLive({ environmentId, input: {} }),
    m,
  );
  const canEdit = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const setEnabled = useAtomCommand(serverEnvironment.setScheduledTaskEnabled, {
    label: "bot routine toggle",
  });
  const [busyId, setBusyId] = useState<string | null>(null);
  const [deliveryId, setDeliveryId] = useState<string | null>(null);
  const cannotEdit = routineControlsDisabled(archived, canEdit, busyId);
  const disabled = cannotEdit || !query.data || query.error !== null;
  const routines = query.data?.tasks.filter((task) => task.threadId === bot.threadId);
  const toggle = async (task: ScheduledTask, enabled: boolean) => {
    if (disabled) return;
    setBusyId(task.id);
    const result = await setEnabled({ environmentId, input: { id: task.id, enabled } });
    setBusyId(null);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title: gt`Could not update scheduled prompt`,
        description: errorToastDescription(squashAtomCommandFailure(result)),
      });
    }
  };
  const open = (target: { readonly taskId: string } | { readonly threadId: string }) =>
    void navigate({
      to: "/settings/scheduled-tasks",
      search: { environmentId, ...target },
    } as never);
  return (
    <SettingsSection
      title={gt({ context: "a bot's scheduled prompts" })`Routines`}
      headerAction={
        <Button
          size="xs"
          variant="ghost-muted"
          disabled={cannotEdit}
          onClick={() => open({ threadId: bot.threadId })}
        >
          <PlusIcon />
          {gt`Add routine`}
        </Button>
      }
    >
      {routines?.map((task) => {
        const schedule = scheduleLabel(
          task.schedule,
          timestampFormat,
          query.data?.timeZone,
          task.nextRunAt,
          m,
        );
        return (
          <SettingsRow
            key={task.id}
            title={task.title}
            description={schedule}
            status={
              <div className="flex flex-col gap-1">
                {task.destination === "bot_task" ? <span>{gt`Tracked task`}</span> : null}
                <span>
                  {task.blockedByPolicy ??
                    (!task.enabled
                      ? gt`Paused`
                      : task.schedule.type === "webhook"
                        ? gt`Listening`
                        : task.nextRunAt
                          ? gt`Next run ${{ time: formatDateTimeTimestamp(task.nextRunAt, timestampFormat) }}`
                          : gt`Not scheduled`)}
                </span>
                {task.lastRunAt ? (
                  <span>{gt`Last run ${{ time: formatDateTimeTimestamp(task.lastRunAt, timestampFormat) }}`}</span>
                ) : null}
                {task.lastRunError ? (
                  <span role="alert" className="wrap-anywhere text-destructive">
                    {task.lastRunError}
                  </span>
                ) : null}
                {deliveryId === task.id && task.schedule.type === "webhook" && !disabled ? (
                  <WebhookDeliveriesDialog
                    environmentId={environmentId}
                    task={task}
                    onClose={() => setDeliveryId(null)}
                  />
                ) : null}
              </div>
            }
            control={
              <div className="flex items-center gap-2">
                <Button
                  size="icon-xs"
                  variant="ghost-muted"
                  aria-label={gt`Edit ${{ title: task.title }}`}
                  disabled={disabled}
                  onClick={() => open({ taskId: task.id })}
                >
                  <PencilIcon />
                </Button>
                {task.schedule.type === "webhook" ? (
                  <Button
                    variant="ghost-muted"
                    size="icon-xs"
                    aria-label={gt`Deliveries`}
                    disabled={disabled}
                    onClick={() => setDeliveryId(task.id)}
                  >
                    <InboxIcon />
                  </Button>
                ) : null}
                <Switch
                  checked={task.enabled}
                  disabled={disabled || (!task.enabled && !!task.blockedByPolicy)}
                  aria-label={
                    task.enabled
                      ? gt`Pause ${{ title: task.title }}`
                      : gt`Resume ${{ title: task.title }}`
                  }
                  onCheckedChange={(enabled) => void toggle(task, enabled)}
                />
              </div>
            }
          />
        );
      })}
      {query.error !== null ? (
        <p role="alert" className="px-3 py-3 text-sm text-destructive sm:px-4">
          {query.error}
        </p>
      ) : routines?.length === 0 ? (
        <p className="px-3 py-3 text-sm text-muted-foreground sm:px-4">
          {gt`No routines yet. A routine sends this bot a prompt on a schedule.`}
        </p>
      ) : routines === undefined ? (
        <p role="status" className="px-3 py-3 text-sm text-muted-foreground sm:px-4">
          {gt`Loading…`}
        </p>
      ) : null}
    </SettingsSection>
  );
}
