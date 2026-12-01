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
