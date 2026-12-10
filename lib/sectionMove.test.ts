import { expect, test } from "bun:test";
import { NO_SECTION, sectionMoveEntry, sectionMoveWrites } from "./sectionMove.ts";

const t = (o: Partial<Parameters<typeof sectionMoveEntry>[0]> = {}) => ({
  parentThreadId: null,
  archivedAt: null,
  pinnedAt: null,
  sectionId: null,
  ...o,
});

test("AGT-467: a work thread under its agent's chat can be moved; nothing is ticked", () => {
  expect(sectionMoveEntry(t({ parentThreadId: "thr_desk" }), false)).toEqual({
    current: undefined,
  });
  expect(sectionMoveEntry(t({ parentThreadId: "thr_desk" }), true)).toEqual({
    current: undefined,
  });
});

test("AGT-467: a hidden top-level thread gets the entry with its section ticked", () => {
  expect(sectionMoveEntry(t({ sectionId: "sec_a" }), true)).toEqual({ current: "sec_a" });
  expect(sectionMoveEntry(t(), true)).toEqual({ current: null });
  expect(sectionMoveEntry(t({ sectionId: "sec_a", pinnedAt: 5 }), true)).toEqual({
    current: undefined,
  });
});

test("AGT-467: a shown top-level thread is BB's own entry; an archived one has none", () => {
  expect(sectionMoveEntry(t(), false)).toBeNull();
  expect(sectionMoveEntry(t({ parentThreadId: "thr_desk", archivedAt: 1 }), true)).toBeNull();
});

test("AGT-467: the move writes what BB's drag writes", () => {
  expect(sectionMoveWrites({ parentThreadId: "thr_desk", pinnedAt: null }, "sec_a")).toEqual({
    unpin: false,
    update: { sectionId: "sec_a", visibility: "visible", parentThreadId: null },
  });
  expect(sectionMoveWrites({ parentThreadId: null, pinnedAt: 3 }, NO_SECTION)).toEqual({
    unpin: true,
    update: { sectionId: null, visibility: "visible" },
  });
});
