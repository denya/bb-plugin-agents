import { describe, expect, setSystemTime, test } from "bun:test";
import { landing } from "./chatScroll.ts";
import { fakeRuntime } from "./fakes.ts";
import { markAllRead, markRead, summarize } from "./ops.ts";
import type { PublicEntry, Task } from "./types.ts";
import {
  AHEAD_LIMIT,
  advanceRead,
  countBelow,
  countsForUnread,
  dividerLabel,
  endInView,
  firstUnread,
  jumpDirection,
  nextDivider,
  placement,
  READ_DWELL_MS,
  ReadClock,
  readAll,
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
  test("B-208 + AGT-326: replies, questions and results of the user's work count; agent traffic and status lines do not", () => {
    expect(countsForUnread(agent(1))).toBe(true);
    expect(countsForUnread(mine(1))).toBe(false);
    expect(countsForUnread(task(1, "result"))).toBe(true);
    expect(countsForUnread(task(1, "review"))).toBe(true);
    expect(countsForUnread(task(1, "failed"))).toBe(true);
    expect(countsForUnread({ ...task(1, "result"), returnedTo: "Lead" } as PublicEntry)).toBe(
      false,
    );
    expect(countsForUnread({ ...task(1, "result"), askedBy: "agent" } as PublicEntry)).toBe(false);
    expect(countsForUnread(task(1, "needs_you", "step"))).toBe(true);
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

describe("hidden lines never count (stale 'Jump to unread 1', 2026-11-30)", () => {
  // A worker's question the agent asked in its own words shows only as a
  // status line (or not at all once the task moved on); a worker's card has
  // no unread tint. Neither can ever be read, so neither may count.
  const askedByAgent = {
    ...task(2, "needs_you", "question"),
    askedBy: "agent",
  } as PublicEntry;
  const card = { ...task(3, "needs_you", "question"), cardId: "i_1" } as PublicEntry;
  test("a question asked by the agent and a worker's card do not count", () => {
    expect(countsForUnread(askedByAgent)).toBe(false);
    expect(countsForUnread(card)).toBe(false);
  });
  test("a chat whose last counted entry is such a line reads as fully read", () => {
    const entries = [agent(1), askedByAgent, card, agent(4)];
    const r = advanceRead(entries, { cursor: null, ahead: [] }, [id(1), id(4)]);
    expect(r).toEqual({ cursor: id(4), ahead: [] });
    expect(unreadSummary(entries, r).count).toBe(0);
    // State saved before the fix (cursor stuck before the hidden line).
    expect(unreadSummary(entries, { cursor: id(1), ahead: [id(4)] }).count).toBe(0);
  });
});

describe("advanceRead", () => {
  const entries = [agent(1), mine(2), agent(3), task(4, "started"), agent(5), agent(6)];
  test("reading a lower entry leaves the unread ones above it unread", () => {
    const r = advanceRead(entries, { cursor: null, ahead: [] }, [id(5)]);
    expect(r).toEqual({ cursor: null, ahead: [id(5)] });
    expect(unreadSummary(entries, r)).toEqual({ count: 3, firstId: id(1), firstTs: agent(1).ts });
  });
  test("opening at the bottom: only what was in view is read", () => {
    const r = advanceRead(entries, { cursor: null, ahead: [] }, [id(5), id(6)]);
    expect(unreadSummary(entries, r)).toEqual({ count: 2, firstId: id(1), firstTs: agent(1).ts });
  });
  test("reading the skipped one moves the cursor over everything read after it", () => {
    const r = advanceRead(entries, { cursor: id(2), ahead: [id(5)] }, [id(3)]);
    expect(r).toEqual({ cursor: id(5), ahead: [] });
  });
  test("the cursor moves over a following run of non-counting entries", () => {
    const r = advanceRead(entries, { cursor: null, ahead: [] }, [id(1)]);
    expect(r).toEqual({ cursor: id(2), ahead: [] });
    const r2 = advanceRead(entries, r, [id(3)]);
    expect(r2).toEqual({ cursor: id(4), ahead: [] });
    expect(unreadSummary(entries, r2).count).toBe(2);
  });
  test("never moves back; ignores unknown, old and non-counting ids", () => {
    const r = advanceRead(entries, { cursor: id(3), ahead: [] }, [id(1), id(4), "c_999999", "x"]);
    expect(r).toEqual({ cursor: id(4), ahead: [] });
  });
  test("a legacy cursor alone means everything up to it is read", () => {
    expect(unreadSummary(entries, { cursor: id(5), ahead: [] }).count).toBe(1);
  });
});

describe("jumpDirection", () => {
  const list = { top: 100, bottom: 700 };
  test("locates the unread line relative to the viewport", () => {
    for (const [top, bottom, direction] of [
      [-900, -700, "up"],
      [20, 104, "up"],
      [1500, 1600, "down"],
      [696, 800, "down"],
      [300, 400, null],
      [-2000, 2000, null],
      [0, 0, "up"],
    ] as const) {
      expect(jumpDirection({ at: "page", rect: { top, bottom } }, list)).toBe(direction);
    }
    expect(jumpDirection({ at: "page", rect: null }, list)).toBe("up");
  });
  test("uses page order when the unread entry is missing", () => {
    expect(jumpDirection({ at: "before" }, list)).toBe("up");
    expect(jumpDirection({ at: "after" }, list)).toBe("down");
    expect(jumpDirection({ at: "none" }, list)).toBeNull();
  });
});

describe("firstUnread", () => {
  const page = [id(10), id(11), id(12), id(13)];
  const on = (n: number) => ({ id: id(n), ts: `t${n}` });
  const server = (n: number, count = 3) => ({ count, firstId: id(n), firstTs: `t${n}` });
  test("the server's oldest unread before the page wins", () => {
    expect(
      firstUnread({
        pageIds: page,
        unreadOnPage: [on(12)],
        server: server(4),
        readHere: new Set(),
      }),
    ).toEqual({ id: id(4), ts: "t4", at: "before" });
  });
  test("on the page: the first unread there", () => {
    expect(
      firstUnread({
        pageIds: page,
        unreadOnPage: [on(11), on(13)],
        server: server(11),
        readHere: new Set(),
      }),
    ).toEqual({ id: id(11), ts: "t11", at: "page" });
  });
  test("a window of older entries with the unread after it: after", () => {
    expect(
      firstUnread({ pageIds: page, unreadOnPage: [], server: server(40), readHere: new Set() }),
    ).toEqual({ id: id(40), ts: "t40", at: "after" });
  });
  test("read here since the server answered: not first any more", () => {
    expect(
      firstUnread({
        pageIds: page,
        unreadOnPage: [on(13)],
        server: server(4),
        readHere: new Set([id(4)]),
      }),
    ).toEqual({ id: id(13), ts: "t13", at: "page" });
  });
  test("nothing unread: null", () => {
    expect(
      firstUnread({
        pageIds: page,
        unreadOnPage: [],
        server: { count: 0, firstId: null, firstTs: null },
        readHere: new Set(),
      }),
    ).toBeNull();
  });
});

describe("dividerLabel", () => {
  test("today: count and time; another day: date too", () => {
    const now = new Date(2026, 10, 29, 18, 0);
    expect(dividerLabel(3, new Date(2026, 10, 29, 14, 32).toISOString(), now)).toBe(
      "3 new · 14:32",
    );
    expect(dividerLabel(1, new Date(2026, 10, 28, 9, 5).toISOString(), now)).toBe(
      "1 new · yesterday, 09:05",
    );
    expect(dividerLabel(4, new Date(2026, 10, 20, 9, 5).toISOString(), now)).toMatch(
      /^4 new · 20 Nov, 09:05$/,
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
  test("placed on open, kept while messages turn read, gone once all were read", () => {
    let d = nextDivider(null, { slug: "s", unread: u(3, 5), prevCount: 0 });
    expect(d).toEqual({ slug: "s", id: id(5), ts: "t" });
    d = nextDivider(d, { slug: "s", unread: u(1, 7), prevCount: 3 });
    expect(d?.id).toBe(id(5));
    // B-097: the last one read, the line goes live, with no navigation.
    d = nextDivider(d, { slug: "s", unread: u(0, null), prevCount: 1 });
    expect(d).toBeNull();
    d = nextDivider(d, { slug: "s", unread: u(1, 9), prevCount: 0 });
    expect(d?.id).toBe(id(9));
    expect(nextDivider(d, { slug: "other", unread: u(0, null), prevCount: 0 })).toBeNull();
  });
  test("countBelow counts entries from the line down", () => {
    expect(countBelow([agent(1), mine(2), agent(3), agent(4)], id(2))).toBe(2);
  });
});

describe("ReadClock basics", () => {
  test("a hidden panel measures 0 × 0: nothing is anywhere, nothing is read", () => {
    const zero = { top: 0, bottom: 0 };
    expect(placement(zero, zero, 0)).toEqual({ onScreen: false, endIn: false, passed: false });
    const c = new ReadClock(2500);
    for (let t = 0; t <= 10_000; t += 250) {
      c.observe("a", placement(zero, zero, 0), t);
      expect(c.tick(t, true)).toEqual([]);
    }
  });
});

describe("landing", () => {
  const s = { firstShow: false, backToLatest: false, wasAtBottom: false, sentAtEnd: false };
  test("opening with unread lands on the line; otherwise followNewest decides", () => {
    expect(landing({ ...s, firstShow: true, hasUnreadLine: true })).toBe("line");
    expect(landing({ ...s, firstShow: true, hasUnreadLine: false })).toBe("end");
    // Already open: a new message never yanks them to the line.
    expect(landing({ ...s, wasAtBottom: true, hasUnreadLine: true })).toBe("end");
    expect(landing({ ...s, hasUnreadLine: true })).toBe("stay");
    expect(landing({ ...s, sentAtEnd: true, hasUnreadLine: true })).toBe("end");
  });
});

test("advanceRead: old state past the ahead limit drops the oldest as read", () => {
  const many = [agent(1), ...Array.from({ length: AHEAD_LIMIT + 3 }, (_, i) => agent(i + 2))];
  const ahead = many.slice(1).map((e) => e.id);
  const r = advanceRead(many, { cursor: null, ahead }, []);
  // 1 stays skipped, but the oldest of the rest fall off as read and take it along.
  expect(r).toEqual({ cursor: id(AHEAD_LIMIT + 4), ahead: [] });
});

describe("read only to the end", () => {
  // The list shows y 0..600 on screen.
  const list = { top: 0, bottom: 600 };
  // One tick of the page: where the entry is now, and whether the page is active.
  const step = (
    c: ReadClock,
    entry: { top: number; bottom: number },
    now: number,
    active = true,
  ) => {
    c.observe("m", placement(entry, list), now);
    return c.tick(now, active);
  };

  test("a short message fully on screen: the dwell alone reads it", () => {
    const c = new ReadClock(READ_DWELL_MS);
    const short = { top: 200, bottom: 280 };
    expect(step(c, short, 0)).toEqual([]);
    expect(step(c, short, READ_DWELL_MS - 250)).toEqual([]);
    expect(step(c, short, READ_DWELL_MS)).toEqual(["m"]);
  });

  test("a tall message read only at the top is never read", () => {
    const c = new ReadClock(READ_DWELL_MS);
    // 2000 px tall; its top and the first 600 px fill the list.
    const top = { top: 0, bottom: 2000 };
    for (let t = 0; t <= 60_000; t += 250) expect(step(c, top, t)).toEqual([]);
    // The middle only: still not read.
    const middle = { top: -700, bottom: 1300 };
    for (let t = 60_000; t <= 70_000; t += 250) expect(step(c, middle, t)).toEqual([]);
  });

  test("a tall message scrolled to its end is read after the dwell there", () => {
    const c = new ReadClock(READ_DWELL_MS);
    expect(step(c, { top: 0, bottom: 2000 }, 0)).toEqual([]);
    expect(step(c, { top: -1000, bottom: 1000 }, 5000)).toEqual([]);
    const end = { top: -1500, bottom: 500 };
    expect(step(c, end, 6000)).toEqual([]);
    expect(step(c, end, 6000 + READ_DWELL_MS - 250)).toEqual([]);
    expect(step(c, end, 6000 + READ_DWELL_MS)).toEqual(["m"]);
  });

  test("scrolled back up before the dwell ends: not read, the clock restarts", () => {
    const c = new ReadClock(READ_DWELL_MS);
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
    const c = new ReadClock(READ_DWELL_MS);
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

describe("continuous scrolling counts as reading", () => {
  const list = { top: 0, bottom: 600 };
  // A message of `h` px whose top is at `y`, moved up `speed` px per 250 ms tick.
  const scrollPast = (h: number, speed: number) => {
    const c = new ReadClock(READ_DWELL_MS);
    const read: number[] = [];
    for (let t = 0, y = 650; y + h > -400; t += 250, y -= speed) {
      c.observe("m", placement({ top: y, bottom: y + h }, list), t);
      if (c.tick(t, true).length) {
        read.push(t);
        break;
      } // A committed id leaves the unread set.
    }
    return read;
  };

  test("scrolling reads once only after the end is seen and the dwell is met", () => {
    expect(scrollPast(80, 30)).toHaveLength(1);
    expect(scrollPast(2000, 100)).toHaveLength(1);
    expect(scrollPast(80, 300)).toEqual([]);
    expect(scrollPast(2000, 900)).toEqual([]);
  });

  test("a jump that carries the end past without it ever showing: not read", () => {
    const c = new ReadClock(READ_DWELL_MS);
    // The top of a tall message for 10 s, then a jump far below it.
    for (let t = 0; t <= 10_000; t += 250) {
      c.observe("m", placement({ top: 0, bottom: 2000 }, list), t);
      expect(c.tick(t, true)).toEqual([]);
    }
    c.observe("m", placement({ top: -5000, bottom: -3000 }, list), 10_250);
    expect(c.tick(10_250, true)).toEqual([]);
  });

  test("scrolled back up so the end leaves through the bottom, then away: not read", () => {
    const c = new ReadClock(READ_DWELL_MS);
    c.observe("m", placement({ top: -1500, bottom: 500 }, list), 0);
    expect(c.tick(832, true)).toEqual([]);
    c.observe("m", placement({ top: -200, bottom: 1800 }, list), 1500);
    c.observe("m", placement({ top: 700, bottom: 2700 }, list), 2000);
    expect(c.tick(5000, true)).toEqual([]);
  });

  test("unfocused while scrolling past: not read", () => {
    const c = new ReadClock(READ_DWELL_MS);
    for (let t = 0, y = 650; y + 80 > -50; t += 250, y -= 30) {
      c.observe("m", placement({ top: y, bottom: y + 80 }, list), t);
      expect(c.tick(t, false)).toEqual([]);
    }
  });

  test("marking the scrolled-past message reads only that one", () => {
    const entries = [agent(1), agent(2), mine(3), agent(4), agent(5)];
    const r = advanceRead(entries, { cursor: null, ahead: [] }, [id(4)]);
    expect(unreadSummary(entries, r)).toEqual({ count: 3, firstId: id(1), firstTs: agent(1).ts });
  });
});

test("end touched, back up to the middle, then a jump past: not read (Neon nit)", () => {
  const list = { top: 0, bottom: 600 };
  const c = new ReadClock(READ_DWELL_MS);
  c.observe("m", placement({ top: -1500, bottom: 500 }, list), 0);
  c.observe("m", placement({ top: -500, bottom: 1500 }, list), 500);
  expect(c.tick(3000, true)).toEqual([]);
  c.observe("m", placement({ top: -5000, bottom: -3000 }, list), 3250);
  expect(c.tick(3250, true)).toEqual([]);
});

describe("readAll (B-095)", () => {
  test("moves the cursor to the newest entry and drops what was read ahead", () => {
    const entries = [agent(1), mine(2), agent(3), agent(4)];
    const r = readAll(entries, { cursor: id(1), ahead: [id(4)] });
    expect(r).toEqual({ cursor: id(4), ahead: [] });
    expect(unreadSummary(entries, r).count).toBe(0);
  });
  test("never moves the cursor back", () => {
    expect(readAll([agent(1)], { cursor: id(5), ahead: [id(7)] })).toEqual({
      cursor: id(5),
      ahead: [id(7)],
    });
    expect(readAll([], { cursor: null, ahead: [] })).toEqual({ cursor: null, ahead: [] });
  });
});

// B-208 (AGT-187): only live messages to the user count.
describe("agent-to-agent traffic never marks the chat unread", () => {
  test("20 agent-to-agent messages: count 0; one reply to the user: count 1", () => {
    const read = { cursor: null, ahead: [] };
    const traffic: PublicEntry[] = [];
    for (let i = 1; i <= 20; i++) {
      const n = i % 4;
      traffic.push(
        n === 0
          ? ({ ...agent(i), answers: "lead" } as PublicEntry)
          : n === 1
            ? ({
                id: id(i),
                ts: "",
                kind: "user",
                text: "Please check the build.",
                sender: {
                  kind: "agent",
                  slug: "lead",
                  exchange: { id: "x_1", asker: "lead", depth: 1, chain: ["lead", "s"] },
                },
              } as unknown as PublicEntry)
            : n === 2
              ? ({ ...task(i, "result"), returnedTo: "Lead" } as PublicEntry)
              : ({
                  id: id(i),
                  ts: "",
                  kind: "relay",
                  dir: "in",
                  text: "x",
                } as unknown as PublicEntry),
      );
    }
    expect(unreadSummary(traffic, read).count).toBe(0);
    expect(unreadSummary([...traffic, agent(21)], read).count).toBe(1);
  });
});

// B-210 (AGT-189), AGT-636: the sidebar and overview preview is the user's own newest
// message or the newest one meant for them.
test("B-210: after agent-to-agent traffic the preview shows the last message meant for the user", async () => {
  const { lastPublic } = await import("./ops.ts");
  const toUser = { ...agent(1), text: "Your list is ready." } as PublicEntry;
  const traffic = [
    { ...agent(2), text: "Added item 18 for money.", answers: { slug: "money" } },
    {
      id: id(3),
      ts: "",
      kind: "user",
      text: "Add item 19",
      sender: { kind: "agent", slug: "money" },
    },
    { ...task(4, "result"), returnedTo: "Money" },
    { id: id(5), ts: "", kind: "relay", dir: "in", peer: "money", text: "r in" },
    { id: id(6), ts: "", kind: "relay", dir: "out", peer: "money", text: "r out" },
  ] as PublicEntry[];
  expect(lastPublic([toUser, ...traffic])).toEqual({
    line: "Your list is ready.",
    at: toUser.ts,
    from: "agent",
  });
  // The user's own message is the newest one, and the row can say so.
  const own = { ...mine(7), text: "Thanks", ts: "2026-11-29T14:00:00.000Z" } as PublicEntry;
  const fromUser = { line: "Thanks", at: own.ts, from: "user" as const };
  expect(lastPublic([toUser, ...traffic, own])).toEqual(fromUser);
  const photo = { ...own, text: "", attachments: [{ name: "plan.png" }] } as PublicEntry;
  expect(lastPublic([toUser, photo])).toMatchObject({ line: "plan.png", from: "user" });
  expect(lastPublic(traffic, "the list")).toEqual({
    line: "Working on the list",
    at: null,
    from: null,
  });
  expect(lastPublic(traffic)).toEqual({ line: "", at: null, from: null });
  // Cards, status lines, notes, words for «nothing» and a settled line about a card are passed by.
  for (const e of [
    { ...task(8, "needs_you", "question"), text: "Which date?" },
    { ...task(8, "needs_you", "approval"), cardId: "int_1", text: "Your approval is needed: `ls`" },
    { ...task(8, "started"), text: "Started" },
    { ...agent(8), text: "Pick one", choice: { state: "open" } },
    { ...agent(8), text: "A note", audience: "internal" },
    { ...agent(8), text: "null" },
    { ...agent(8), text: "**null**" },
    { ...task(8, "result"), text: "`None`" },
    { ...task(8, "result"), text: "- *None*\n\n**n/a**" },
    { ...mine(8), text: "> null" },
    // The plugin's own progress line: marked, and as stored before the mark.
    { ...agent(8), text: "Ledger", progress: true },
    { ...agent(8), text: "Ledger · in progress\nInventory · in progress" },
    // A copy of what a routed message got in another thread.
    { ...task(8, "result"), text: "Done there.", link: { threadId: "thr_x", title: "X" } },
    { ...task(8, "failed"), text: "Not sent.", link: { threadId: "thr_x", title: "X" } },
    { ...agent(8), text: "A card waits.", aboutCard: ["int_1"], cardOutcome: "done" },
  ] as PublicEntry[])
    expect(lastPublic([own, e])).toEqual(fromUser);
  expect(
    lastPublic([own, { ...agent(8), text: "A card waits.", aboutCard: ["int_1"] } as PublicEntry]),
  ).toMatchObject({ line: "A card waits.", from: "agent" });
  for (const [text, line] of [
    ["None of the files is signed.", "None of the files is signed."],
    ["null\n\nThe list is ready.", "The list is ready."],
    ["Total: 42.\n\nInventory · in progress", "Total: 42."],
    ["Inventory · in progress\nLedger · in progress\n\nTotal: 42.", "Total: 42."],
  ] as const)
    expect(lastPublic([own, { ...agent(8), text } as PublicEntry]).line).toBe(line);
  const files = { ...own, text: "`null`", attachments: [{ name: "plan.png" }] } as PublicEntry;
  expect(lastPublic([toUser, files])).toMatchObject({ line: "plan.png", from: "user" });
  // A running work's title stands in only where there is no message at all.
  const progress = { ...agent(8), text: "Ledger", progress: true } as PublicEntry;
  expect(lastPublic([own, progress], "the ledger")).toEqual(fromUser);
  expect(lastPublic([progress], "the ledger").from).toBeNull();
  const oldPeerReply = { ...agent(9), text: "An answer for Money." } as PublicEntry;
  const peerAsk = { ...own, sender: { kind: "agent", slug: "money" } } as PublicEntry;
  expect(lastPublic([toUser, peerAsk, oldPeerReply]).line).toBe("Your list is ready.");
});

test("AGT-127: a closed work's «· closed» lands on its last message card, not on a question card", async () => {
  const { lastMessageCardOfTask } = await import("./unread.ts");
  const t = (id: string, event: string, extra: Record<string, unknown> = {}) =>
    ({ kind: "task", id, task: "t_work01", event, title: "W", ...extra }) as never;
  const entries = [
    t("c_1", "result"),
    t("c_2", "needs_you", { needsType: "question", cardId: "pint_card", askedBy: "worker" }),
  ];
  expect(lastMessageCardOfTask(entries).get("t_work01")).toBe("c_1");
});

// AGT-326: a worker's result for the user is the update the user waits for:
// it is the preview, it counts once, and reading it clears the count.
test("AGT-326: a result of the user's work becomes the preview and the unread count", async () => {
  const { lastPublic } = await import("./ops.ts");
  const started = { ...agent(1, "2026-12-03T10:11:13.000Z"), text: "Запустил…" } as PublicEntry;
  const done = {
    ...task(2, "result"),
    title: "Заголовок из запроса",
    text: "**Готово**.\n\nDETAILS:\nInternal result",
    ts: "2026-12-03T10:11:21.000Z",
  } as PublicEntry;
  expect(lastPublic([started, done])).toEqual({ line: "Готово.", at: done.ts, from: "agent" });
  const empty = { ...done, text: '[[silent]]\n::agents-vis{id="demo"}' } as PublicEntry;
  expect(lastPublic([started, done, empty])).toEqual({
    line: "Готово.",
    at: done.ts,
    from: "agent",
  });
  const read = { cursor: id(1), ahead: [] };
  expect(unreadSummary([started, done], read).count).toBe(1);
  const after = advanceRead([started, done], read, [done.id]);
  expect(unreadSummary([started, done], after).count).toBe(0);
});

describe("unread count summary", () => {
  test("agent replies count; the user's own messages do not; reading clears them", async () => {
    const { rt } = await fakeRuntime({});
    await rt.append("s", { kind: "agent", text: "One." });
    expect(summarize(rt, "s").lastLine).toBe("One.");
    await rt.append("s", { kind: "agent", text: "Two." });
    await rt.append("s", { kind: "agent", text: "Three." });
    expect(summarize(rt, "s")).toMatchObject({
      unread: true,
      unreadCount: 3,
      lastLine: "Three.",
      lastAt: rt.store.view("s").at(-1)?.ts,
    });
    const ids = rt.store.view("s").map((e) => e.id);
    await markRead(rt, "s", ids.slice(0, 2));
    expect(summarize(rt, "s")).toMatchObject({ unread: true, unreadCount: 1 });
    await markRead(rt, "s", ids);
    expect(summarize(rt, "s")).toMatchObject({ unread: false, unreadCount: 0 });
  });

  test("«Mark as read» clears every unread entry at once, including a gap (B-095)", async () => {
    const { rt } = await fakeRuntime({});
    await rt.append("s", { kind: "agent", text: "One." });
    await rt.append("s", { kind: "agent", text: "Two." });
    await rt.append("s", { kind: "agent", text: "Three." });
    const ids = rt.store.view("s").map((e) => e.id);
    await markRead(rt, "s", ids.slice(2));
    expect(summarize(rt, "s")).toMatchObject({ unread: true, unreadCount: 2 });
    await markAllRead(rt, "s");
    expect(summarize(rt, "s")).toMatchObject({ unread: false, unreadCount: 0 });
    expect(rt.store.require("s").agent.readAhead ?? []).toEqual([]);
    await rt.append("s", { kind: "agent", text: "Four." });
    expect(summarize(rt, "s")).toMatchObject({ unread: true, unreadCount: 1 });
  });

  test("«Mark as read» on an empty or read chat changes nothing", async () => {
    const { rt } = await fakeRuntime({});
    await markAllRead(rt, "s");
    expect(rt.store.require("s").agent.readCursor).toBe(null);
    await rt.append("s", { kind: "agent", text: "One." });
    await markAllRead(rt, "s");
    const cursor = rt.store.require("s").agent.readCursor;
    await markAllRead(rt, "s");
    expect(rt.store.require("s").agent.readCursor).toBe(cursor);
  });

  test("AGT-429: a peer result and the last owner reply have separate dates and unread effects", async () => {
    const { rt, store } = await fakeRuntime({});
    const summary = () => summarize(rt, "s");
    const work = {
      kind: "task",
      task: "t_work",
      title: "Check records",
      model: "",
      thread: null,
    } as const;
    const running = store.require("s").tasks.tasks;
    const replyAt = "2026-12-03T10:29:00.000Z";
    const completedAt = "2026-12-07T18:54:00.000Z";
    const newReplyAt = "2026-12-08T10:00:00.000Z";
    try {
      expect(summary()).toMatchObject({
        lastAt: null,
        lastWorkCompletedAt: null,
        unread: false,
        unreadCount: 0,
      });
      running.push({ ref: work.task, title: work.title, state: "running" } as Task);
      expect(summary()).toMatchObject({
        lastAt: null,
        lastWorkCompletedAt: null,
        lastLine: "Working on Check records",
      });
      setSystemTime(new Date(replyAt));
      await rt.append("s", { ...work, event: "result", returnedTo: "Lead", text: "First result" });
      expect(summary()).toMatchObject({
        lastAt: null,
        lastWorkCompletedAt: replyAt,
        lastLine: "Working on Check records",
        unreadCount: 0,
      });
      await rt.append("s", { kind: "agent", text: "My reply to you." });
      await markAllRead(rt, "s");
      setSystemTime(new Date(completedAt));
      await rt.append("s", { ...work, event: "review", returnedTo: "Lead", text: "Reviewed." });
      setSystemTime(new Date(newReplyAt));
      await rt.append("s", { ...work, event: "started", returnedTo: "Lead", text: "Starting" });
      await rt.append("s", {
        ...work,
        event: "failed",
        returnedTo: "Lead",
        text: "Could not start",
      });
      await rt.append("s", {
        ...work,
        event: "needs_you",
        returnedTo: "Lead",
        text: "Which date?",
      });
      await rt.append("s", {
        ...work,
        event: "result",
        returnedTo: "Lead",
        text: '[[silent]]\n::task{key="EX-42"}\n\nDETAILS:\nTechnical notes',
      });
      await rt.append("s", { kind: "agent", answers: "lead", text: "An answer for the lead." });
      await rt.append("s", {
        kind: "relay",
        dir: "in",
        peer: "lead",
        text: "Incoming result.",
        result: true,
        title: null,
        exchange: "fixture",
      });
      expect(summary()).toMatchObject({
        lastAt: replyAt,
        lastWorkCompletedAt: completedAt,
        lastLine: "My reply to you.",
        unreadCount: 0,
      });
      await rt.append("s", { kind: "agent", text: "A newer personal reply." });
      const updated = {
        lastAt: newReplyAt,
        lastWorkCompletedAt: completedAt,
        lastLine: "A newer personal reply.",
      };
      expect(summary()).toMatchObject({ ...updated, unreadCount: 1 });
      await markAllRead(rt, "s");
      expect(summary()).toMatchObject({ ...updated, unreadCount: 0 });
    } finally {
      setSystemTime();
    }
  });
});

test("visible ends have independent deadlines without polling", () => {
  const clock = new ReadClock();
  const end = { onScreen: true, endIn: true, passed: false };
  clock.observe("a", end, 0);
  clock.observe("b", end, 100);
  clock.observe("a", end, 832);
  expect(clock.nextDeadline()).toBe(833);
  expect(clock.tick(832, true)).toEqual([]);
  expect(clock.tick(833, true)).toEqual(["a"]);
  expect(clock.nextDeadline()).toBe(933);
  expect(clock.tick(933, true)).toEqual(["b"]);
  expect(clock.nextDeadline()).toBeNull();
  for (const t of [832, 833]) {
    clock.observe("m", end, 0);
    clock.observe("m", { onScreen: false, endIn: false, passed: true }, t);
    expect(clock.tick(t, true)).toEqual(t === 833 ? ["m"] : []);
  }
});
