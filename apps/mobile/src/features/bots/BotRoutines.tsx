import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import { weekdayShortLabel } from "@t3tools/client-runtime/weekday-label";
import { scheduleTimeZoneLabel } from "@t3tools/client-runtime/scheduled-task-time-zone";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ScheduledTask } from "@t3tools/contracts";
import { isBotArchived } from "@t3tools/tasks-client/bots/bots";
import { isUnknownMethodError } from "@t3tools/tasks-client/rpc";
import type { Bot } from "@t3tools/tasks-contracts/v1";
import { T, useGT, useLocale, useMessages, Var } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ListSection } from "../../components/ui/ListSection";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatScheduledTaskInterval } from "../settings/scheduledTaskPresentation";
import { botRoutines } from "./botState";

export function BotRoutines({
  environmentId,
  bot,
  connected,
  disabled,
}: {
  readonly environmentId: EnvironmentId;
  readonly bot: Bot | Pick<Bot, "projectId" | "threadId">;
  readonly connected: boolean;
  readonly disabled: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const navigation = useNavigation();
  const tasks = useEnvironmentQuery(
    connected ? serverEnvironment.scheduledTasksLive({ environmentId, input: {} }) : null,
  );
  const routines = tasks.data && botRoutines(bot, tasks.data.tasks);
  const canEdit = useAtomValue(serverEnvironment.upsertScheduledTask.permissionAtom(environmentId));
  const canToggle = useAtomValue(
    serverEnvironment.setScheduledTaskEnabled.permissionAtom(environmentId),
  );
  const setEnabled = useAtomCommand(serverEnvironment.setScheduledTaskEnabled, {
    label: "bot routine toggle",
    reportFailure: false,
  });
  const [busy, setBusy] = useState(false);
  const unavailable =
    disabled ||
    busy ||
    !connected ||
    !tasks.successResult ||
    ("agent" in bot && isBotArchived(bot));
  const unsupported = gt`This app needs a newer version of ${{ product: "Puku" }} on this machine.`;
  const toggle = async (task: ScheduledTask) => {
    if (unavailable || !canToggle) return;
    setBusy(true);
    const result = await setEnabled({
      environmentId,
      input: { id: task.id, enabled: !task.enabled },
    });
    setBusy(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const cause = squashAtomCommandFailure(result);
      Dialog.alert(
        gt`Could not update task`,
        isUnknownMethodError(cause) ? unsupported : String(cause),
      );
    }
  };
  const scheduleLabel = ({ schedule, nextRunAt }: ScheduledTask) => {
    if (schedule.type === "webhook") return gt`On webhook`;
    if (schedule.type === "monitor")
      return gt`Monitor every ${{ minutes: schedule.everyMs / 60_000 }} min`;
    if (schedule.type === "interval") return formatScheduledTaskInterval(schedule.everyMs, m);
    if (schedule.type === "once") {
      const at = new Date(schedule.runAt);
      const date = at.toLocaleDateString([], { month: "short", day: "numeric", year: "numeric" });
      const time = at.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
      return gt`Once, ${{ date }} at ${{ time }}`;
    }
    const weekdays = new Set(schedule.weekdays);
    const days =
      !weekdays.size || weekdays.size === 7
        ? gt`Every day`
        : [1, 2, 3, 4, 5, 6, 0]
            .filter((day) => weekdays.has(day))
            .map((day) => weekdayShortLabel(day, locale))
            .join(", ");
    const zone = scheduleTimeZoneLabel(tasks.data?.timeZone, nextRunAt);
    const time = schedule.timeOfDay;
    return zone === undefined
      ? gt`${{ days }} at ${{ time }}`
      : gt`${{ days }} at ${{ time }} ${{ zone }}`;
  };
  return (
    <ListSection title={gt({ context: "a bot's scheduled prompts" })`Routines`}>
      {!connected ? (
        <Text className="p-4 text-sm text-foreground-muted">{gt`Computer offline`}</Text>
      ) : tasks.error ? (
        <View className="gap-2 p-4">
          <Text selectable accessibilityRole="alert" className="text-sm text-danger-foreground">
            {isUnknownMethodError(tasks.failure) ? unsupported : tasks.error}
          </Text>
          <Button label={gt`Retry`} onPress={tasks.refresh} />
        </View>
      ) : !routines ? (
        <Text className="p-4 text-sm text-foreground-muted">{gt`Loading…`}</Text>
      ) : routines.length === 0 ? (
        <Text className="p-4 text-sm text-foreground-muted">
          {"agent" in bot
            ? gt`No routines yet. A routine sends this bot a prompt on a schedule.`
            : gt`A routine sends a prompt to this group on a schedule.`}
        </Text>
      ) : (
        routines.map((task) => (
          <View key={task.id} className="gap-1 border-b border-border-subtle px-4 py-3">
            <Text className="text-base font-t3-medium text-foreground">{task.title}</Text>
            <Text className="text-sm text-foreground-muted">
              {task.enabled
                ? scheduleLabel(task)
                : gt`${{ schedule: scheduleLabel(task) }} · Paused`}
            </Text>
            {task.destination === "bot_task" ? (
              <Text className="text-sm text-foreground-muted">{gt`Tracked task`}</Text>
            ) : null}
            {task.enabled &&
            !task.blockedByPolicy &&
            (task.schedule.type === "webhook" || task.nextRunAt) ? (
              <Text className="text-sm text-foreground-muted">
                {task.schedule.type === "webhook"
                  ? gt`Listening`
                  : gt`Next run ${{ time: new Date(task.nextRunAt!).toLocaleString() }}`}
              </Text>
            ) : null}
            {task.lastRunAt ? (
              <Text className="text-sm text-foreground-muted">{gt`Last run ${{ time: new Date(task.lastRunAt).toLocaleString() }}`}</Text>
            ) : null}
            {task.blockedByPolicy ? (
              <Text className="text-sm text-foreground-muted">{task.blockedByPolicy}</Text>
            ) : null}
            {task.lastRunError ? (
              <Text selectable className="text-sm text-danger-foreground">
                <T>
                  Last run failed: <Var>{task.lastRunError}</Var>
                </T>
              </Text>
            ) : null}
            <View className="flex-row flex-wrap gap-2">
              <Button
                label={gt`Edit`}
                accessibilityLabel={gt`Edit ${{ title: task.title }}`}
                disabled={unavailable || !canEdit}
                onPress={() =>
                  navigation.navigate("SettingsScheduledTasks", {
                    environmentId,
                    scheduledTaskId: task.id,
                  })
                }
              />
              {task.schedule.type === "webhook" ? (
                <Button
                  label={gt`Deliveries`}
                  disabled={unavailable || !canEdit}
                  onPress={() =>
                    navigation.navigate("SettingsScheduledTaskDeliveries", {
                      environmentId,
                      id: task.id,
                    })
                  }
                />
              ) : null}
              <Button
                label={task.enabled ? gt`Pause` : gt`Resume`}
                accessibilityHint={task.title}
                disabled={unavailable || !canToggle || (!task.enabled && !!task.blockedByPolicy)}
                onPress={() => void toggle(task)}
              />
            </View>
          </View>
        ))
      )}
      <View className="px-4 py-2">
        <Button
          tone="text"
          label={gt`Add routine`}
          disabled={unavailable || !canEdit}
          onPress={() =>
            navigation.navigate("SettingsScheduledTasks", {
              environmentId,
              projectId: bot.projectId,
              threadId: bot.threadId,
            })
          }
        />
      </View>
    </ListSection>
  );
}
