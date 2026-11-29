// iOS composer fixes 2026-11-29: the message list follows the newest entry
// only when the user expects it; the Send tap and a failed send's text.

import { expect, test } from "bun:test";
import { AT_BOTTOM_SLACK_PX, followNewest, isAtBottom } from "./chatScroll.ts";
import { isTap, restoreDraft, TAP_SLOP_PX } from "./composerInput.ts";

test("at the bottom within the slack, not above it", () => {
  expect(isAtBottom(1000, 1500, 500)).toBe(true);
  expect(isAtBottom(1000 - AT_BOTTOM_SLACK_PX, 1500, 500)).toBe(true);
  expect(isAtBottom(1000 - AT_BOTTOM_SLACK_PX - 1, 1500, 500)).toBe(false);
  expect(isAtBottom(0, 400, 500)).toBe(true); // shorter than the view
});

const state = { firstShow: false, backToLatest: false, wasAtBottom: false, justSent: false };

test("reading further up: a new agent entry does not move the view", () => {
  expect(followNewest(state)).toBe(false);
});

test("follows on first show, back to latest, at the bottom, or after his own send", () => {
  expect(followNewest({ ...state, firstShow: true })).toBe(true);
  expect(followNewest({ ...state, backToLatest: true })).toBe(true);
  expect(followNewest({ ...state, wasAtBottom: true })).toBe(true);
  expect(followNewest({ ...state, justSent: true })).toBe(true);
});

const box = { left: 100, right: 140, top: 700, bottom: 740 };

test("a tap on Send: small movement, lifted inside the button", () => {
  expect(isTap({ x: 120, y: 720 }, { x: 120, y: 720 }, box)).toBe(true);
  expect(isTap({ x: 120, y: 720 }, { x: 120 + TAP_SLOP_PX, y: 720 }, box)).toBe(true);
});

test("not a tap: slid past the slop, or lifted outside the button", () => {
  expect(isTap({ x: 120, y: 720 }, { x: 120 + TAP_SLOP_PX + 1, y: 720 }, box)).toBe(false);
  expect(isTap({ x: 135, y: 720 }, { x: 141, y: 720 }, box)).toBe(false);
  expect(isTap({ x: 120, y: 738 }, { x: 120, y: 740 }, box)).toBe(false);
});

test("a failed send puts its text back without dropping newer text", () => {
  expect(restoreDraft("long draft", "")).toBe("long draft");
  expect(restoreDraft("long draft", "  ")).toBe("long draft");
  expect(restoreDraft("long draft", "typed since")).toBe("long draft\n\ntyped since");
});
