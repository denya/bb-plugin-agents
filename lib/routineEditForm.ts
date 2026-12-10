// AGT-492 (D-096): the Edit form of a routine row, without React, so the page
// and the tests share it. The form is filled from the row's view; Save sends
// only what differs from that fill. An untouched schedule is never sent, so
// the saved trigger, its anchor and the next run stay as they are.

/** The saved trigger as the form shows it; `once.at` is a wall time in the view's zone. */
export type ScheduleView =
  | { type: "cron"; cron: string; timezone: string }
  | { type: "interval"; everyMinutes: number }
  | { type: "once"; at: string }
  | { type: "hook" }
  | { type: "thread"; thread: string };

/** What the panel may send as a new schedule: clock kinds only. */
export type PanelWhen =
  | { type: "cron"; cron: string; timezone: string }
  | { type: "interval"; everyMinutes: number }
  | { type: "once"; at: string; timezone: string };

export interface PanelPatch {
  title?: string;
  brief?: string;
  when?: PanelWhen;
}

export type ClockKind = "cron" | "interval" | "once";

export interface EditForm {
  title: string;
  brief: string;
  kind: ScheduleView["type"];
  cron: string;
  timezone: string;
  every: string;
  at: string;
}

export type EditField = "title" | "brief" | "cron" | "every" | "at";

export const TITLE_MAX = 80;
export const BRIEF_MAX = 4000;
export const EVERY_MIN = 15;
export const EVERY_MAX = 31 * 24 * 60;

/** «2026-12-11T09:30» for an instant in a zone (the value of a datetime-local input). */
export function wallTime(ms: number, tz: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(ms));
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}T${get("hour")}:${get("minute")}`;
}

/** The form filled from a row. */
export function formFrom(v: {
  title: string;
  brief: string;
  zone: string;
  schedule: ScheduleView;
}): EditForm {
  const s = v.schedule;
  return {
    title: v.title,
    brief: v.brief,
    kind: s.type,
    cron: s.type === "cron" ? s.cron : "",
    timezone: s.type === "cron" ? s.timezone : v.zone,
    every: s.type === "interval" ? String(s.everyMinutes) : "",
    at: s.type === "once" ? s.at : "",
  };
}

/** Another clock kind starts empty, except the zone. */
export function switchKind(f: EditForm, kind: ClockKind, zone: string): EditForm {
  if (kind === f.kind) return f;
  return { ...f, kind, cron: "", every: "", at: "", timezone: zone };
}

export const isClock = (k: ScheduleView["type"]): k is ClockKind =>
  k === "cron" || k === "interval" || k === "once";

const squash = (s: string) => s.trim().split(/\s+/).join(" ");

function scheduleSame(a: EditForm, b: EditForm): boolean {
  if (a.kind !== b.kind) return false;
  switch (a.kind) {
    case "cron":
      return squash(a.cron) === squash(b.cron) && a.timezone.trim() === b.timezone.trim();
    case "interval":
      return a.every.trim() === b.every.trim();
    case "once":
      return a.at.trim() === b.at.trim();
    default:
      return true;
  }
}

/**
 * The fields to send and what is wrong, in words for the field. `patch` is
 * empty when nothing changed (Save stays off). `zone` is the view's zone: the
 * one a one-time routine's wall time is read in.
 */
export function editPatch(
  form: EditForm,
  start: EditForm,
  zone: string,
): { patch: PanelPatch; errors: Partial<Record<EditField, string>> } {
  const errors: Partial<Record<EditField, string>> = {};
  const patch: PanelPatch = {};
  const title = form.title.trim();
  if (!title) errors.title = "Give the routine a name.";
  else if (title.length > TITLE_MAX)
    errors.title = `The name is ${title.length} characters; the limit is ${TITLE_MAX}.`;
  else if (title !== start.title.trim()) patch.title = title;
  const brief = form.brief.trim();
  if (!brief) errors.brief = "The task cannot be empty.";
  else if (brief.length > BRIEF_MAX)
    errors.brief = `The task is ${brief.length} characters; the limit is ${BRIEF_MAX}.`;
  else if (brief !== start.brief.trim()) patch.brief = brief;
  if (isClock(form.kind) && !scheduleSame(form, start)) {
    if (form.kind === "cron") {
      const cron = squash(form.cron);
      if (cron.length < 9) errors.cron = "Write the cron expression, e.g. 0 9 * * 1-5.";
      else patch.when = { type: "cron", cron, timezone: form.timezone.trim() || zone };
    } else if (form.kind === "interval") {
      const raw = form.every.trim();
      const n = Number(raw);
      if (!/^\d+$/.test(raw) || n < EVERY_MIN)
        errors.every = `A whole number of minutes, ${EVERY_MIN} or more.`;
      else if (n > EVERY_MAX) errors.every = "At most 31 days (44640 minutes).";
      else patch.when = { type: "interval", everyMinutes: n };
    } else {
      const at = form.at.trim();
      if (!at) errors.at = "Pick a date and time.";
      else patch.when = { type: "once", at, timezone: zone };
    }
  }
  return { patch, errors };
}

export const patchEmpty = (p: PanelPatch) =>
  p.title === undefined && p.brief === undefined && p.when === undefined;
