// The agent's Routines screen: what the page
// shows of routines.json, in plain words, and the four buttons. Times are
// formatted here, in the routine's zone, so the page never guesses one.
//
// Queue rule as in routines.ts: panelRoutineDo takes the agent's queue itself.

import { listForAgent } from "./bindings.ts";
import { newRoutineId } from "./ids.ts";
import { chatLabels } from "./language.ts";
import { loadProbes, type ProbeView, probeLine, probeRuns24h, probeView } from "./probes.ts";
import {
  chargesInDay,
  DAY,
  isEventTrigger,
  MIN_GAP_MINUTES,
  MINUTE,
  minGapMinutes,
  nextAfter,
  type RoutineTrigger,
} from "./routine-time.ts";
import {
  allRunsLimit,
  blockedReason,
  changeRoutine,
  EVENT_GAP_MINUTES,
  type FireCode,
  fireRoutine,
  openQuestion,
  unapproved,
} from "./routines.ts";
import type { Runtime } from "./runtime.ts";
import { errMessage, isLive } from "./runtime.ts";
import type { Avatar, Routine, RoutineRun, RoutineRunStatus } from "./types.ts";

// ----- words (pure) --------------------------------------------------------------

const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const DAY_ALIASES: Record<string, number> = {
  sun: 0,
  mon: 1,
  tue: 2,
  wed: 3,
  thu: 4,
  fri: 5,
  sat: 6,
};

const pad = (n: number) => String(n).padStart(2, "0");

/** The days of a cron day-of-week field, or null when it is not a plain list. */
function cronDays(field: string): Set<number> | null {
  if (field === "*" || field === "?") return new Set([0, 1, 2, 3, 4, 5, 6]);
  const out = new Set<number>();
  const one = (s: string): number | null => {
    const low = s.toLowerCase();
    if (low in DAY_ALIASES) return DAY_ALIASES[low] as number;
    if (!/^\d$/.test(s)) return null;
    const n = Number(s);
    return n === 7 ? 0 : n <= 6 ? n : null;
  };
  for (const part of field.split(",")) {
    const range = part.split("-");
    if (range.length === 1) {
      const n = one(part);
      if (n === null) return null;
      out.add(n);
    } else if (range.length === 2) {
      const a = one(range[0] as string);
      // "5-7" means Fri..Sun: 7 is Sunday at the end of a range.
      const bRaw = range[1] as string;
      const b = bRaw === "7" ? 7 : one(bRaw);
      if (a === null || b === null || b < a) return null;
      for (let d = a; d <= b; d++) out.add(d % 7);
    } else return null;
  }
  return out;
}

function daysWords(days: Set<number>): string {
  const list = [...days].sort((a, b) => a - b);
  const key = list.join(",");
  if (key === "0,1,2,3,4,5,6") return "every day";
  if (key === "1,2,3,4,5") return "every weekday";
  if (key === "0,6") return "every Saturday and Sunday";
  if (list.length === 1) return `every ${DAY_NAMES[list[0] as number]}`;
  // Monday first, as people say it.
  const ordered = [...list.filter((d) => d !== 0), ...list.filter((d) => d === 0)];
  return `every ${ordered.map((d) => (DAY_NAMES[d] as string).slice(0, 3)).join(", ")}`;
}

/** A five-field cron in words ("every weekday 9:00"), or null for shapes it does not know. */
export function cronWords(cron: string): string | null {
  const f = cron.trim().split(/\s+/);
  if (f.length !== 5) return null;
  const [mi, h, dom, mon, dow] = f as [string, string, string, string, string];
  const restAny = dom === "*" && mon === "*" && dow === "*";
  const step = (s: string) => /^\*\/(\d+)$/.exec(s)?.[1];
  const num = (s: string, max: number) => /^\d+$/.test(s) && Number(s) <= max;
  if (step(mi) && h === "*" && restAny) return `every ${step(mi)} minutes`;
  if (num(mi, 59) && h === "*" && restAny)
    return Number(mi) === 0 ? "every hour" : `every hour at :${pad(Number(mi))}`;
  if (num(mi, 59) && step(h) && restAny)
    return `every ${step(h)} hours${Number(mi) ? ` at :${pad(Number(mi))}` : ""}`;
  if (!num(mi, 59) || mon !== "*") return null;
  const hours = h.split(",");
  if (!hours.every((x) => num(x, 23))) return null;
  const times = hours.map((x) => `${Number(x)}:${pad(Number(mi))}`).join(", ");
  if (dom === "*") {
    const days = cronDays(dow);
    return days ? `${daysWords(days)} ${times}` : null;
  }
  if (num(dom, 31) && Number(dom) >= 1 && dow === "*")
    return `on day ${Number(dom)} of every month ${times}`;
  return null;
}

/** Y-M-D of an instant in a zone, as a UTC midnight (for counting days). */
function localDay(ms: number, tz: string): number {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(ms));
  return Date.parse(`${parts}T00:00:00Z`);
}

/** "today 18:30", "tomorrow 9:00", "yesterday 7:05", "Mon 7 Dec 9:00", "Fri 1 Jan 2027 9:00". */
export function whenWords(ms: number, tz: string, now: number): string {
  const time = new Intl.DateTimeFormat("en-GB", {
    timeZone: tz,
    hour: "numeric",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(new Date(ms));
  const days = Math.round((localDay(ms, tz) - localDay(now, tz)) / DAY);
  if (days === 0) return `today ${time}`;
  if (days === 1) return `tomorrow ${time}`;
  if (days === -1) return `yesterday ${time}`;
  const sameYear =
    new Date(localDay(ms, tz)).getUTCFullYear() === new Date(localDay(now, tz)).getUTCFullYear();
  const date = new Intl.DateTimeFormat("en-GB", {
    timeZone: tz,
    weekday: "short",
    day: "numeric",
    month: "short",
    ...(sameYear ? {} : { year: "numeric" }),
  }).format(new Date(ms));
  return `${date.replace(",", "")} ${time}`;
}

/** "every 15 minutes", "every 4 hours", "every 2 days", "every 1 h 30 min". */
export function everyWords(minutes: number): string {
  if (minutes % (24 * 60) === 0) {
    const d = minutes / (24 * 60);
    return d === 1 ? "every day" : `every ${d} days`;
  }
  if (minutes % 60 === 0) {
    const h = minutes / 60;
    return h === 1 ? "every hour" : `every ${h} hours`;
  }
  if (minutes < 60) return `every ${minutes} minutes`;
  return `every ${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

/** How a routine starts, in words, with its zone where a clock time is shown. */
export function triggerWords(
  t: RoutineTrigger,
  zone: string,
  now: number,
  threadTitle?: string | null,
): string {
  switch (t.type) {
    case "cron":
      return `${cronWords(t.cron) ?? `on the schedule “${t.cron}”`} ${t.timezone}`;
    case "once":
      return `once ${whenWords(Date.parse(t.at), zone, now)} ${zone}`;
    case "interval":
      return everyWords(t.everyMinutes);
    case "hook":
      return "when fired from the command line";
    case "thread":
      return `when the thread «${threadTitle?.trim() || t.threadId}» fails`;
  }
}

export const CAUSE_WORDS: Record<RoutineRun["cause"], string> = {
  schedule: "on schedule",
  "catch-up": "on schedule, late",
  manual: "asked in chat",
  cli: "from the command line",
  thread: "the thread failed",
  panel: "Run now",
  probe: "new messages",
};

/** A run's outcome in words; the note is added where it says why. */
export function outcomeWords(
  status: RoutineRunStatus,
  note: string | null,
  language = "English",
): string {
  const why = note?.trim() ? `: ${note.trim()}` : "";
  switch (status) {
    case "reserved":
      return "starting";
    case "running":
      return "running now";
    case "reported":
      return note === "stopped" ? "stopped" : "result in chat";
    case "quiet":
      return chatLabels(language).quiet;
    case "failed":
      return `failed${why}`;
    case "skipped":
      return `skipped${why}`;
    case "missed":
      return `did not run: the computer was asleep or BB was closed${note?.trim() ? ` (${note.trim()})` : ""}`;
  }
}

// ----- the view ---------------------------------------------------------------------

export type RoutineState = "active" | "paused" | "blocked" | "done";

export interface RoutineRunView {
  id: string;
  at: string;
  when: string;
  cause: string;
  status: RoutineRunStatus;
  outcome: string;
  /** The chat entry of the run's card ("Show in chat"); null when there is none. */
  anchor: string | null;
}

export interface RoutineView {
  id: string;
  title: string;
  /** The schedule in the user's words, as the agent saved it. */
  label: string;
  trigger: string;
  /** The zone of next and last times: the routine's own (cron) or the default. */
  zone: string;
  kind: RoutineTrigger["type"];
  state: RoutineState;
  /** Why it is not active, in words; null when active. */
  why: string | null;
  next: { at: string; when: string } | null;
  running: boolean;
  /** An earlier run's question waits: scheduled runs skip until it is answered (B-052). */
  waitingAnswer: boolean;
  last: RoutineRunView | null;
  /** Newest first, at most five. */
  recent: RoutineRunView[];
  runs24h: number;
  /** false: added from the command line and never turned on; Turn on is the approval. */
  approved: boolean;
  /** What a run does, so the user sees what they turn on. */
  brief: string;
  /** Its probe in one line (chats checked without a model, probe runs in 24 h); null without one. */
  probe: string | null;
  /** AGT-445: each probe event may open a visible BB case thread. */
  caseThreads: boolean;
  /** AGT-360: the probe block (sources, state, last activity, gap), from probes.json only. */
  probeInfo?: ProbeView | null;
}

export interface RoutinesView {
  zone: string;
  now: string;
  agent: { used: number; limit: number };
  all: { used: number; limit: number };
  routines: RoutineView[];
}

function stateOf(r: Routine): { state: RoutineState; why: string | null } {
  switch (r.paused) {
    case null:
      return { state: "active", why: null };
    case "user":
      return unapproved(r)
        ? {
            state: "paused",
            why: "New, not started yet. Read what it does, then Turn on: that is your approval.",
          }
        : { state: "paused", why: "Paused" };
    case "failures":
      return { state: "paused", why: "Paused after 3 failed runs in a row" };
    case "expired":
      return { state: "done", why: "Done: it was a one-time routine" };
    case "blocked":
      return { state: "blocked", why: `Blocked${r.pausedNote ? `: ${r.pausedNote}` : ""}` };
  }
}

const CARD_EVENTS = new Set(["result", "review", "failed", "needs_you", "stopped"]);

/** Task ref → the chat entry of its card: the result card, else the newest one. */
function cardsByTask(rt: Runtime, slug: string): Map<string, string> {
  const result = new Map<string, string>();
  const any = new Map<string, string>();
  for (const e of rt.store.view(slug)) {
    if (e.kind !== "task") continue;
    any.set(e.task, e.id);
    if (CARD_EVENTS.has(e.event)) result.set(e.task, e.id);
  }
  for (const [k, v] of any) if (!result.has(k)) result.set(k, v);
  return result;
}

async function threadTitles(rt: Runtime, slug: string, routines: Routine[]) {
  const out = new Map<string, string>();
  if (!routines.some((r) => r.trigger.type === "thread")) return out;
  try {
    const { threads } = await listForAgent(rt, slug);
    for (const t of threads) out.set(t.threadId, t.title);
  } catch (err) {
    rt.bb.log.warn(`routines view: thread titles: ${errMessage(err)}`);
  }
  return out;
}

/** routines.list: everything the Routines screen shows. */
export async function routinesView(
  rt: Runtime,
  slug: string,
  now = Date.now(),
): Promise<RoutinesView> {
  const record = rt.store.require(slug);
  const file = record.routines;
  const zone = rt.clockZone();
  const titles = await threadTitles(rt, slug, file.routines);
  await loadProbes(rt, slug).catch((err) =>
    rt.bb.log.warn(`routines view: probes: ${errMessage(err)}`),
  );
  const cards = cardsByTask(rt, slug);
  const language = rt.chatLanguage(slug);
  const all = rt.store
    .slugs()
    .reduce((n, s) => n + chargesInDay(rt.store.get(s)?.routines.charges ?? [], now), 0);
  const runView = (x: RoutineRun, tz: string): RoutineRunView => ({
    id: x.id,
    at: x.firedAt,
    when: whenWords(Date.parse(x.firedAt), tz, now),
    cause: CAUSE_WORDS[x.cause],
    status: x.status,
    outcome: outcomeWords(x.status, x.note, language),
    anchor: x.task && x.status !== "quiet" ? (cards.get(x.task) ?? null) : null,
  });
  return {
    zone,
    now: new Date(now).toISOString(),
    agent: { used: chargesInDay(file.charges, now), limit: rt.settings.routineRunsPerAgentDay },
    all: { used: all, limit: allRunsLimit(rt) },
    routines: file.routines.map((r) => {
      const tz = r.trigger.type === "cron" ? r.trigger.timezone : zone;
      const runs = file.runs.filter((x) => x.routine === r.id).reverse();
      const recent = runs.slice(0, 5).map((x) => runView(x, tz));
      const { state, why } = stateOf(r);
      const title = r.trigger.type === "thread" ? titles.get(r.trigger.threadId) : null;
      return {
        id: r.id,
        title: r.title,
        label: r.label,
        trigger: triggerWords(r.trigger, zone, now, title),
        zone: tz,
        kind: r.trigger.type,
        state,
        why,
        next:
          r.nextRunAt && r.paused === null
            ? { at: r.nextRunAt, when: whenWords(Date.parse(r.nextRunAt), tz, now) }
            : null,
        running: record.tasks.tasks.some(
          (t) => t.routine?.id === r.id && (t.state === "queued" || isLive(t)),
        ),
        waitingAnswer: openQuestion(rt, slug, r.id, now),
        last: recent[0] ?? null,
        recent,
        // Clock runs and probe-started runs alike: the user counts runs, not budgets.
        runs24h:
          file.charges.filter((c) => c.routine === r.id && Date.parse(c.at) > now - DAY).length +
          probeRuns24h(rt, slug, r.id, now),
        approved: !unapproved(r),
        brief: r.action.brief.slice(0, 4000),
        probe: probeLine(rt, slug, r.id, now),
        caseThreads: !!r.action.caseThreads,
        probeInfo: probeView(rt, slug, r.id, now),
      };
    }),
  };
}

// ----- the buttons --------------------------------------------------------------------

export type PanelAction = "pause" | "resume" | "delete" | "run";

export type PanelDoResult =
  | { ok: true; state: string; note: string | null }
  | { ok: false; code: FireCode | "expired" | "still-blocked" | "failed"; text: string };

/** Why "Run now" did not start, in words the user reads on the screen. */
function refusalText(
  rt: Runtime,
  r: Routine,
  code: FireCode,
  note: string | null,
  now: number,
): string {
  switch (code) {
    case "paused":
      return r.paused === "expired"
        ? "This one-time routine has already run. Ask the agent in chat for a new time."
        : r.paused === "failures"
          ? "It is paused after 3 failed runs. Resume it first, then run it."
          : "It is paused. Resume it first, then run it.";
    case "too-soon": {
      const gap = isEventTrigger(r.trigger) ? EVENT_GAP_MINUTES : MIN_GAP_MINUTES;
      const last = r.lastStartAt ? Date.parse(r.lastStartAt) : now;
      const tz = r.trigger.type === "cron" ? r.trigger.timezone : rt.clockZone();
      const ago = Math.max(0, Math.round((now - last) / MINUTE));
      return `Too soon: it last ran ${ago === 0 ? "less than a minute" : `${ago} min`} ago and may run at most once every ${gap} minutes. Next possible: ${whenWords(last + gap * MINUTE, tz, now)}.`;
    }
    case "budget":
      return `Daily limit reached. ${note ?? ""} Wait for the 24-hour window, or raise the limit in the plugin settings.`.replace(
        /\s+/g,
        " ",
      );
    case "busy":
      return "The previous run is still going. Wait for its result.";
    case "waiting":
      return "An earlier run asked you a question. Answer or dismiss it first.";
    case "blocked":
      return `Blocked: ${note ?? "its saved scope is no longer valid"}. Ask the agent in chat to save it again.`;
    case "archived":
      return "The agent is archived.";
    case "missing":
      return "This routine no longer exists.";
    case "duplicate":
      return "That run already happened.";
    case "start-failed":
      return `Could not start: ${note ?? "unknown error"}.`;
  }
}

/**
 * routines.do: the buttons of the Routines screen. The user presses them themselves,
 * so no turn check; Run now takes the CLI's path through fireRoutine (pause,
 * floor, budgets, open run, scope and binding check, slot cap). Refusals come
 * back as data, in words. Takes the agent's queue.
 */
export async function panelRoutineDo(
  rt: Runtime,
  slug: string,
  args: { id: string; action: PanelAction },
  now = Date.now(),
): Promise<PanelDoResult> {
  return rt.store.run(slug, async (): Promise<PanelDoResult> => {
    const r = rt.store.require(slug).routines.routines.find((x) => x.id === args.id);
    if (!r) return { ok: false, code: "missing", text: "This routine no longer exists." };
    if (args.action === "run") {
      const res = await fireRoutine(rt, slug, r.id, { cause: "panel", scheduledFor: null, now });
      if (res.status === "started")
        return { ok: true, state: "started", note: "Started. The result will come to the chat." };
      if (res.status === "queued")
        return {
          ok: true,
          state: "queued",
          note: "Queued: it starts when a worker slot is free.",
        };
      const code = res.code ?? "start-failed";
      return { ok: false, code, text: refusalText(rt, r, code, res.note, now) };
    }
    if (args.action === "resume") {
      if (
        r.paused === "expired" ||
        (!isEventTrigger(r.trigger) && nextAfter(r.trigger, now) === null)
      )
        return {
          ok: false,
          code: "expired",
          text: "Its time has passed. Ask the agent in chat for a new time.",
        };
      const still = blockedReason(rt, slug, r);
      if (still)
        return {
          ok: false,
          code: "still-blocked",
          text: `Still blocked: ${still}. Fix that (for a thread: bind it again in Settings), or ask the agent in chat to save the routine again.`,
        };
    }
    try {
      const out = await changeRoutine(rt, slug, { id: r.id, action: args.action }, now);
      // The tool's notes name commands and ids; the row already says how it starts.
      const note = args.action === "resume" ? null : out.note;
      return { ok: true, state: String(out.state), note: typeof note === "string" ? note : null };
    } catch (err) {
      return { ok: false, code: "failed", text: errMessage(err) };
    }
  });
}

// ----- B-171: routines never turned on, in one block ------------------------

export interface PendingRoutine {
  slug: string;
  agent: string;
  id: string;
  title: string;
  label: string;
  /** Runs more often than once an hour. */
  frequent: boolean;
}

/**
 * Live agents' routines added from the command line and never turned on; with
 * a slug, only that agent's (B-185: an agent's tab shows its own routines only).
 */
export function pendingApprovals(rt: Runtime, only?: string): PendingRoutine[] {
  const out: PendingRoutine[] = [];
  for (const slug of rt.store.slugs()) {
    if (only && slug !== only) continue;
    const rec = rt.store.get(slug);
    if (!rec || rec.agent.archivedAt || rec.agent.deletedAt) continue;
    for (const r of rec.routines.routines)
      if (unapproved(r))
        out.push({
          slug,
          agent: rec.agent.name,
          id: r.id,
          title: r.title,
          label: r.label,
          frequent: minGapMinutes(r.trigger, Date.now()) < 60,
        });
  }
  return out;
}

/**
 * «Turn on selected»: each routine through the panel's own resume (the user's
 * click is the approval), with its budget check; a row that does not fit stays
 * off and says why.
 */
export async function turnOnMany(
  rt: Runtime,
  items: ReadonlyArray<{ slug: string; id: string }>,
  now = Date.now(),
): Promise<Array<{ slug: string; id: string; ok: boolean; text: string }>> {
  const out: Array<{ slug: string; id: string; ok: boolean; text: string }> = [];
  for (const it of items) {
    if (!rt.store.get(it.slug)) {
      out.push({ ...it, ok: false, text: "No such agent." });
      continue;
    }
    try {
      const r = await rt.store.run(it.slug, () =>
        changeRoutine(rt, it.slug, { id: it.id, action: "resume", by: "panel" }, now),
      );
      out.push({ ...it, ok: true, text: String(r.next ?? r.note ?? "on") });
    } catch (err) {
      out.push({ ...it, ok: false, text: err instanceof Error ? err.message : String(err) });
    }
  }
  return out;
}

// ----- B-185: every agent's routines in one place ------------------------------

export interface RoutineGroup {
  slug: string;
  name: string;
  /** The agent is archived: its routines do not run («No live agent»). */
  archived: boolean;
  avatar: Avatar | null;
  routines: RoutineView[];
}

/** Every agent's routines, grouped by agent: archived agents first, then live by name. */
export async function allRoutines(
  rt: Runtime,
  now = Date.now(),
): Promise<{ zone: string; all: { used: number; limit: number }; groups: RoutineGroup[] }> {
  const groups: RoutineGroup[] = [];
  let all = { used: 0, limit: 0 };
  for (const slug of rt.store.slugs()) {
    const rec = rt.store.get(slug);
    if (!rec || rec.agent.deletedAt || !rec.routines.routines.length) continue;
    const v = await routinesView(rt, slug, now);
    all = v.all;
    groups.push({
      slug,
      name: rec.agent.name,
      archived: !!rec.agent.archivedAt,
      avatar: rec.agent.avatar ?? null,
      routines: v.routines,
    });
  }
  groups.sort((a, b) => Number(b.archived) - Number(a.archived) || a.name.localeCompare(b.name));
  return { zone: rt.clockZone(), all, groups };
}

/** For an agent's tab footer: how many routines other live agents have, and how many wait. */
export function otherRoutineCounts(rt: Runtime, slug: string): { others: number; waiting: number } {
  let others = 0;
  let waiting = 0;
  for (const s of rt.store.slugs()) {
    if (s === slug) continue;
    const rec = rt.store.get(s);
    if (!rec || rec.agent.archivedAt || rec.agent.deletedAt) continue;
    others += rec.routines.routines.length;
    waiting += rec.routines.routines.filter(unapproved).length;
  }
  return { others, waiting };
}

/**
 * «Move to agent…» for a routine of an archived agent: saved under the new
 * agent paused and unapproved, so turning it on is a fresh approval.
 */
export async function moveRoutine(
  rt: Runtime,
  from: string,
  id: string,
  to: string,
): Promise<{ ok: boolean; text: string }> {
  const src = rt.store.get(from);
  const dst = rt.store.get(to);
  if (!src || !dst) return { ok: false, text: "No such agent." };
  if (dst.agent.archivedAt || dst.agent.deletedAt)
    return { ok: false, text: `«${dst.agent.name}» is archived.` };
  if (from === to) return { ok: false, text: "It is already there." };
  const r = await rt.store.run(from, async () => {
    const list = rt.store.require(from).routines.routines;
    const i = list.findIndex((x) => x.id === id);
    if (i < 0) return null;
    const [taken] = list.splice(i, 1);
    await rt.store.saveRoutines(from);
    await rt.store.appendLog(from, `routine «${taken?.title}» moved to ${to}`);
    return taken ?? null;
  });
  if (!r) return { ok: false, text: "This routine no longer exists." };
  await rt.store.run(to, async () => {
    const file = rt.store.require(to).routines;
    const ids = new Set(file.routines.map((x) => x.id));
    let newId = r.id;
    while (ids.has(newId)) newId = newRoutineId();
    const at = new Date().toISOString();
    file.routines.push({
      ...r,
      id: newId,
      paused: "user",
      pausedNote: null,
      approvedAt: null,
      pendingEdit: null,
      createdEntryId: null,
      nextRunAt: null,
      lastStartAt: null,
      failures: 0,
      updatedAt: at,
    });
    await rt.store.saveRoutines(to);
    await rt.store.appendLog(
      to,
      `routine «${r.title}» moved here from ${from}, paused; waits for the user to turn it on`,
    );
  });
  rt.signal(from, "routines");
  rt.signal(to, "routines");
  return { ok: true, text: `Moved to «${dst.agent.name}», off until you turn it on.` };
}
