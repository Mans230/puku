import { useNavigation } from "@react-navigation/native";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { Pressable } from "react-native";
import { AppText as Text } from "../../../components/ui/AppText";
import { GroupAvatar } from "../GroupAvatar";
import { useComposerBots } from "../botsData";
import { useThreadGroup } from "../useBotGroups";

export function GroupChatOpening(props: { environmentId: EnvironmentId; threadId: ThreadId }) {
  const gt = useGT();
  const navigation = useNavigation();
  const { environmentId, threadId } = props;
  const group = useThreadGroup(environmentId, threadId);
  const bots = useComposerBots(environmentId);
  if (!group) return null;
  const lead = bots.find((bot) => bot.agent.id === group.presidentId);
  const goal = group.settings?.instructions.trim() || group.description.trim();
  return (
    <>
      <GroupAvatar bots={bots} memberIds={group.memberIds} lead={group.presidentId} size={72} />
      <Text numberOfLines={1} className="text-center text-lg font-t3-bold text-foreground">
        {group.name}
      </Text>
      {lead ? (
        <Text numberOfLines={1} className="text-center text-sm text-foreground-muted">
          {gt`Chief bot`} · {lead.agent.name}
        </Text>
      ) : null}
      {goal ? (
        <Text numberOfLines={3} className="text-center text-base text-foreground-secondary">
          {goal}
        </Text>
      ) : null}
      {group.hasEarlierConversations ? (
        <Pressable
          accessibilityRole="button"
          onPress={() => navigation.navigate("BotGroupChat", { environmentId, group })}
          className="min-h-12 justify-center px-4 active:opacity-60"
        >
          <Text className="text-sm font-t3-medium text-primary-text">{gt`Earlier conversations`}</Text>
        </Pressable>
      ) : null}
    </>
  );
}
