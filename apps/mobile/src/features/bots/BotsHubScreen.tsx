import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { AuthOrchestrationOperateScope, type EnvironmentId } from "@t3tools/contracts";
import { shownGroups } from "@t3tools/tasks-client/bots/groupList";
import { useGT } from "gt-react-native";
import { Pressable, View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text } from "../../components/ui/AppText";
import { EmptyState } from "../../components/ui/EmptyState";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { useEnvironmentsWithScope } from "../../state/session";
import { useWorkspaceEnvironments } from "../../state/workspace";
import { useAdaptiveWorkspaceLayout } from "../layout/AdaptiveWorkspaceLayout";
import { useAndroidWorkspaceBack } from "../layout/workspace/useAndroidWorkspaceNavigation";
import { readTasksAccess, useTasksAccess } from "../tasks/tasksRpc";
import { BotRow } from "./BotsSection";
import { botLists, chatsBotEnvironmentIds, useBotSections } from "./botsData";
import { newBotEnvironmentId, shownBots } from "./botState";
import { GroupRow } from "./GroupsSection";
import { useGroupDirectory } from "./useBotGroups";

type BotsHubParams = {
  readonly environmentId?: string;
};

/**
 * Dedicated page for Bots and Groups (Channels) together — keeps all bot and
 * channel management in one place, with creation through the single top `+` action.
 */
export function BotsHubScreen({ route }: StaticScreenProps<BotsHubParams | undefined>) {
  const gt = useGT();
  const navigation = useNavigation();
  const returnToList = useAndroidWorkspaceBack();
  const { layout } = useAdaptiveWorkspaceLayout();
  const environments = useWorkspaceEnvironments();
  const writable = useEnvironmentsWithScope(environments, AuthOrchestrationOperateScope);
  const selectedEnvironmentId = route.params?.environmentId
    ? (route.params.environmentId as EnvironmentId)
    : null;
  const botEnvironmentIds = chatsBotEnvironmentIds(environments, selectedEnvironmentId);
  const sections = useBotSections(botEnvironmentIds);
  const createOn = newBotEnvironmentId(sections, environments, writable);

  const connected = new Set(
    environments
      .filter((entry) => entry.connectionState === "connected")
      .map((entry) => entry.environmentId),
  );
  const canChangeBots = new Set(
    sections.flatMap((section) =>
      section.state === "ready" &&
      !section.saved &&
      connected.has(section.environmentId) &&
      writable.has(section.environmentId) &&
      readTasksAccess(section.environmentId).canMutateAgents
        ? [section.environmentId]
        : [],
    ),
  );
  const matchingBots = shownBots(sections, { projectRefs: null, query: "" });
  const primarySection = sections[0] ?? null;
  const primaryEnvironmentId = primarySection?.environmentId ?? null;
  const primaryConnected =
    primaryEnvironmentId !== null && connected.has(primaryEnvironmentId);
  const primaryAccess = useTasksAccess(primaryConnected ? primaryEnvironmentId : null);
  const primaryBots = primarySection?.state === "ready" ? primarySection.bots : [];
  const {
    groups: primaryGroups,
    error: groupError,
    refresh: refreshGroups,
    unsupported: groupsUnsupported,
  } = useGroupDirectory(primaryEnvironmentId, primaryConnected);
  const memberName = (id: string) => primaryBots.find((bot) => bot.agent.id === id)?.agent.name;
  const visibleGroups =
    primaryEnvironmentId !== null && primaryAccess?.canReadAgents && !groupsUnsupported
      ? shownGroups(primaryGroups ?? [], memberName, "")
      : [];
  const canWriteGroup =
    primaryEnvironmentId !== null &&
    primaryAccess?.canMutateAgents === true &&
    !groupsUnsupported;

  const loading =
    matchingBots.length === 0 &&
    visibleGroups.length === 0 &&
    sections.some((section) => section.state === "loading");
  const failed = sections.filter((section) => section.state === "failed");

  const createBot = () => {
    if (createOn !== null) {
      navigation.navigate("BotSettings", { environmentId: String(createOn) });
    }
  };
  const createGroup = () => {
    if (primaryEnvironmentId !== null) {
      navigation.navigate("BotGroups", { environmentId: String(primaryEnvironmentId) });
    }
  };

  const hasBothCreateOptions = createOn !== null && canWriteGroup;

  return (
    <View className="flex-1 bg-screen">
      <AppBar
        title={gt`Bots`}
        onBack={layout.usesSplitView ? undefined : returnToList}
        {...(hasBothCreateOptions
          ? {
              menus: [
                {
                  title: gt`New`,
                  icon: "plus",
                  track: "bots.hub.create",
                  items: [
                    {
                      id: "bot",
                      title: gt`New bot`,
                      icon: "plus.circle",
                      onPress: createBot,
                    },
                    {
                      id: "group",
                      title: gt`New group`,
                      icon: "person.2",
                      onPress: createGroup,
                    },
                  ],
                },
              ],
            }
          : createOn !== null
            ? {
                actions: [
                  {
                    accessibilityLabel: gt`New bot`,
                    icon: "plus",
                    track: "bots.create",
                    onPress: createBot,
                  },
                ],
              }
            : {})}
      />
      <ScreenContent>
        <NativeScrollView
          className="flex-1"
          contentInsetAdjustmentBehavior="automatic"
          contentContainerStyle={{ paddingBottom: 36 }}
        >
          {loading ? (
            <View className="items-center justify-center py-12">
              <AppActivityIndicator colorClassName="accent-icon-muted" />
            </View>
          ) : null}

          {failed.map((section) => (
            <Pressable
              key={section.environmentId}
              accessibilityRole="button"
              onPress={() => botLists.refreshEnvironment(section.environmentId)}
              className="mx-5 mb-3 rounded-2xl border border-border bg-grouped-card px-4 py-3 active:opacity-75"
            >
              <Text className="text-sm text-foreground">{gt`Couldn't load bots. Tap to retry.`}</Text>
            </Pressable>
          ))}

          {primaryEnvironmentId !== null &&
          !groupsUnsupported &&
          (visibleGroups.length > 0 || Boolean(groupError)) ? (
            <View className="pb-2">
              <View className="px-5 pb-1 pt-2">
                <Text className="text-sm font-t3-medium text-foreground-tertiary">
                  {gt`Groups & channels`}
                </Text>
              </View>
              {groupError ? (
                <Pressable onPress={refreshGroups} className="px-5 py-2">
                  <Text className="text-sm text-foreground-muted">
                    {gt`Couldn't load groups. Tap to retry.`}
                  </Text>
                </Pressable>
              ) : (
                visibleGroups.map((group) => (
                  <GroupRow
                    key={group.id}
                    group={group}
                    environmentId={primaryEnvironmentId}
                    bots={primaryBots}
                    canWrite={canWriteGroup}
                    selected={false}
                    subtitle={
                      group.memberIds.map(memberName).filter(Boolean).join(" · ") ||
                      gt`Choose members`
                    }
                  />
                ))
              )}
            </View>
          ) : null}

          {matchingBots.length > 0 ? (
            <View className="pb-2">
              <View className="px-5 pb-1 pt-2">
                <Text className="text-sm font-t3-medium text-foreground-tertiary">
                  {gt({ context: "list section with the computer's bots" })`Bots`}
                </Text>
              </View>
              {matchingBots.map(({ environmentId, bot }) => (
                <BotRow
                  key={`${environmentId}:${bot.agent.id}`}
                  environmentId={environmentId}
                  bot={bot}
                  canArchive={canChangeBots.has(environmentId)}
                  selected={false}
                  computer={null}
                />
              ))}
            </View>
          ) : !loading && visibleGroups.length === 0 ? (
            <View className="px-5 pt-8">
              <EmptyState
                title={gt`No bots yet`}
                detail={gt`Tap + to create a bot or a group channel.`}
              />
            </View>
          ) : null}
        </NativeScrollView>
      </ScreenContent>
    </View>
  );
}
