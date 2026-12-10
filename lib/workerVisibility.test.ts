import { expect, test } from "bun:test";
import { planVisibility } from "./workerVisibility.ts";

test("on: hidden unarchived work threads are shown and remembered with what was shown before", () => {
  const plan = planVisibility(
    true,
    [
      { id: "a", visibility: "hidden" },
      { id: "b", visibility: "visible" },
      { id: "c", visibility: "hidden", archivedAt: 1 },
      { id: "d", visibility: null },
    ],
    ["old"],
  );
  expect(plan.show).toEqual(["a", "d"]);
  expect(plan.hide).toEqual([]);
  // B-112: "old" is no longer a work thread BB lists: it leaves the record.
  expect(plan.revealed).toEqual(["a", "d"]);
});

test("off: only what the switch showed is hidden again; a sectioned or gone thread stays", () => {
  const plan = planVisibility(
    false,
    [
      { id: "a", visibility: "visible" },
      { id: "s", visibility: "visible", sectionId: "sec_x" },
      { id: "h", visibility: "hidden" },
      { id: "user", visibility: "visible" },
    ],
    ["a", "s", "h", "gone"],
  );
  expect(plan.hide).toEqual(["a"]);
  expect(plan.show).toEqual([]);
  expect(plan.revealed).toEqual([]);
});

test("on twice changes nothing the second time", () => {
  const first = planVisibility(true, [{ id: "a", visibility: "hidden" }], []);
  const second = planVisibility(true, [{ id: "a", visibility: "visible" }], first.revealed);
  expect(second.show).toEqual([]);
  expect(second.revealed).toEqual(["a"]);
});

test("B-112: a thread the switch showed and the user hid by hand stays hidden after a reload", () => {
  const first = planVisibility(true, [{ id: "a", visibility: "hidden" }], []);
  expect(first.show).toEqual(["a"]);
  // The user hides it again; the plugin reloads with the switch still on.
  const reload = planVisibility(
    true,
    [
      { id: "a", visibility: "hidden" },
      { id: "new", visibility: "hidden" },
    ],
    first.revealed,
  );
  expect(reload.show).toEqual(["new"]);
  expect(reload.revealed).toEqual(["a", "new"]);
  // Archived ids leave the record too.
  const later = planVisibility(true, [{ id: "a", visibility: "hidden", archivedAt: 1 }], ["a"]);
  expect(later.revealed).toEqual([]);
});

// AGT-325: off → on never shows a thread the user hid by hand.
test("AGT-325: on, the user hides A, off, on: A stays hidden, B is shown", () => {
  const W = (id: string, visibility: string, archivedAt: string | null = null) => ({
    id,
    visibility,
    archivedAt,
  });
  // On: both shown and remembered.
  const p1 = planVisibility(true, [W("A", "hidden"), W("B", "hidden")], [], []);
  expect(p1.show).toEqual(["A", "B"]);
  // The user hides A by hand; off hides B and keeps A as hand-hidden.
  const p2 = planVisibility(
    false,
    [W("A", "hidden"), W("B", "visible")],
    p1.revealed,
    p1.handHidden,
  );
  expect(p2.hide).toEqual(["B"]);
  expect(p2.handHidden).toEqual(["A"]);
  // On again: B comes back, A stays hidden.
  const p3 = planVisibility(true, [W("A", "hidden"), W("B", "hidden")], p2.revealed, p2.handHidden);
  expect(p3.show).toEqual(["B"]);
  expect(p3.handHidden).toEqual(["A"]);
  // A shown again by hand leaves the record; an archived id leaves too.
  expect(planVisibility(true, [W("A", "visible")], [], ["A"]).handHidden).toEqual([]);
  expect(planVisibility(true, [W("A", "hidden", "2026-12-03")], [], ["A"]).handHidden).toEqual([]);
});

test("AGT-467: off hides what on showed, except a thread shown under its chat that the user moved out", () => {
  const on = planVisibility(
    true,
    [
      { id: "nested", visibility: "hidden", parentThreadId: "thr_desk" },
      { id: "moved", visibility: "hidden", parentThreadId: "thr_desk" },
      { id: "routine", visibility: "hidden", parentThreadId: null },
    ],
    [],
  );
  expect(on.nested).toEqual(["nested", "moved"]);
  const off = planVisibility(
    false,
    [
      { id: "nested", visibility: "visible", parentThreadId: "thr_desk" },
      { id: "moved", visibility: "visible", parentThreadId: null },
      { id: "routine", visibility: "visible", parentThreadId: null },
    ],
    on.revealed,
    [],
    on.nested,
  );
  // A top-level routine run is hidden again; only the one moved out stays.
  expect(off.hide).toEqual(["nested", "routine"]);
  expect(off.nested).toEqual([]);
});
