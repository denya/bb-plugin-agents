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
  expect(plan.revealed).toEqual(["old", "a", "d"]);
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
