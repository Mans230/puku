import { describe, expect, it } from "vite-plus/test";

import { compactEditorMetrics } from "./compactEditorInsets";
import { resolveComposerSendPresentation } from "./composerSendPresentation";

const idle = {
  editingQueuedMessage: false,
  running: false,
  canSteer: false,
  followUpBehavior: "queue",
  deliveryDeferred: false,
} as const;

describe("resolveComposerSendPresentation", () => {
  it("never promises steering the provider cannot do", () => {
    const presentation = resolveComposerSendPresentation({
      ...idle,
      running: true,
      canSteer: false,
      followUpBehavior: "steer",
    });

    expect(presentation.label).toBe("Queue");
    expect(presentation.action).toBe("queue");
    expect(presentation.alternate).toBeNull();
    expect(presentation.offersFollowUpChoice).toBe(false);
  });
});

describe("draft sizing on a phone", () => {
  const measure = (hasContent: boolean, width: number, height: number, compactWidth = 180) =>
    compactEditorMetrics({
      lineHeight: 24,
      inset: 6,
      hasContent,
      compactWidth,
      contentSize: { width, height },
    });

  it("keeps a suggestion or a cleared draft compact even with a late multiline measurement", () => {
    expect(measure(false, 240, 96)).toMatchObject({
      isExpanded: false,
      height: 36,
      contentHeight: 0,
    });
    expect(measure(true, 180, 24)).toMatchObject({ isExpanded: false, height: 36 });
    expect(measure(true, 110, 24, 0).isExpanded).toBe(false);
  });

  it("grows for inserted or typed text, stays open if it only fits at full width, and caps at four lines", () => {
    expect(measure(true, 0, 48)).toMatchObject({ isExpanded: true, height: 60 });
    expect(measure(true, 181, 24)).toMatchObject({ isExpanded: true, height: 36 });
    expect(measure(true, 0, 288)).toMatchObject({ isExpanded: true, height: 108 });
    expect(measure(true, 160, 24)).toMatchObject({ isExpanded: false, height: 36 });
    expect(measure(false, 0, 288)).toMatchObject({ isExpanded: false, height: 36 });
  });
});
