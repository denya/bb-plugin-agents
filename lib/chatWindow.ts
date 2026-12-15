import { defaultRangeExtractor, type Range } from "@tanstack/react-virtual";

// A jump or page replacement needs its target and neighbours in the same commit.
// Interacted rows keep their local state without mounting the gap in between.
export function chatRange(
  range: Range,
  index: (id: string) => number,
  targets: readonly (string | undefined)[],
  held: ReadonlySet<string>,
): number[] {
  const indices = new Set(
    defaultRangeExtractor(range.endIndex === range.count - 1 ? { ...range, overscan: 2 } : range),
  );
  for (const id of targets) {
    if (!id) continue;
    const i = index(id);
    if (i < 0) continue;
    indices.add(i);
    if (i > 0) indices.add(i - 1);
    if (i + 1 < range.count) indices.add(i + 1);
  }
  for (const id of held) {
    const i = index(id);
    if (i >= 0) indices.add(i);
  }
  return [...indices].sort((a, b) => a - b);
}
