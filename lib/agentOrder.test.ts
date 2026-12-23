import { describe, expect, test } from "bun:test";
import { lastSaidLabel, lastWhen, listOrderOf, previewText, sortAgents } from "./agentOrder.ts";

const iso = (...a: [number, number, number, number?, number?]) =>
  new Date(a[0], a[1], a[2], a[3] ?? 0, a[4] ?? 0).toISOString();

const now = new Date(2026, 10, 30, 12, 40);

describe("lastWhen", () => {
  test("today: hours and minutes", () => {
    expect(lastWhen(iso(2026, 10, 30, 9, 5), now, "en-GB")?.short).toBe("09:05");
    expect(lastWhen(iso(2026, 10, 30, 0, 1), now, "en-GB")?.short).toBe("00:01");
    // AGT-121: a 12-hour locale reads as the chat and the stacks do.
    expect(lastWhen(iso(2026, 10, 30, 21, 5), now, "en-US")?.short).toBe("9:05 PM");
  });
  test("yesterday by calendar day, in English", () => {
    expect(lastWhen(iso(2026, 10, 29, 23, 59), now)?.short).toBe("yesterday");
    expect(lastWhen(iso(2026, 10, 29, 0, 1), now)?.short).toBe("yesterday");
    // 13 hours ago, but still yesterday at 00:10
    const early = new Date(2026, 10, 30, 0, 10);
    expect(lastWhen(iso(2026, 10, 29, 11, 0), early)?.short).toBe("yesterday");
  });
  test("earlier this year: day.month", () => {
    expect(lastWhen(iso(2026, 10, 28, 18, 0), now)?.short).toBe("28.11");
    expect(lastWhen(iso(2026, 0, 3), now)?.short).toBe("03.01");
  });
  test("another year: day.month.yy", () => {
    expect(lastWhen(iso(2025, 11, 31), now)?.short).toBe("31.12.25");
  });
  test("full date and time for the hover", () => {
    const full = lastWhen(iso(2026, 10, 28, 18, 7), now)?.full ?? "";
    expect(full).toContain("November");
    expect(full).toContain("28");
    expect(full).toContain("2026");
    expect(full).toMatch(/6:07|18:07/);
  });
  test("no label for an empty chat or a bad date", () => {
    expect(lastWhen(null, now)).toBeNull();
    expect(lastWhen("nope", now)).toBeNull();
  });
  test("labels stay short enough for a phone row", () => {
    for (const d of [iso(2026, 10, 30, 12), iso(2026, 10, 29), iso(2026, 4, 1), iso(2024, 1, 2)])
      expect((lastWhen(d, now)?.short ?? "").length).toBeLessThanOrEqual(9);
  });
  test("AGT-528: compact label uses yest. for yesterday and matches short otherwise", () => {
    expect(lastWhen(iso(2026, 10, 30, 9, 5), now, "en-GB")?.compact).toBe("09:05");
    expect(lastWhen(iso(2026, 10, 30, 21, 5), now, "en-US")?.compact).toBe("9:05 PM");
    expect(lastWhen(iso(2026, 10, 29, 23, 59), now)?.compact).toBe("yest.");
    expect(lastWhen(iso(2026, 10, 29, 23, 59), now)?.short).toBe("yesterday");
    expect(lastWhen(iso(2026, 10, 28, 18, 0), now)?.compact).toBe("28.11");
    expect(lastWhen(iso(2025, 11, 31), now)?.compact).toBe("31.12.25");
  });
});

describe("sortAgents", () => {
  const a = { slug: "a", order: 0, unread: false, lastAt: iso(2026, 10, 28) };
  const b = { slug: "b", order: 1, unread: false, lastAt: iso(2026, 10, 30, 10) };
  const c = { slug: "c", order: 2, unread: true, lastAt: iso(2026, 10, 27) };
  const d = { slug: "d", order: 3, unread: false, lastAt: null };
  const e = { slug: "e", order: 4, unread: false, lastAt: iso(2026, 10, 28) };
  const list = [e, d, c, b, a];
  const slugs = (xs: Array<{ slug: string }>) => xs.map((x) => x.slug).join("");

  test("manual: the user's order", () => {
    expect(slugs(sortAgents(list, "manual"))).toBe("abcde");
  });
  test("recent: unread first, then newest, empty chats last, ties by manual order", () => {
    expect(slugs(sortAgents(list, "recent"))).toBe("cbaed");
  });
  test("sorting never changes the input or the manual order", () => {
    const before = JSON.stringify(list);
    sortAgents(list, "recent");
    expect(JSON.stringify(list)).toBe(before);
    expect(slugs(sortAgents(sortAgents(list, "recent"), "manual"))).toBe("abcde");
  });
  test("unknown setting values fall back to manual", () => {
    expect(listOrderOf("recent")).toBe("recent");
    expect(listOrderOf("latest")).toBe("manual");
    expect(listOrderOf(undefined)).toBe("manual");
  });
});

test("AGT-637: the preview says when the words are the user's own", () => {
  const row = { lastLine: "Buy milk", role: "Keeps the list" };
  expect(previewText({ ...row, previewFrom: "user" })).toBe("You: Buy milk");
  expect(previewText({ ...row, previewFrom: "agent" })).toBe("Buy milk");
  expect(previewText(row)).toBe("Buy milk");
  expect(previewText({ ...row, previewFrom: null })).toBe("Buy milk");
  expect(previewText({ ...row, lastLine: "", previewFrom: "user" })).toBe("Keeps the list");
  // The time beside it is named the same way.
  expect(lastSaidLabel("user")).toEqual({ short: "You · ", full: "Your last message" });
  expect(lastSaidLabel("agent")).toEqual({ short: "Reply · ", full: "Last reply to you" });
  for (const from of [null, undefined])
    expect(lastSaidLabel(from)).toEqual({ short: "", full: "Last message" });
});
