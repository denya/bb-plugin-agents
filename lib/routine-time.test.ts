import { describe, expect, test } from "bun:test";
import {
  DAY,
  decideDue,
  HOUR,
  MINUTE,
  minGapMinutes,
  nextAfter,
  occurrencesAfter,
  parseAt,
  plannedPerDay,
  type RoutineTrigger,
} from "./routine-time.ts";

const T = (s: string) => Date.parse(s);
const madrid = (cron: string): RoutineTrigger => ({
  type: "cron",
  cron,
  timezone: "Europe/Madrid",
});

describe("next run", () => {
  test("cron follows the zone across the DST change", () => {
    // Sunday 9:00 Madrid is 08:00Z in winter, 07:00Z in summer.
    const t = madrid("0 9 * * 0");
    expect(new Date(nextAfter(t, T("2026-11-29T12:00:00Z")) as number).toISOString()).toBe(
      "2026-12-06T08:00:00.000Z",
    );
    expect(new Date(nextAfter(t, T("2026-03-24T12:00:00Z")) as number).toISOString()).toBe(
      "2026-03-29T07:00:00.000Z",
    );
    // Same expression, other zone: another instant.
    const ny: RoutineTrigger = { type: "cron", cron: "0 9 * * 0", timezone: "America/New_York" };
    expect(new Date(nextAfter(ny, T("2026-11-29T12:00:00Z")) as number).toISOString()).toBe(
      "2026-11-29T14:00:00.000Z",
    );
  });
  test("interval is anchored: 90 minutes over midnight, no drift", () => {
    const t: RoutineTrigger = {
      type: "interval",
      everyMinutes: 90,
      anchor: "2026-11-29T22:00:00Z",
    };
    const next = occurrencesAfter(t, T("2026-11-29T23:59:00Z"), 3).map((x) =>
      new Date(x).toISOString(),
    );
    expect(next).toEqual([
      "2026-11-30T01:00:00.000Z",
      "2026-11-30T02:30:00.000Z",
      "2026-11-30T04:00:00.000Z",
    ]);
    // Exactly on a slot: the next one, not the same.
    expect(nextAfter(t, T("2026-11-30T01:00:00Z"))).toBe(T("2026-11-30T02:30:00Z"));
  });
  test("one-shot: wall time read in the zone, past is spent", () => {
    expect(parseAt("2026-11-30T18:30", "Europe/Madrid")).toBe(T("2026-11-30T17:30:00Z"));
    expect(parseAt("2026-07-01T18:30", "Europe/Madrid")).toBe(T("2026-07-01T16:30:00Z"));
    expect(parseAt("2026-11-30T18:30:00+03:00", "Europe/Madrid")).toBe(T("2026-11-30T15:30:00Z"));
    expect(parseAt("tomorrow", "Europe/Madrid")).toBeNull();
    expect(parseAt("2027-02-30T09:00", "Europe/Madrid")).toBeNull();
    expect(parseAt("2026-11-30T25:00", "Europe/Madrid")).toBeNull();
    // A wall time the clock skips moves forward by the gap, east and west of UTC alike.
    expect(parseAt("2027-03-28T02:30", "Europe/Madrid")).toBe(T("2027-03-28T01:30:00Z")); // 03:30 CEST
    expect(parseAt("2027-03-14T02:30", "America/New_York")).toBe(T("2027-03-14T07:30:00Z")); // 03:30 EDT
    // Around the gap and in a fold nothing moves.
    expect(parseAt("2027-03-14T01:30", "America/New_York")).toBe(T("2027-03-14T06:30:00Z"));
    expect(parseAt("2027-03-14T03:30", "America/New_York")).toBe(T("2027-03-14T07:30:00Z"));
    expect(parseAt("2027-11-07T01:30", "America/New_York")).not.toBeNull();
    const once: RoutineTrigger = { type: "once", at: "2026-11-30T17:30:00.000Z" };
    expect(nextAfter(once, T("2026-11-30T17:00:00Z"))).toBe(T("2026-11-30T17:30:00Z"));
    expect(nextAfter(once, T("2026-11-30T18:00:00Z"))).toBeNull();
  });
});

describe("15-minute floor", () => {
  const now = T("2026-11-29T12:00:00Z");
  test("gaps measured over the next runs", () => {
    expect(minGapMinutes(madrid("*/5 * * * *"), now)).toBe(5);
    expect(minGapMinutes(madrid("*/15 * * * *"), now)).toBe(15);
    // 20 weeks from November cross the March change: that week is an hour shorter.
    expect(minGapMinutes(madrid("0 9 * * 0"), now)).toBe(7 * 24 * 60 - 60);
    expect(
      minGapMinutes({ type: "interval", everyMinutes: 240, anchor: "2026-11-29T00:00:00Z" }, now),
    ).toBe(240);
    expect(minGapMinutes({ type: "once", at: "2026-12-01T00:00:00Z" }, now)).toBe(
      Number.POSITIVE_INFINITY,
    );
  });
  test("planned runs a day: hourly 24, every 15 min 96, weekday-only 1", () => {
    expect(plannedPerDay(madrid("0 * * * *"), now)).toBe(24);
    expect(plannedPerDay(madrid("*/15 * * * *"), now)).toBe(96);
    expect(plannedPerDay(madrid("0 8 * * 1-5"), now)).toBe(1);
    expect(
      plannedPerDay({ type: "interval", everyMinutes: 240, anchor: "2026-11-29T00:00:00Z" }, now),
    ).toBe(6);
  });
});

describe("missed runs: once, if late by at most min(period/2, 24 h)", () => {
  test("weekly opened 2.5 h late still runs", () => {
    const t = madrid("0 9 * * 0");
    const slot = T("2026-12-06T08:00:00Z");
    const d = decideDue(t, slot, slot + 2.5 * HOUR);
    expect(d?.fire).toBe(slot);
    expect(d?.next).toBe(T("2026-12-13T08:00:00Z"));
  });
  test("daily 13 h late is missed, next run tomorrow", () => {
    const t = madrid("0 9 * * *");
    const slot = T("2026-12-01T08:00:00Z");
    const d = decideDue(t, slot, slot + 13 * HOUR);
    expect(d?.fire).toBeNull();
    expect(d?.missed).toBe(slot);
    expect(d?.next).toBe(T("2026-12-02T08:00:00Z"));
  });
  test("hourly after a weekend: one run of the latest slot, never a replay", () => {
    const t = madrid("0 * * * *");
    const stored = T("2026-12-05T10:00:00Z");
    const woken = T("2026-12-07T09:20:00Z");
    const d = decideDue(t, stored, woken);
    expect(d?.fire).toBe(T("2026-12-07T09:00:00Z"));
    expect(d?.next).toBe(T("2026-12-07T10:00:00Z"));
    const late = decideDue(t, stored, T("2026-12-07T09:40:00Z"));
    expect(late?.fire).toBeNull();
    expect(late?.missed).toBe(T("2026-12-07T09:00:00Z"));
  });
  test("after months asleep: one step to the latest slot", () => {
    const t = madrid("0 * * * *");
    const d = decideDue(t, T("2026-01-01T00:00:00Z"), T("2026-11-29T12:10:00Z"));
    expect(d?.fire).toBe(T("2026-11-29T12:00:00Z"));
    const iv: RoutineTrigger = {
      type: "interval",
      everyMinutes: 60,
      anchor: "2026-01-01T00:00:00Z",
    };
    expect(decideDue(iv, T("2026-01-01T01:00:00Z"), T("2026-11-29T12:10:00Z"))?.fire).toBe(
      T("2026-11-29T12:00:00Z"),
    );
  });
  test("interval: half its period", () => {
    const t: RoutineTrigger = {
      type: "interval",
      everyMinutes: 60,
      anchor: "2026-12-01T00:00:00Z",
    };
    expect(decideDue(t, T("2026-12-01T01:00:00Z"), T("2026-12-01T01:29:00Z"))?.fire).toBe(
      T("2026-12-01T01:00:00Z"),
    );
    expect(decideDue(t, T("2026-12-01T01:00:00Z"), T("2026-12-01T01:31:00Z"))?.fire).toBeNull();
  });
  test("one-shot: up to 24 h late, then missed and spent", () => {
    const t: RoutineTrigger = { type: "once", at: "2026-12-01T08:00:00.000Z" };
    const at = T("2026-12-01T08:00:00Z");
    expect(decideDue(t, at, at + 23 * HOUR)).toEqual({
      fire: at,
      missed: null,
      lateMs: 23 * HOUR,
      next: null,
    });
    expect(decideDue(t, at, at + DAY + MINUTE)?.missed).toBe(at);
    expect(decideDue(t, at, at - MINUTE)).toBeNull();
  });
});
