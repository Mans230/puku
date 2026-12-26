import { LegendList } from "@legendapp/list/react-native";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import type {
  EnvironmentId,
  ScheduledTaskId,
  ScheduledTaskWebhookDelivery,
  ScheduledTaskWebhookDeliveryId,
  ScheduledTaskWebhookDeliverySummary,
} from "@t3tools/contracts";
import { part, plural, T, useGT, useMessages } from "gt-react-native";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { AppText as Text } from "../../components/ui/AppText";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { FloatingTopBarSpacer } from "../layout/workspace/FloatingTopBar";
import { SettingsScreen } from "./components/SettingsScreen";
import {
  deliveryTextChunks,
  scheduledTaskQueryError,
  webhookDeliveryLabel,
} from "./scheduledTaskPresentation";
import { useSettingsEnvironmentFilter } from "./settings-environment-filter";

type Params = {
  readonly environmentId: EnvironmentId;
  readonly id: ScheduledTaskId;
  readonly deliveryId?: ScheduledTaskWebhookDeliveryId;
};

function DeliverySummary({ delivery }: { readonly delivery: ScheduledTaskWebhookDeliverySummary }) {
  const m = useMessages();
  return (
    <View className="gap-1">
      <Text textRole="body" className="text-foreground">
        {webhookDeliveryLabel(delivery, m)}
      </Text>
      <Text className="text-sm text-foreground-muted">
        {delivery.method} · {new Date(delivery.receivedAt).toLocaleString()}
      </Text>
    </View>
  );
}

function useDeliveryBlocks(delivery: ScheduledTaskWebhookDelivery | undefined) {
  const gt = useGT();
  if (!delivery) return [];
  const blocks: { title: string; text: string; danger: boolean }[] = [];
  function add(title: string, value: string, danger = false) {
    for (const [index, text] of deliveryTextChunks(value).entries()) {
      blocks.push({ title: index === 0 ? title : "", text, danger });
    }
  }
  if (delivery.error) add("", delivery.error, delivery.outcome !== "filtered");
  add(
    delivery.pendingWindow ? gt`Scheduled run` : gt`Prompt sent to the agent`,
    delivery.renderedPrompt ??
      (delivery.pendingWindow
        ? gt`Run scheduled when the window closes; no run started yet.`
        : gt`No run was started for this request.`),
  );
  if (delivery.missingFields.length) {
    add("", gt`Empty placeholders: ${{ fields: delivery.missingFields.join(", ") }}`);
  }
  add(
    gt`Headers`,
    Object.entries(delivery.headers)
      .map(([name, value]) => `${name}: ${value}`)
      .join("\n") || gt`(empty)`,
  );
  if (delivery.query) add(gt`Query`, delivery.query);
  add(delivery.bodyTruncated ? gt`Body (truncated)` : gt`Body`, delivery.body || gt`(empty)`);
  return blocks;
}

export function ScheduledTaskDeliveriesRouteScreen({
  route: {
    params: { environmentId, id, deliveryId },
  },
}: StaticScreenProps<Params>) {
  const gt = useGT();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const { availableTargets } = useSettingsEnvironmentFilter();
  const connected = availableTargets.some((target) => target.environmentId === environmentId);
  const tasks = useEnvironmentQuery(
    connected ? serverEnvironment.scheduledTasksLive({ environmentId, input: {} }) : null,
  );
  const task = tasks.data?.tasks.find((entry) => entry.id === id);
  const available = task?.schedule.type === "webhook" && !tasks.error;
  const history = useEnvironmentQuery(
    available && !deliveryId
      ? serverEnvironment.scheduledTaskWebhookDeliveries({
          environmentId,
          input: { id, acceptAnyOutcome: true },
        })
      : null,
  );
  const detail = useEnvironmentQuery(
    available && deliveryId
      ? serverEnvironment.scheduledTaskWebhookDelivery({
          environmentId,
          input: { id, deliveryId, acceptAnyOutcome: true },
        })
      : null,
  );
  const query = available ? (deliveryId ? detail : history) : tasks;
  const error = scheduledTaskQueryError(query, useMessages());
  const delivery = detail.data?.delivery;
  const blocks = useDeliveryBlocks(delivery);
  const contentContainerStyle = {
    paddingHorizontal: 20,
    paddingTop: 16,
    paddingBottom: Math.max(insets.bottom, 18) + 18,
  };
  const header = (
    <View className="gap-2 pb-3">
      <FloatingTopBarSpacer />
      {task ? (
        <Text textRole="body" className="text-foreground">
          {task.title}
        </Text>
      ) : null}
      {!connected ? (
        <Text className="text-foreground-muted">
          <T>Connect this environment to manage it.</T>
        </Text>
      ) : error ? (
        <Text accessibilityRole="alert" className="text-danger-foreground">
          {error}
        </Text>
      ) : tasks.data && !available ? (
        <Text className="text-danger-foreground">
          <T>This webhook no longer exists.</T>
        </Text>
      ) : delivery ? (
        <>
          <DeliverySummary delivery={delivery} />
          {delivery.signatureVerified ? (
            <Text className="text-foreground-muted">
              <T>Signature verified</T>
            </Text>
          ) : null}
        </>
      ) : (
        <Text className="text-foreground-muted" accessibilityLiveRegion="polite">
          {deliveryId ? (
            <T>Loading delivery…</T>
          ) : !history.data ? (
            <T>Loading deliveries…</T>
          ) : history.data.deliveries.length === 0 ? (
            <T>No requests yet.</T>
          ) : (
            <T>Recent requests to this task's webhook URL.</T>
          )}
        </Text>
      )}
    </View>
  );
  return (
    <SettingsScreen
      title={deliveryId ? gt`Delivery` : gt`Deliveries`}
      refresh={{
        accessibilityLabel: gt`Refresh`,
        disabled: !connected || query.isPending,
        onPress: query.refresh,
      }}
    >
      {deliveryId ? (
        <LegendList
          renderScrollComponent={NativeScrollView}
          data={blocks}
          ListHeaderComponent={header}
          estimatedItemSize={180}
          className="flex-1"
          contentInsetAdjustmentBehavior="automatic"
          contentContainerStyle={contentContainerStyle}
          renderItem={({ item }) => (
            <View>
              {item.title ? (
                <Text
                  accessibilityRole="header"
                  className="pb-2 pt-4 font-t3-medium text-foreground"
                >
                  {item.title}
                </Text>
              ) : null}
              <Text
                selectable
                className={
                  item.danger ? "text-sm text-danger-foreground" : "text-sm text-foreground-muted"
                }
              >
                {item.text}
              </Text>
            </View>
          )}
        />
      ) : (
        <LegendList
          renderScrollComponent={NativeScrollView}
          data={history.data?.deliveries ?? []}
          keyExtractor={(item) => item.id}
          ListHeaderComponent={header}
          estimatedItemSize={84}
          className="flex-1"
          contentInsetAdjustmentBehavior="automatic"
          contentContainerStyle={contentContainerStyle}
          renderItem={({ item }) => (
            <Pressable
              accessibilityRole="button"
              className="min-h-14 gap-1 border-t border-border-subtle py-4 active:opacity-70"
              onPress={() =>
                navigation.dispatch(
                  StackActions.push("SettingsScheduledTaskDeliveries", {
                    environmentId,
                    id,
                    deliveryId: item.id,
                  }),
                )
              }
            >
              <DeliverySummary delivery={item} />
              {item.outcome === "filtered" && item.error ? (
                <Text className="text-sm text-foreground-muted" numberOfLines={2}>
                  {item.error.slice(0, 512)}
                </Text>
              ) : null}
              {item.missingFields.length > 0 ? (
                <Text className="text-sm text-foreground-muted">
                  {gt`${plural(
                    { count: item.missingFields.length },
                    {
                      one: part`${{ count: item.missingFields.length }} empty placeholder`,
                      other: part`${{ count: item.missingFields.length }} empty placeholders`,
                    },
                  )}`}
                </Text>
              ) : null}
            </Pressable>
          )}
        />
      )}
    </SettingsScreen>
  );
}
