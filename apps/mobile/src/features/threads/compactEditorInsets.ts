const COMPACT_EDITOR_SLOT_INSET = 4;

/**
 * Places the floating editor over its slot. Layout x is measured from the left,
 * but React Native swaps left and right styles in RTL, so the insets trade places.
 */
export function compactEditorInsets(input: {
  readonly slotX: number;
  readonly slotWidth: number;
  readonly rowWidth: number;
  readonly isRTL: boolean;
}): { left: number; right: number } {
  "worklet";
  const fromLeft = input.slotX + COMPACT_EDITOR_SLOT_INSET;
  const fromRight = input.rowWidth - input.slotX - input.slotWidth + COMPACT_EDITOR_SLOT_INSET;
  return input.isRTL ? { left: fromRight, right: fromLeft } : { left: fromLeft, right: fromRight };
}

/** Measure only actual text, even when the previous draft's size arrives after Send. */
export function compactEditorMetrics({
  lineHeight,
  inset,
  hasContent,
  compactWidth,
  contentSize,
}: {
  readonly lineHeight: number;
  readonly inset: number;
  readonly hasContent: boolean;
  readonly compactWidth: number;
  readonly contentSize: { readonly width: number; readonly height: number };
}) {
  const minimum = Math.max(36, Math.ceil(lineHeight) + 2 * inset);
  const contentHeight = hasContent ? contentSize.height : 0;
  // A line that fits the expanded editor may still overflow its compact slot.
  // Compare its measured width too so widening cannot trigger a collapse loop.
  const isExpanded =
    hasContent &&
    (contentHeight > lineHeight * 1.5 || (compactWidth > 0 && contentSize.width > compactWidth));
  const height = isExpanded
    ? Math.max(minimum, Math.min(lineHeight * 4, contentHeight) + 2 * inset)
    : minimum;
  return { minimum, height, isExpanded, contentHeight };
}
