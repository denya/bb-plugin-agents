// Pure time and limit logic of routines. Every
// function takes `now` (ms) so tests are deterministic; nothing here reads the
// clock, the store or BB.

import { CronExpressionParser } from "cron-parser";

export type RoutineTrigger =
  | { type: "cron"; cron: string; timezone: string }
  /** An instant (ISO, UTC). */
  | { type: "once"; at: string }
  /** anchor + k·period: no drift. */
  | { type: "interval"; everyMinutes: number; anchor: string }
  /** Fired only from outside: `bb agents routine fire`. */
  | { type: "hook" }
  /** Fired when one named thread bound to the agent fails. */
  | { type: "thread"; threadId: string; on: "failed" };

/** A trigger with no calendar: it never comes due on the clock. */
export const isEventTrigger = (
  t: RoutineTrigger,
): t is Extract<RoutineTrigger, { type: "hook" | "thread" }> =>
  t.type === "hook" || t.type === "thread";

/** Planned daily runs of an event trigger at save: unknown, counted as one. */
export const EVENT_PLANNED_PER_DAY = 1;

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;
/** Hard floor between two runs of one routine. */
export const MIN_GAP_MINUTES = 15;
/** Below this a save needs the user's yes. */
export const CONFIRM_BELOW_MINUTES = 60;
/** How many future cron times the floor is checked on at save. */
const FLOOR_SAMPLES = 20;

export function serverTimezone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

export function validTimezone(tz: string): boolean {
  if (!tz || tz.length > 64) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** Offset of `tz` from UTC at instant `ms`, in ms (Madrid in winter: +3 600 000). */
export function tzOffsetMs(ms: number, tz: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(new Date(ms));
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
  const asUtc = Date.UTC(
    get("year"),
    get("month") - 1,
    get("day"),
    get("hour"),
    get("minute"),
    get("second"),
  );
  return asUtc - Math.floor(ms / 1000) * 1000;
}

const WALL = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/;

/**
 * An ISO time to an instant. With an offset or Z it is taken as is; a wall
 * time ("2026-11-30T18:30") is read in `tz`. A wall time that does not exist
 * (spring forward) moves forward by the gap. Returns null when unreadable.
 */
export function parseAt(at: string, tz: string): number | null {
  const s = at.trim();
  const m = WALL.exec(s);
  if (!m) {
    if (!/[zZ]$|[+-]\d{2}:?\d{2}$/.test(s)) return null;
    const ms = Date.parse(s);
    return Number.isFinite(ms) ? ms : null;
  }
  const [, y, mo, d, h, mi, se] = m;
  const guess = Date.UTC(
    Number(y),
    Number(mo) - 1,
    Number(d),
    Number(h),
    Number(mi),
    Number(se ?? 0),
  );
  if (!Number.isFinite(guess)) return null;
  // Date.UTC rolls 30 February over into March; a date that does not exist is unreadable.
  const back = new Date(guess);
  if (back.getUTCMonth() !== Number(mo) - 1 || back.getUTCDate() !== Number(d)) return null;
  if (Number(h) > 23 || Number(mi) > 59 || Number(se ?? 0) > 59) return null;
  const first = guess - tzOffsetMs(guess, tz);
  const second = guess - tzOffsetMs(first, tz);
  const shows = (ms: number) => ms + tzOffsetMs(ms, tz) === guess;
  if (shows(second)) return second;
  if (shows(first)) return first;
  // A wall time the clock skips (spring forward) moves forward by the gap, east or west of UTC.
  return guess - Math.min(tzOffsetMs(first, tz), tzOffsetMs(second, tz));
}

/** Five plain fields only: no seconds, no @aliases, no year. */
export function cronProblem(cron: string, tz: string, now: number): string | null {
  const fields = cron.trim().split(/\s+/);
  if (fields.length !== 5)
    return "A cron expression needs exactly five fields (minute hour day month weekday).";
  if (!validTimezone(tz)) return `Unknown time zone "${tz}".`;
  try {
    CronExpressionParser.parse(cron, { tz, currentDate: new Date(now) }).next();
    return null;
  } catch (err) {
    return `Invalid cron expression: ${err instanceof Error ? err.message : String(err)}`;
  }
}

function cronAfter(
  t: Extract<RoutineTrigger, { type: "cron" }>,
  after: number,
  n: number,
): number[] {
  const it = CronExpressionParser.parse(t.cron, { tz: t.timezone, currentDate: new Date(after) });
  const out: number[] = [];
  while (out.length < n) {
    try {
      const v = it.next().getTime();
      if (v <= after) continue;
      out.push(v);
    } catch {
      break;
    }
  }
  return out;
}

/** The next `n` run times strictly after `after`. */
export function occurrencesAfter(t: RoutineTrigger, after: number, n: number): number[] {
  if (n <= 0) return [];
  switch (t.type) {
    case "hook":
    case "thread":
      return [];
    case "cron":
      return cronAfter(t, after, n);
    case "once": {
      const at = Date.parse(t.at);
      return Number.isFinite(at) && at > after ? [at] : [];
    }
    case "interval": {
      const p = t.everyMinutes * MINUTE;
      const anchor = Date.parse(t.anchor);
      if (!(p > 0) || !Number.isFinite(anchor)) return [];
      const k = after < anchor ? 0 : Math.floor((after - anchor) / p) + 1;
      return Array.from({ length: n }, (_, i) => anchor + (k + i) * p);
    }
  }
}

export function nextAfter(t: RoutineTrigger, after: number): number | null {
  return occurrencesAfter(t, after, 1)[0] ?? null;
}

/** Smallest gap between consecutive runs over the next samples (Infinity for once). */
export function minGapMinutes(t: RoutineTrigger, now: number, samples = FLOOR_SAMPLES): number {
  if (t.type === "once" || isEventTrigger(t)) return Number.POSITIVE_INFINITY;
  if (t.type === "interval") return t.everyMinutes;
  const times = occurrencesAfter(t, now, samples + 1);
  let min = Number.POSITIVE_INFINITY;
  for (let i = 1; i < times.length; i++)
    min = Math.min(min, ((times[i] as number) - (times[i - 1] as number)) / MINUTE);
  return min;
}

/** Most runs in any 24 h window over the next week: what a save is budgeted at. */
export function plannedPerDay(t: RoutineTrigger, now: number): number {
  if (isEventTrigger(t)) return EVENT_PLANNED_PER_DAY;
  if (t.type === "once") {
    const at = Date.parse(t.at);
    return Number.isFinite(at) && at > now ? 1 : 0;
  }
  if (t.type === "interval") return Math.ceil((24 * 60) / t.everyMinutes);
  const times = occurrencesAfter(t, now, 7 * 96 + 1).filter((x) => x <= now + 7 * DAY);
  let best = 0;
  let lo = 0;
  for (let hi = 0; hi < times.length; hi++) {
    while ((times[hi] as number) - (times[lo] as number) >= DAY) lo++;
    best = Math.max(best, hi - lo + 1);
  }
  return best;
}

/** The last run time at or before `now`, in one step (no walk over missed slots). */
export function latestAtOrBefore(t: RoutineTrigger, now: number): number | null {
  switch (t.type) {
    case "hook":
    case "thread":
      return null;
    case "once": {
      const at = Date.parse(t.at);
      return Number.isFinite(at) && at <= now ? at : null;
    }
    case "interval": {
      const p = t.everyMinutes * MINUTE;
      const anchor = Date.parse(t.anchor);
      if (!(p > 0) || !Number.isFinite(anchor) || now < anchor) return null;
      return anchor + Math.floor((now - anchor) / p) * p;
    }
    case "cron":
      try {
        return CronExpressionParser.parse(t.cron, {
          tz: t.timezone,
          currentDate: new Date(now + 1000),
        })
          .prev()
          .getTime();
      } catch {
        return null;
      }
  }
}

export interface DueDecision {
  /** The occurrence to run now, or null. */
  fire: number | null;
  /** The latest occurrence that is too late to run, or null. */
  missed: number | null;
  /** Lateness of the chosen or missed occurrence, ms. */
  lateMs: number;
  /** The next run time after now (null: a one-shot that is spent). */
  next: number | null;
}

/**
 * What the sweep does with a routine whose nextRunAt has come (missed runs):
 * run once if the latest eligible occurrence is late by at
 * most min(period / 2, 24 h); otherwise skip it as missed. Never a replay of
 * several. The next run is the first occurrence after now.
 */
export function decideDue(t: RoutineTrigger, nextRunAt: number, now: number): DueDecision | null {
  if (nextRunAt > now || isEventTrigger(t)) return null;
  const latest = Math.max(nextRunAt, latestAtOrBefore(t, now) ?? nextRunAt);
  const after = t.type === "once" ? null : nextAfter(t, latest);
  const period =
    t.type === "once"
      ? Number.POSITIVE_INFINITY
      : t.type === "interval"
        ? t.everyMinutes * MINUTE
        : after === null
          ? Number.POSITIVE_INFINITY
          : after - latest;
  const window = Math.min(period / 2, DAY);
  const lateMs = now - latest;
  const next = t.type === "once" ? null : nextAfter(t, now);
  return lateMs <= window
    ? { fire: latest, missed: null, lateMs, next }
    : { fire: null, missed: latest, lateMs, next };
}

/** Charges in the rolling 24 h window before now. */
export function chargesInDay(charges: ReadonlyArray<{ at: string }>, now: number): number {
  return charges.filter((c) => {
    const at = Date.parse(c.at);
    return at > now - DAY && at <= now;
  }).length;
}

/** "Sun 06.12 09:00" in a zone. */
export function fmtLocal(ms: number, tz: string): string {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: tz,
    weekday: "short",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(ms));
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  return `${get("weekday")} ${get("year")}-${get("month")}-${get("day")} ${get("hour")}:${get("minute")}`;
}

/** The state block's clock line: "2026-11-29 16:40, Sunday (Europe/Madrid)". */
export function nowLine(now: number, tz: string): string {
  const day = new Intl.DateTimeFormat("en-GB", { timeZone: tz, weekday: "long" }).format(
    new Date(now),
  );
  return `${fmtLocal(now, tz).slice(4)}, ${day} (${tz})`;
}
