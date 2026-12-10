import { expect, test } from "bun:test";
import { NO_SECTION, sectionMoveEntry, sectionMoveWrites } from "./sectionMove.ts";

const t = (o: Partial<Parameters<typeof sectionMoveEntry>[0]> = {}) => ({
  parentThreadId: null,
  archivedAt: null,
  pinnedAt: null,
  sectionId: null,
  ...o,
});

test("AGT-467: every thread BB's menu leaves out can be moved, the way BB's drag moves it", () => {
  // A work thread under its agent's chat, shown or hidden: nothing is ticked.
  expect(sectionMoveEntry(t({ parentThreadId: "thr_desk" }), false)).toEqual({
    current: undefined,
  });
  expect(sectionMoveEntry(t({ parentThreadId: "thr_desk" }), true)).toEqual({
    current: undefined,
  });
  // A hidden top-level thread: its section (or Threads) is ticked, unless pinned.
  expect(sectionMoveEntry(t({ sectionId: "sec_a" }), true)).toEqual({ current: "sec_a" });
  expect(sectionMoveEntry(t(), true)).toEqual({ current: null });
  expect(sectionMoveEntry(t({ sectionId: "sec_a", pinnedAt: 5 }), true)).toEqual({
    current: undefined,
  });
  // A shown top-level thread is BB's own entry; an archived one has none.
  expect(sectionMoveEntry(t(), false)).toBeNull();
  expect(sectionMoveEntry(t({ parentThreadId: "thr_desk", archivedAt: 1 }), true)).toBeNull();
  // The writes: unpin first, then section, shown, out from under the parent.
  expect(sectionMoveWrites({ parentThreadId: "thr_desk", pinnedAt: null }, "sec_a")).toEqual({
    unpin: false,
    update: { sectionId: "sec_a", visibility: "visible", parentThreadId: null },
  });
  expect(sectionMoveWrites({ parentThreadId: null, pinnedAt: 3 }, NO_SECTION)).toEqual({
    unpin: true,
    update: { sectionId: null, visibility: "visible" },
  });
});
