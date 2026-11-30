// B-124: a chat's landing follows late growth until the user's first own
// input; scroll events meanwhile are never theirs.

import { expect, test } from "bun:test";
import { followStep, followTakenOver, OWN_INPUT_EVENTS, ownScrollEvent } from "./chatScroll.ts";

const free = { jumping: false, lineOnPage: true };

test("followStep lands again on its target while it follows", () => {
  expect(followStep("end", free)).toBe("end");
  expect(followStep("line", free)).toBe("line");
  // The end needs no line on the page.
  expect(followStep("end", { ...free, lineOnPage: false })).toBe("end");
});

test("followStep stops once they acted (null) and waits while a jump of ours scrolls", () => {
  expect(followStep(null, free)).toBe("stop");
  expect(followStep("end", { ...free, jumping: true })).toBe("wait");
  expect(followStep("line", { ...free, jumping: true })).toBe("wait");
});

test("followStep stops, never falls back to the end, when the line left the page", () => {
  expect(followStep("line", { ...free, lineOnPage: false })).toBe("stop");
});

test("ownScrollEvent: no scroll is theirs while a landing follows", () => {
  // The browser's scroll anchoring 300 ms after our landing (the B-124 trace).
  expect(ownScrollEvent(1300, 1150, "end")).toBe(false);
  expect(ownScrollEvent(1300, 1150, "line")).toBe(false);
  // Once it stopped, a scroll outside our window is theirs; inside it is ours.
  expect(ownScrollEvent(1300, 1150, null)).toBe(true);
  expect(ownScrollEvent(1100, 1150, null)).toBe(false);
});

test("the user's own inputs that end the follow", () => {
  expect([...OWN_INPUT_EVENTS].sort()).toEqual(["keydown", "pointerdown", "touchstart", "wheel"]);
});

test("followTakenOver: their scroll with no change of size ends the follow", () => {
  const landed = { scrollTop: 1168, scrollHeight: 1844, clientHeight: 676 };
  // Find in page / focus into the list: same sizes, another position.
  expect(followTakenOver(landed, { ...landed, scrollTop: 768 })).toBe(true);
  // Our own landing's scroll event: where we left it.
  expect(followTakenOver(landed, landed)).toBe(false);
  expect(followTakenOver(landed, { ...landed, scrollTop: 1168.5 })).toBe(false);
  // Growth or anchoring changes a size: not theirs.
  expect(followTakenOver(landed, { ...landed, scrollTop: 1293, scrollHeight: 1969 })).toBe(false);
  expect(followTakenOver(landed, { ...landed, scrollTop: 1100, clientHeight: 600 })).toBe(false);
  // Before the first landing frame there is nothing to compare with.
  expect(followTakenOver(null, landed)).toBe(false);
});
