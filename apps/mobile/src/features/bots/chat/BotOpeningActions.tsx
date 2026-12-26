import { englishLanguageName } from "@t3tools/client-runtime/locales";
import type { EnvironmentId } from "@t3tools/contracts";
import { isUnknownMethodError } from "@t3tools/tasks-client/rpc";
import type { Bot } from "@t3tools/tasks-contracts/v1";
import { useGT, useLocale } from "gt-react-native";
import { useState } from "react";
import { Pressable, ScrollView, View } from "react-native";

import { AppText } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { uuidv4 } from "../../../lib/uuid";
import { readTasksClient, useTasksAccess } from "../../tasks/tasksRpc";

export function BotOpeningActions(props: {
  readonly bot: Bot;
  readonly environmentId: EnvironmentId;
  readonly connected: boolean;
  readonly opening: "starters" | "welcomed" | "retry";
  readonly onSend: (prompt: string) => void;
}) {
  const gt = useGT();
  const locale = useLocale();
  const [requestId, setRequestId] = useState(uuidv4);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // A bot can say hello without saving what it can do; asking again is then the only way to start.
  const asks = props.opening === "retry" || (props.opening === "welcomed" && !props.bot.intro);
  const access = useTasksAccess(asks && props.connected ? props.environmentId : null);
  if (asks) {
    if (!access?.canMutateAgents) return null;
    const introduce = async () => {
      setBusy(true);
      setError(null);
      try {
        await readTasksClient(props.environmentId).bots.introduce({
          agentId: props.bot.agent.id,
          requestId,
          language: englishLanguageName(locale),
        });
        // A lost response repeats this request; a later failed welcome needs a new one.
        setRequestId(uuidv4());
      } catch (cause) {
        setError(
          isUnknownMethodError(cause)
            ? gt`This app needs a newer version of ${{ product: "Up.computer" }} on this machine.`
            : cause instanceof Error
              ? cause.message
              : String(cause),
        );
      } finally {
        setBusy(false);
      }
    };
    return (
      <View className="gap-1 pb-2">
        {error ? (
          <AppText accessibilityRole="alert" className="text-sm text-danger-foreground">
            {error}
          </AppText>
        ) : null}
        <Button
          label={props.opening === "retry" ? gt`Retry` : gt`Ask it to introduce itself`}
          loading={busy}
          onPress={() => void introduce()}
        />
      </View>
    );
  }
  if (!props.bot.intro) return null;
  return (
    <ScrollView
      horizontal
      keyboardShouldPersistTaps="handled"
      showsHorizontalScrollIndicator={false}
      contentContainerClassName="gap-2 pb-2"
    >
      {props.bot.intro.starters.map(({ title, prompt }) => (
        <Pressable
          key={prompt}
          accessibilityRole="button"
          accessibilityLabel={title}
          accessibilityHint={gt`Send: ${{ prompt }}`}
          onPress={() => props.onSend(prompt)}
          className="min-h-12 max-w-72 justify-center rounded-3xl border border-border bg-grouped-card px-4 py-2 active:bg-subtle"
        >
          <AppText className="text-sm font-t3-medium text-foreground">{title}</AppText>
        </Pressable>
      ))}
    </ScrollView>
  );
}
