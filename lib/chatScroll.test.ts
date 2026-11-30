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

test("follows on first show, back to latest, at the bottom, or after their own send", () => {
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

// A new entry while the user reads: follow only when they were at the
// bottom just before it was laid out; otherwise keep what they see in place.
import {
  anchorCorrection,
  followsOwnSend,
  landing,
  pickAnchor,
  SENT_FOLLOW_MS,
  wasAtBottomBefore,
} from "./chatScroll.ts";

const arrival = { firstShow: false, backToLatest: false, justSent: false, hasUnreadLine: true };

test("reading further up when a message arrives: the list stays, measured before it lands", () => {
  // 3000 px of chat, 600 px list, they are at 1500: far from the end.
  const before = { scrollTop: 1500, scrollHeight: 3000, clientHeight: 600 };
  const at = wasAtBottomBefore(before, 900);
  expect(at).toBe(false);
  expect(landing({ ...arrival, wasAtBottom: at })).toBe("stay");
});

test("content grew below them without a scroll (the stale-flag case): still not at the bottom", () => {
  // They landed at the end of a short chat, then Markdown grew it by 800 px.
  const before = { scrollTop: 400, scrollHeight: 1800, clientHeight: 600 };
  expect(wasAtBottomBefore(before, 800)).toBe(false);
});

test("at the bottom before it arrived: follows, even with «is writing…» below the last entry", () => {
  expect(wasAtBottomBefore({ scrollTop: 2400, scrollHeight: 3000, clientHeight: 600 }, -40)).toBe(
    true,
  );
  // The writing line pushed the end 36 px down, but the last entry still showed.
  expect(wasAtBottomBefore({ scrollTop: 2364, scrollHeight: 3000, clientHeight: 600 }, -4)).toBe(
    true,
  );
  expect(landing({ ...arrival, wasAtBottom: true })).toBe("end");
});

test("anchor: the first entry that starts in view stays where it was", () => {
  const rows = [
    { id: "a", top: -300, bottom: -20 },
    { id: "b", top: -10, bottom: 400 },
    { id: "c", top: 410, bottom: 900 },
  ];
  const anchor = pickAnchor(rows, 0, 700);
  expect(anchor).toEqual({ id: "c", offset: 410 });
  // The browser kept it in place (Chrome): nothing to do.
  expect(anchorCorrection(anchor, 410)).toBe(0);
  // A 43 px line above it went away and nothing anchored (Safari): scroll back 43 px.
  expect(anchorCorrection(anchor, 367)).toBe(-43);
  expect(anchorCorrection(null, 5)).toBe(0);
});

// B-045: a chart's frame inside the entry cut by the top edge
// shrank above the view. Chrome keeps the text in view still and moves that
// entry's top; the anchor is the next entry, so nothing undoes Chrome's fix.
test("anchor: not the entry cut by the top edge when another starts in view", () => {
  const rows = [
    { id: "card", top: -900, bottom: 200 },
    { id: "next", top: 210, bottom: 500 },
  ];
  const anchor = pickAnchor(rows, 0, 700);
  expect(anchor?.id).toBe("next");
  // Chrome scrolled 104 px for the frame: the card's top moved, "next" did not.
  expect(anchorCorrection(anchor, 210)).toBe(0);
});

test("anchor: one entry taller than the view is kept by its own top", () => {
  const rows = [
    { id: "long", top: -2000, bottom: 1500 },
    { id: "after", top: 1510, bottom: 1600 },
  ];
  expect(pickAnchor(rows, 0, 700)).toEqual({ id: "long", offset: -2000 });
  expect(pickAnchor([], 0, 700)).toBeNull();
});

test("anchor: an entry that starts exactly at the list's top is in view", () => {
  const rows = [
    { id: "a", top: -100, bottom: 0 },
    { id: "b", top: 0, bottom: 300 },
  ];
  expect(pickAnchor(rows, 0, 700)).toEqual({ id: "b", offset: 0 });
});

test("their own send follows; an agent reply or status line in the send window does not", () => {
  const now = 100_000;
  expect(followsOwnSend(true, now - 1000, now)).toBe(true);
  expect(followsOwnSend(false, now - 1000, now)).toBe(false);
  expect(followsOwnSend(true, now - SENT_FOLLOW_MS - 1, now)).toBe(false);
  expect(followsOwnSend(true, 0, now)).toBe(false);
});

test("a hidden list (0 × 0) is never at the bottom, so an arrival does not move it", () => {
  expect(wasAtBottomBefore({ scrollTop: 0, scrollHeight: 0, clientHeight: 0 }, 0)).toBe(false);
});
