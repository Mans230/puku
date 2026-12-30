import { expect, it } from "vite-plus/test";
import { getFixedActivityGroupSize } from "./thread-feed-activity-size";

it("measures every bot mention card and keeps ordinary collapsed work rows fixed", () => {
  const size = (item: object) =>
    getFixedActivityGroupSize(
      {
        type: "activity-group",
        id: "row",
        runId: null,
        createdAt: "2026-01-01T00:00:00Z",
        activities: [{ projectedItem: { item } }],
      } as unknown as Parameters<typeof getFixedActivityGroupSize>[0],
      {},
      () => 31.5,
    );
  for (const step of ["sent", "assignment", "request", "reply", undefined]) {
    for (const outcome of ["updated", "completed", "failed"]) {
      expect(
        size({ type: "notification", outcome, source: { kind: "bot_mention", step } }),
      ).toBeUndefined();
    }
  }
  expect(size({ type: "command_execution" })).toBe(31.5);
});
