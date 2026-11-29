import { describe, expect, test } from "bun:test";
import { landing } from "./chatScroll.ts";
import type { PublicEntry } from "./types.ts";
import {
  AHEAD_LIMIT,
  advanceRead,
  countBelow,
  countsForUnread,
  DwellClock,
  dividerLabel,
  endInView,
  newWord,
  nextDivider,
  READ_DWELL_MS,
  unreadSummary,
} from "./unread.ts";

const id = (n: number) => `c_${String(n).padStart(6, "0")}`;
const agent = (n: number, ts = "2026-11-29T13:32:00.000Z") =>
  ({ id: id(n), ts, kind: "agent", text: `a${n}` }) as PublicEntry;
const mine = (n: number) =>
  ({ id: id(n), ts: "", kind: "user", text: "u", sender: { kind: "user" } }) as PublicEntry;
const task = (n: number, event: string, needsType?: string) =>
  ({ id: id(n), ts: "", kind: "task", task: "t", event, title: "T", needsType }) as PublicEntry;

describe("countsForUnread", () => {
  test("replies, results and questions count; his messages and status lines do not", () => {
    expect(countsForUnread(agent(1))).toBe(true);
    expect(countsForUnread(mine(1))).toBe(false);
    expect(countsForUnread(task(1, "result"))).toBe(true);
    expect(countsForUnread(task(1, "review"))).toBe(true);
    expect(countsForUnread(task(1, "failed"))).toBe(true);
    expect(countsForUnread(task(1, "needs_you", "question"))).toBe(true);
    expect(countsForUnread(task(1, "needs_you", "approval"))).toBe(false);
    expect(countsForUnread(task(1, "started"))).toBe(false);
    expect(countsForUnread(task(1, "closed"))).toBe(false);
    expect(
      countsForUnread({
        id: id(1),
        ts: "",
        kind: "notice",
        level: "info",
        text: "",
      } as PublicEntry),
    ).toBe(false);
  });
});

describe("advanceRead", () => {
  const entries = [agent(1), mine(2), agent(3), task(4, "started"), agent(5), agent(6)];
  test("a seen entry below a skipped one is kept ahead; the skipped one stays unread", () => {
    const r = advanceRead(entries, { cursor: null, ahead: [] }, [id(5)]);
    expect(r).toEqual({ cursor: null, ahead: [id(5)] });
    expect(unreadSummary(entries, r)).toEqual({ count: 3, firstId: id(1), firstTs: agent(1).ts });
  });
  test("the cursor moves over a contiguous run and non-counting entries", () => {
    let r = advanceRead(entries, { cursor: null, ahead: [] }, [id(5)]);
    r = advanceRead(entries, r, [id(1), id(3)]);
    expect(r).toEqual({ cursor: id(5), ahead: [] });
    expect(unreadSummary(entries, r).count).toBe(1);
  });
  test("never moves back; ignores unknown, old and non-counting ids", () => {
    const r = advanceRead(entries, { cursor: id(3), ahead: [] }, [id(1), id(4), "c_999999", "x"]);
    expect(r).toEqual({ cursor: id(4), ahead: [] });
  });
  test("a legacy cursor alone means everything up to it is read", () => {
    expect(unreadSummary(entries, { cursor: id(5), ahead: [] }).count).toBe(1);
  });
});

describe("dividerLabel", () => {
  test("plural forms", () => {
    expect([1, 2, 3, 5, 11, 21, 22, 101, 111].map(newWord)).toEqual([
      "новое",
      "новых",
      "новых",
      "новых",
      "новых",
      "новое",
      "новых",
      "новое",
      "новых",
    ]);
  });
  test("today: count and time; another day: date too", () => {
    const now = new Date(2026, 10, 29, 18, 0);
    expect(dividerLabel(3, new Date(2026, 10, 29, 14, 32).toISOString(), now)).toBe(
      "3 новых · 14:32",
    );
    expect(dividerLabel(1, new Date(2026, 10, 28, 9, 5).toISOString(), now)).toBe(
      "1 новое · вчера, 09:05",
    );
    expect(dividerLabel(4, new Date(2026, 10, 20, 9, 5).toISOString(), now)).toMatch(
      /^4 новых · 20 нояб\.?, 09:05$/,
    );
    expect(dividerLabel(2, new Date(2025, 0, 3, 9, 5).toISOString(), now)).toMatch(/2025/);
  });
});

describe("nextDivider", () => {
  const u = (count: number, n: number | null) => ({
    count,
    firstId: n === null ? null : id(n),
    firstTs: n === null ? null : "t",
  });
  test("placed on open, kept while messages turn read, moved only after all were read", () => {
    let d = nextDivider(null, { slug: "s", unread: u(3, 5), prevCount: 0 });
    expect(d).toEqual({ slug: "s", id: id(5), ts: "t" });
    d = nextDivider(d, { slug: "s", unread: u(1, 7), prevCount: 3 });
    expect(d?.id).toBe(id(5));
    d = nextDivider(d, { slug: "s", unread: u(0, null), prevCount: 1 });
    expect(d?.id).toBe(id(5));
    d = nextDivider(d, { slug: "s", unread: u(1, 9), prevCount: 0 });
    expect(d?.id).toBe(id(9));
    expect(nextDivider(d, { slug: "other", unread: u(0, null), prevCount: 0 })).toBeNull();
  });
  test("countBelow counts entries from the line down", () => {
    expect(countBelow([agent(1), mine(2), agent(3), agent(4)], id(2))).toBe(2);
  });
});

describe("DwellClock", () => {
  test("read after uninterrupted view while active", () => {
    const c = new DwellClock(2500);
    c.setInView("a", true, 0);
    expect(c.tick(2000, true)).toEqual([]);
    expect(c.tick(2500, true)).toEqual(["a"]);
    expect(c.tick(5000, true)).toEqual([]);
  });
  test("jumping in and out does not read", () => {
    const c = new DwellClock(2500);
    c.setInView("a", true, 0);
    c.setInView("a", false, 1000);
    c.setInView("a", true, 2000);
    expect(c.tick(4000, true)).toEqual([]);
    expect(c.tick(4500, true)).toEqual(["a"]);
  });
  test("a hidden or unfocused page restarts the clock", () => {
    const c = new DwellClock(2500);
    c.setInView("a", true, 0);
    expect(c.tick(2000, false)).toEqual([]);
    expect(c.tick(4000, true)).toEqual([]);
    expect(c.tick(4500, true)).toEqual(["a"]);
  });
});

describe("landing", () => {
  const s = { firstShow: false, backToLatest: false, wasAtBottom: false, justSent: false };
  test("opening with unread lands on the line; otherwise followNewest decides", () => {
    expect(landing({ ...s, firstShow: true, hasUnreadLine: true })).toBe("line");
    expect(landing({ ...s, firstShow: true, hasUnreadLine: false })).toBe("end");
    // Already open: a new message never yanks him to the line.
    expect(landing({ ...s, wasAtBottom: true, hasUnreadLine: true })).toBe("end");
    expect(landing({ ...s, hasUnreadLine: true })).toBe("stay");
    expect(landing({ ...s, justSent: true, hasUnreadLine: true })).toBe("end");
  });
});

test("advanceRead: past the ahead limit the oldest fall off as read", () => {
  const many = [agent(1), ...Array.from({ length: AHEAD_LIMIT + 3 }, (_, i) => agent(i + 2))];
  const r = advanceRead(
    many,
    { cursor: null, ahead: [] },
    many.slice(1).map((e) => e.id),
  );
  expect(r.ahead).toHaveLength(0);
  expect(r.cursor).toBe(id(AHEAD_LIMIT + 4));
  // 1 and 2 skipped, the rest read: the three oldest of them fall off and
  // take 1 and 2 with them; the cursor then runs over the contiguous rest.
  const skipTwo = advanceRead(
    many,
    { cursor: null, ahead: [] },
    many.slice(2).map((e) => e.id),
  );
  expect(skipTwo).toEqual({ cursor: id(AHEAD_LIMIT + 4), ahead: [] });
  const gap = [...many, agent(AHEAD_LIMIT + 5), agent(AHEAD_LIMIT + 6)];
  const withGap = advanceRead(gap, { cursor: null, ahead: [] }, [
    ...many.slice(2).map((e) => e.id),
    id(AHEAD_LIMIT + 6),
  ]);
  expect(withGap.cursor).toBe(id(AHEAD_LIMIT + 4));
  expect(withGap.ahead).toEqual([id(AHEAD_LIMIT + 6)]);
});

describe("read only to the end (the user, 2026-11-29)", () => {
  // The list shows y 0..600 on screen.
  const list = { top: 0, bottom: 600 };
  // One tick of the page: where the entry is now, and whether the page is active.
  const step = (
    c: DwellClock,
    entry: { top: number; bottom: number },
    now: number,
    active = true,
  ) => {
    c.setInView("m", endInView(entry, list), now);
    return c.tick(now, active);
  };

  test("a short message fully on screen: the dwell alone reads it", () => {
    const c = new DwellClock(READ_DWELL_MS);
    const short = { top: 200, bottom: 280 };
    expect(step(c, short, 0)).toEqual([]);
    expect(step(c, short, READ_DWELL_MS - 250)).toEqual([]);
    expect(step(c, short, READ_DWELL_MS)).toEqual(["m"]);
  });

  test("a tall message read only at the top is never read", () => {
    const c = new DwellClock(READ_DWELL_MS);
    // 2000 px tall; its top and the first 600 px fill the list.
    const top = { top: 0, bottom: 2000 };
    for (let t = 0; t <= 60_000; t += 250) expect(step(c, top, t)).toEqual([]);
    // The middle only: still not read.
    const middle = { top: -700, bottom: 1300 };
    for (let t = 60_000; t <= 70_000; t += 250) expect(step(c, middle, t)).toEqual([]);
  });

  test("a tall message scrolled to its end is read after the dwell there", () => {
    const c = new DwellClock(READ_DWELL_MS);
    expect(step(c, { top: 0, bottom: 2000 }, 0)).toEqual([]);
    expect(step(c, { top: -1000, bottom: 1000 }, 5000)).toEqual([]);
    const end = { top: -1500, bottom: 500 };
    expect(step(c, end, 6000)).toEqual([]);
    expect(step(c, end, 6000 + READ_DWELL_MS - 250)).toEqual([]);
    expect(step(c, end, 6000 + READ_DWELL_MS)).toEqual(["m"]);
  });

  test("scrolled back up before the dwell ends: not read, the clock restarts", () => {
    const c = new DwellClock(READ_DWELL_MS);
    const end = { top: -1500, bottom: 500 };
    const back = { top: -500, bottom: 1500 };
    expect(step(c, end, 0)).toEqual([]);
    expect(step(c, back, 2000)).toEqual([]);
    expect(step(c, back, 4000)).toEqual([]);
    expect(step(c, end, 5000)).toEqual([]);
    expect(step(c, end, 5000 + READ_DWELL_MS - 250)).toEqual([]);
    expect(step(c, end, 5000 + READ_DWELL_MS)).toEqual(["m"]);
  });

  test("window unfocused or hidden: nothing is read, and the clock restarts on return", () => {
    const c = new DwellClock(READ_DWELL_MS);
    const short = { top: 200, bottom: 280 };
    for (let t = 0; t <= 10_000; t += 250) expect(step(c, short, t, false)).toEqual([]);
    expect(step(c, short, 10_250)).toEqual([]);
    expect(step(c, short, 10_000 + READ_DWELL_MS - 250)).toEqual([]);
    expect(step(c, short, 10_000 + READ_DWELL_MS)).toEqual(["m"]);
  });

  test("endInView: the bottom edge or the next message's top inside the list", () => {
    expect(endInView({ top: 100, bottom: 300 }, list)).toBe(true);
    expect(endInView({ top: 0, bottom: 601 }, list)).toBe(true); // sub-pixel slack
    expect(endInView({ top: 0, bottom: 610 }, list)).toBe(false);
    expect(endInView({ top: -900, bottom: -10 }, list)).toBe(false); // scrolled past
    // The end sits just above the list, the next message starts inside it.
    expect(endInView({ top: -900, bottom: -10 }, list, 4)).toBe(true);
    // The next message below the list does not count.
    expect(endInView({ top: 0, bottom: 2000 }, list, 2012)).toBe(false);
    // A nested element is not "the next message".
    expect(endInView({ top: 0, bottom: 2000 }, list, 40)).toBe(false);
  });
});
