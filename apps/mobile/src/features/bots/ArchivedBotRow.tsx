import { useNavigation } from "@react-navigation/native";
import { useGT } from "gt-react-native";
import { Pressable, View } from "react-native";

import { RelativeTime } from "../../components/RelativeTime";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { useWorkspaceState } from "../../state/workspace";
import { useTasksAccess } from "../tasks/tasksRpc";
import { botLists } from "./botsData";
import type { ShownBot } from "./botState";
import { BotCharacter } from "./character/BotCharacter";
import { useBotArchive } from "./useBotArchive";

export function ArchivedBotRow({ environmentId, bot }: ShownBot) {
  const gt = useGT();
  const navigation = useNavigation();
  const { environments } = useWorkspaceState();
  const environment = environments.find((entry) => entry.environmentId === environmentId);
  const connected = environment?.connectionState === "connected";
  const access = useTasksAccess(connected ? environmentId : null);
  const archive = useBotArchive(environmentId, bot);
  return (
    <View className="mb-2 gap-1 rounded-[20px] bg-grouped-card px-4 py-3">
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`Settings for ${{ name: bot.agent.name }}`}
        accessibilityHint={environment?.environmentLabel}
        disabled={archive.busy}
        onPress={() => navigation.navigate("BotSettings", { environmentId, agentId: bot.agent.id })}
        className="min-h-12 flex-row items-center gap-3 active:opacity-60"
      >
        <BotCharacter id={bot.agent.id} appearance={bot.appearance} size={32} />
        <View className="min-w-0 flex-1">
          <Text className="text-base font-t3-medium text-foreground">{bot.agent.name}</Text>
          <Text className="text-sm text-foreground-muted">
            {environment?.environmentLabel}
            {bot.agent.archivedAt ? (
              <>
                {" · "}
                <RelativeTime timestamp={bot.agent.archivedAt} />
              </>
            ) : null}
          </Text>
        </View>
      </Pressable>
      {!connected ? (
        <Text className="text-sm text-foreground-muted">{gt`Computer offline`}</Text>
      ) : null}
      <Button
        label={gt`Unarchive`}
        accessibilityHint={bot.agent.name}
        loading={archive.busy}
        disabled={!access?.canMutateAgents || !botLists.read(environmentId).loaded}
        onPress={archive.unarchive}
      />
    </View>
  );
}
