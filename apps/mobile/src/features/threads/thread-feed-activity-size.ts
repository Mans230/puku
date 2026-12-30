import {
  isContextCompactionActivityGroup,
  isContextHandoffActivityGroup,
  type ThreadFeedActivity,
} from "@t3tools/client-runtime/work-log/thread-feed";
import type { ThreadFeedRow } from "./pending-thread-feed";

export function getFixedActivityGroupSize(
  entry: Extract<ThreadFeedRow, { type: "activity-group" }>,
  expandedWorkRows: Record<string, boolean>,
  collapsedWorkLogHeight: (rows: readonly ThreadFeedActivity[], continues?: boolean) => number,
) {
  const item = entry.activities[0]?.projectedItem.item;
  if (
    item?.type === "subagent" ||
    (item?.type === "notification" && item.source.kind === "bot_mention")
  ) {
    return undefined;
  }
  if (isContextCompactionActivityGroup(entry) || isContextHandoffActivityGroup(entry)) {
    return undefined;
  }
  if (
    entry.activities[0]?.groupedToolDetail &&
    entry.activities.every((activity) => activity.workEntry.itemType === "reasoning")
  ) {
    return undefined;
  }
  return entry.activities.some((activity) => activity.prominent || expandedWorkRows[activity.id])
    ? undefined
    : collapsedWorkLogHeight(entry.activities, entry.continuesWorkLog);
}
