// B-124: a chat's landing follows late growth until the user scrolls the
// list; scroll events meanwhile are never theirs.

import { expect, test } from "bun:test";
import {
  firstFrameLands,
  followStep,
  followTakenOver,
  OWN_SCROLL_INPUTS,
  ownScrollEvent,
  pressChangedContent,
  scrollsByInput,
} from "./chatScroll.ts";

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

test("only an input that scrolls ends the follow: a tap or a press never does", () => {
  // No touchstart and no pointerdown: a finger resting on a chat that still
  // loads, or a tap on a card's button, must not leave it short of its end.
  expect([...OWN_SCROLL_INPUTS].sort()).toEqual(["keydown", "touchmove", "wheel"]);
  expect(scrollsByInput("wheel")).toBe(true);
  expect(scrollsByInput("touchmove")).toBe(true);
  expect(scrollsByInput("touchstart")).toBe(false);
  expect(scrollsByInput("pointerdown")).toBe(false);
  for (const key of ["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " ", "Spacebar"])
    expect(scrollsByInput("keydown", key)).toBe(true);
  for (const key of ["Tab", "Enter", "Escape", "a", "Shift", null])
    expect(scrollsByInput("keydown", key)).toBe(false);
});

test("once they scrolled, a scroll right after a landing is theirs (the window is reset)", () => {
  // The landing set its 150 ms window at 1000; their scroll came at 1030.
  // While the window stood the event was not theirs, "at the end" stayed
  // stale and the reading keeper stood aside. Ending the follow resets it.
  expect(ownScrollEvent(1030, 1150, null)).toBe(false);
  expect(ownScrollEvent(1030, 0, null)).toBe(true);
});

test("firstFrameLands: the first frame of a landing scrolls only if nothing took the view", () => {
  const free = { navTookOver: false, jumping: false, stillFollowing: true, firstShow: false };
  expect(firstFrameLands(free)).toBe(true);
  // A reveal, a jump or a window of ours began in between: never, first show or not.
  expect(firstFrameLands({ ...free, navTookOver: true })).toBe(false);
  expect(firstFrameLands({ ...free, navTookOver: true, firstShow: true })).toBe(false);
  expect(firstFrameLands({ ...free, jumping: true })).toBe(false);
  expect(firstFrameLands({ ...free, jumping: true, firstShow: true })).toBe(false);
  // They scrolled before the frame: an arrival does not pull them back…
  expect(firstFrameLands({ ...free, stillFollowing: false })).toBe(false);
  // …but a chat they have not seen yet lands once: not left at the top of its page.
  expect(firstFrameLands({ ...free, stillFollowing: false, firstShow: true })).toBe(true);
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
  // The edges: one pixel of drift is not a scroll; content that shrank is a change of size.
  expect(followTakenOver(landed, { ...landed, scrollTop: 1167 })).toBe(false);
  expect(followTakenOver(landed, { ...landed, scrollTop: 1166.9 })).toBe(true);
  expect(followTakenOver(landed, { ...landed, scrollTop: 1000, scrollHeight: 1700 })).toBe(false);
});

test("ownScrollEvent: the window ends at its last millisecond", () => {
  expect(ownScrollEvent(1149, 1150, null)).toBe(false);
  expect(ownScrollEvent(1150, 1150, null)).toBe(true);
});

test("a press that changes the content's height ends the follow; one that changes nothing does not", () => {
  // The designer's check: a folded message opened under a following landing
  // grew the chat by 293 px and the tapped row jumped 287 px up.
  expect(pressChangedContent(1844, 2137)).toBe(true);
  // Folding it back is theirs too.
  expect(pressChangedContent(2137, 1844)).toBe(true);
  // A star, a menu, a tap on plain text: the follow goes on.
  expect(pressChangedContent(1844, 1844)).toBe(false);
  expect(pressChangedContent(1844, 1844.4)).toBe(false);
  // The edge: one whole pixel either way is a change; less is not.
  expect(pressChangedContent(1844, 1845)).toBe(true);
  expect(pressChangedContent(1844, 1843)).toBe(true);
  expect(pressChangedContent(1844, 1844.9)).toBe(false);
});
