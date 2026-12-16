// The message list follows the newest entry only when the user expects it.

import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ChatRows } from "../ui/ChatRows.tsx";
import {
  AT_BOTTOM_SLACK_PX,
  anchorCorrection,
  atBottomOnArrival,
  findAnchor,
  followNewest,
  followsOwnSend,
  growPage,
  holdAfterFold,
  holdTrim,
  isAtBottom,
  JUMP_SETTLE_MS,
  jumping,
  keepEdge,
  landing,
  landingWhileHeld,
  listSettled,
  PAGE_SETTLE_MS,
  PRESS_HOLD_MS,
  pageShift,
  pressHeld,
  SENT_FOLLOW_MS,
  sendFollows,
  settleIn,
  wasAtBottomBefore,
} from "./chatScroll.ts";
import { chatRange } from "./chatWindow.ts";

test("at the bottom within the slack, not above it", () => {
  expect(isAtBottom(1000, 1500, 500)).toBe(true);
  expect(isAtBottom(1000 - AT_BOTTOM_SLACK_PX, 1500, 500)).toBe(true);
  expect(isAtBottom(1000 - AT_BOTTOM_SLACK_PX - 1, 1500, 500)).toBe(false);
  expect(isAtBottom(0, 400, 500)).toBe(true); // shorter than the view
});

const state = { firstShow: false, backToLatest: false, wasAtBottom: false, sentAtEnd: false };

test("reading further up: a new agent entry does not move the view", () => {
  expect(followNewest(state)).toBe(false);
});

test("follows on first show, back to latest, at the bottom, or after a send made at the end", () => {
  expect(followNewest({ ...state, firstShow: true })).toBe(true);
  expect(followNewest({ ...state, backToLatest: true })).toBe(true);
  expect(followNewest({ ...state, wasAtBottom: true })).toBe(true);
  expect(followNewest({ ...state, sentAtEnd: true })).toBe(true);
});

test("sending while scrolled up or in an older window keeps the reading position", () => {
  for (const [atEnd, inWindow] of [
    [false, false],
    [true, true],
  ] as const) {
    const sentAtEnd = sendFollows(atEnd, inWindow);
    expect(sentAtEnd).toBe(false);
    expect(landing({ ...state, sentAtEnd, hasUnreadLine: false })).toBe("stay");
  }
  expect(landing({ ...state, sentAtEnd: sendFollows(true, false), hasUnreadLine: false })).toBe(
    "end",
  );
});

// A new entry while the user reads: follow only when they were at the
// bottom just before it was laid out; otherwise keep what they see in place.
const arrival = { firstShow: false, backToLatest: false, sentAtEnd: false, hasUnreadLine: true };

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

// A tree of laid-out elements for findAnchor: name → [top, bottom, children].
type Tree = Record<string, [number, number, string[]]>;
const kidsOf = (t: Tree) => (of: string | null) =>
  (of === null ? (t.root?.[2] ?? []) : (t[of]?.[2] ?? [])).map((n) => ({
    node: n,
    top: t[n]?.[0] ?? 0,
    bottom: t[n]?.[1] ?? 0,
  }));

test("anchor: the first entry that starts in view stays where it was", () => {
  const t: Tree = {
    root: [0, 0, ["a", "b", "c"]],
    a: [-300, -20, []],
    b: [-10, 400, []],
    c: [410, 900, []],
  };
  // "b" is cut by the top edge and has nothing inside: it is the anchor.
  const anchor = findAnchor(kidsOf(t), 0, 700);
  expect(anchor?.node).toBe("b");
  // The browser kept it in place (Chrome): nothing to do.
  expect(anchorCorrection(-10, -10)).toBe(0);
  // A 43 px line above it went away and nothing anchored (Safari): scroll back 43 px.
  expect(anchorCorrection(-10, -53)).toBe(-43);
  expect(anchorCorrection(null, 5)).toBe(0);
  expect(anchorCorrection(5, null)).toBe(0);
  // AGT-436: a page loaded at an edge keeps what they read.
  // AGT-549: a page cursor, unread line and active field survive outside the viewport.
  const page = { count: 300, startIndex: 296, endIndex: 299, overscan: 5 };
  const lookup = (id: string) => ({ unread: 0, field: 20, anchor: 105, tail: 299 })[id] ?? -1;
  expect(
    chatRange(
      page,
      lookup,
      ["unread", "anchor", "tail", undefined, "gone"],
      new Set(["field", "gone"]),
    ),
  ).toEqual([0, 1, 20, 104, 105, 106, 294, 295, 296, 297, 298, 299]);
  const mid = { ...page, startIndex: 104, endIndex: 106 };
  expect(chatRange(mid, lookup, ["anchor"], new Set())).toEqual(
    Array.from({ length: 13 }, (_, i) => 99 + i),
  );
  // A second WebKit layout grew the preceding row by 350 px after the first correction.
  expect(pageShift([{ id: "row", offset: 112 }], () => 462)).toEqual({ id: "row", shift: 350 });
  // 150 entries came above: the entry they read moved 27 313 px down.
  const now = new Map([
    ["c_451", 27_129],
    ["c_452", 27_330],
  ]);
  const at = (id: string) => now.get(id) ?? null;
  expect(
    pageShift(
      [
        { id: "c_451", offset: -184 },
        { id: "c_452", offset: 17 },
      ],
      at,
    ),
  ).toEqual({ id: "c_451", shift: 27_313 });
  // An anchor that left the page is skipped for the next one.
  expect(
    pageShift(
      [
        { id: "gone", offset: 0 },
        { id: "c_452", offset: 30 },
      ],
      at,
    ),
  ).toEqual({ id: "c_452", shift: 27_300 });
  // No anchor on the new page: null, so the loss is reported.
  expect(pageShift([{ id: "x", offset: 0 }], at)).toBeNull();
  expect(pageShift([], at)).toBeNull();
  // Already in place (the browser anchored the scroll): no shift.
  expect(pageShift([{ id: "c_451", offset: 27_128.6 }], at)).toEqual({ id: "c_451", shift: 0 });
  // AGT-435: a page that comes while the list moves waits until it stops. A
  // flick's momentum sends a scroll event every frame; a finger on the
  // screen may hold the list still and still move it next.
  const clock = 10_000;
  // Momentum: the last scroll event a frame ago.
  expect(listSettled(clock - 16, false, clock)).toBe(false);
  expect(settleIn(clock - 16, clock)).toBe(PAGE_SETTLE_MS - 16);
  // A finger rests on the list: still theirs, however long it rests.
  expect(listSettled(clock - 5_000, true, clock)).toBe(false);
  // Finger up, no scroll event since: stopped.
  expect(listSettled(clock - PAGE_SETTLE_MS, false, clock)).toBe(true);
  expect(settleIn(clock - PAGE_SETTLE_MS, clock)).toBe(0);
  // Never scrolled (the page came for a still list): goes in at once.
  expect(listSettled(0, false, clock)).toBe(true);
});

// B-045: a chart's frame inside the entry cut by the top edge
// shrank above the view, or grew in view. The anchor is the paragraph at the
// top edge, as in Chrome: neither change moves what they read, and nothing
// undoes Chrome's own anchoring.
test("anchor: inside the entry cut by the top edge, the first block in view", () => {
  const t: Tree = {
    root: [0, 0, ["card", "next"]],
    card: [-900, 200, ["chart", "p1", "p2"]],
    chart: [-900, -300, []],
    p1: [-280, 20, []],
    p2: [40, 190, []],
    next: [210, 500, []],
  };
  const anchor = findAnchor(kidsOf(t), 0, 700);
  // p1 is cut too and has nothing inside: it is what sits at the top edge.
  expect(anchor?.node).toBe("p1");
  const t2: Tree = { ...t, p1: [-280, -10, []] };
  expect(findAnchor(kidsOf(t2), 0, 700)?.node).toBe("p2");
});

test("anchor: one entry taller than the view, or nothing in view", () => {
  const t: Tree = {
    root: [0, 0, ["long", "after"]],
    long: [-2000, 1500, []],
    after: [1510, 1600, []],
  };
  expect(findAnchor(kidsOf(t), 0, 700)).toEqual({ node: "long", top: -2000, bottom: 1500 });
  expect(findAnchor(kidsOf({ root: [0, 0, []] }), 0, 700)).toBeNull();
  const below: Tree = { root: [0, 0, ["x"]], x: [800, 900, []] };
  expect(findAnchor(kidsOf(below), 0, 700)).toBeNull();
});

test("anchor: an entry that starts exactly at the list's top is in view", () => {
  const t: Tree = {
    root: [0, 0, ["a", "b"]],
    a: [-100, 0, []],
    b: [0, 300, ["b1"]],
    b1: [10, 50, []],
  };
  expect(findAnchor(kidsOf(t), 0, 700)?.node).toBe("b");
});

test("a send made at the end follows when its entry arrives", () => {
  const now = 100_000;
  expect(followsOwnSend(true, now - 1000, now)).toBe(true);
  expect(followsOwnSend(false, now - 1000, now)).toBe(false);
  expect(followsOwnSend(true, now - SENT_FOLLOW_MS - 1, now)).toBe(false);
  expect(followsOwnSend(true, 0, now)).toBe(false);
});

test("a hidden list (0 × 0) is never at the bottom, so an arrival does not move it", () => {
  expect(wasAtBottomBefore({ scrollTop: 0, scrollHeight: 0, clientHeight: 0 }, 0)).toBe(false);
});

describe("a jump of ours under way (Jump to unread lands on the oldest, 2026-11-30)", () => {
  test("an entry arriving mid-jump does not follow to the newest", () => {
    const now = 10_000;
    const jumpUntil = now + JUMP_SETTLE_MS;
    // Still measured at the bottom in the jump's first frames.
    const measured = wasAtBottomBefore(
      { scrollTop: 3600, scrollHeight: 4100, clientHeight: 480 },
      0,
    );
    expect(measured).toBe(true);
    const at = atBottomOnArrival(measured, jumpUntil, now + 50);
    expect(at).toBe(false);
    expect(
      landing({
        firstShow: false,
        backToLatest: false,
        wasAtBottom: at,
        sentAtEnd: false,
        hasUnreadLine: true,
      }),
    ).toBe("stay");
  });
  test("once the jump settled, arrivals at the bottom follow again", () => {
    const jumpUntil = 10_000 + JUMP_SETTLE_MS;
    expect(jumping(jumpUntil, jumpUntil)).toBe(false);
    expect(atBottomOnArrival(true, jumpUntil, jumpUntil + 1)).toBe(true);
    expect(atBottomOnArrival(true, 0, 5)).toBe(true);
  });
});

test("B-206 AC5: a fold at the end leaves a spacer that never moves the view", () => {
  // The header dropped by 280 px: the spacer takes it; a tiny shift is noise.
  expect(holdAfterFold(0, 280)).toBe(280);
  expect(holdAfterFold(40, 280)).toBe(320);
  expect(holdAfterFold(40, 0.3)).toBe(40);
  // At the very end nothing of it is hidden: it stays.
  expect(holdTrim(280, 1000, 1500, 500)).toBe(280);
  // Scrolled up by 100: 100 px of it is out of view and goes.
  expect(holdTrim(280, 900, 1500, 500)).toBe(180);
  // Scrolled up past it: gone, never below zero.
  expect(holdTrim(280, 500, 1500, 500)).toBe(0);
});

// B-047 (AGT-22): back to an agent, the cached page lands on the end with no
// line; the fresh page that brings the "N new" line lands on it.
test("a late unread line on the same visit lands on the line; otherwise new entries follow as before", () => {
  const base = { firstShow: false, backToLatest: false, wasAtBottom: true, sentAtEnd: false };
  expect(landing({ ...base, hasUnreadLine: true, lineLate: true })).toBe("line");
  expect(landing({ ...base, hasUnreadLine: true })).toBe("end");
  expect(landing({ ...base, hasUnreadLine: false, lineLate: true })).toBe("end");
});

// B-059 (AGT-54): above the end, the newest page grows instead of sliding.
test("growPage keeps the shown page's older entries in front of the fresh page", () => {
  const e = (n: number) => ({ id: `c_${String(n).padStart(6, "0")}` });
  const num = (id: string) => Number(id.slice(2));
  const shown = [1, 2, 3, 4, 5].map(e);
  const fresh = [3, 4, 5, 6, 7].map(e);
  expect(growPage(shown, fresh, num).map((x) => num(x.id))).toEqual([1, 2, 3, 4, 5, 6, 7]);
  // Capped: the oldest go.
  expect(growPage(shown, fresh, num, 6).map((x) => num(x.id))).toEqual([2, 3, 4, 5, 6, 7]);
  // No overlap (another window) or a page that starts earlier: as it comes.
  expect(growPage(shown, [9, 10].map(e), num).map((x) => num(x.id))).toEqual([9, 10]);
  expect(growPage([3, 4].map(e), [1, 2, 3].map(e), num).map((x) => num(x.id))).toEqual([1, 2, 3]);
  expect(growPage([], fresh, num)).toEqual(fresh);
});

// A window that dropped what they saw below the anchor clamped the scroll.
test("a page loaded at an edge reaches the entries within a screen of the view", () => {
  const row = (node: string, top: number) => ({ node, top, bottom: top + 90 });
  const rows = [row("a", -900), row("b", -600), row("c", 10), row("d", 500), row("e", 1100)];
  // A row held far below the gap does not stretch the page.
  const held = [...rows, row("held", 9000)];
  expect(keepEdge(held, 0, 800, "older")).toBe("e");
  expect(keepEdge(rows, 0, 800, "newer")).toBe("b");
  expect(keepEdge([row("a", 10)], 0, 800, "older")).toBe("a");
  expect(keepEdge([], 0, 800, "older")).toBeNull();
});

// B-137 (AGT-126): a press that opened a row holds it against late content.
test("a pressed row holds until PRESS_HOLD_MS and only while it is on the page", () => {
  expect(pressHeld(1000, 1000, true)).toBe(true);
  expect(pressHeld(1000, 1000 + PRESS_HOLD_MS - 1, true)).toBe(true);
  expect(pressHeld(1000, 1000 + PRESS_HOLD_MS, true)).toBe(false);
  expect(pressHeld(1000, 1500, false)).toBe(false);
  expect(pressHeld(1000, 900, true)).toBe(false);
});

test("while a press holds its row, only opening the chat or a send at the end can land", () => {
  const held = { held: true, firstShow: false, sentAtEnd: false };
  expect(landingWhileHeld("end", held)).toBe("stay");
  expect(landingWhileHeld("line", held)).toBe("stay");
  expect(landingWhileHeld("end", { ...held, firstShow: true })).toBe("end");
  expect(landingWhileHeld("end", { ...held, sentAtEnd: true })).toBe("end");
  expect(landingWhileHeld("end", { ...held, held: false })).toBe("end");
});

test("AGT-549: a chat that grows past the window limit keeps the DOM of its rows", () => {
  const g = globalThis as { window?: unknown };
  const before = g.window;
  g.window = { innerWidth: 800, innerHeight: 600 };
  try {
    const html = (count: number) =>
      renderToStaticMarkup(
        createElement(ChatRows, {
          rows: Array.from({ length: count }, (_, i) => createElement("p", { key: `c_${i}` }, i)),
          aliases: new Map(),
          keep: [],
          access: { current: null },
          scroll: { current: null },
          measureRead: { current: () => {} },
          restorePage: () => {},
        }),
      );
    const mounted = (page: string) => page.match(/ data-chat-key="/g)?.length ?? 0;
    // Another structure below the limit remounts every row at 32 to 33: the
    // reader is thrown to the end, focus and open blocks are lost.
    for (const count of [1, 32, 33])
      expect(html(count)).toStartWith(`<div data-chat-rows="${count}"`);
    expect(mounted(html(32))).toBe(32);
    expect(mounted(html(33))).toBeLessThan(33);
    expect(html(0)).toBe("");
  } finally {
    if (before === undefined) delete g.window;
    else g.window = before;
  }
});
