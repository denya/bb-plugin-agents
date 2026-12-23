// The agent's Routines screen: what the page
// shows of routines.json, in plain words, and the four buttons. Times are
// formatted here, in the routine's zone, so the page never guesses one.
//
// Queue rule as in routines.ts: panelRoutineDo takes the agent's queue itself.

import { listForAgent } from "./bindings.ts";
import { cronWords, everyWords } from "./cronWords.ts";
import { newRoutineId } from "./ids.ts";
import { CHAT_LABELS } from "./language.ts";
import { loadProbes, type ProbeView, probeLine, probeRuns24h, probeView } from "./probes.ts";
import {
  chargesInDay,
  DAY,
  fmtLocal,
  isEventTrigger,
  MIN_GAP_MINUTES,
  MINUTE,
  minGapMinutes,
  nextAfter,
  type RoutineTrigger,
} from "./routine-time.ts";
import { type PanelPatch, type ScheduleView, wallTime } from "./routineEditForm.ts";
import {
  allRunsLimit,
  blockedReason,
  changeRoutine,
  EVENT_GAP_MINUTES,
  type FireCode,
  fireRoutine,
  openQuestion,
  storeFromPanel,
  triggerOf,
  unapproved,
  usesThreadSend,
} from "./routines.ts";
import type { Runtime } from "./runtime.ts";
import { errMessage, isLive } from "./runtime.ts";
import type { Avatar, Routine, RoutineRun, RoutineRunStatus } from "./types.ts";

// ----- words (pure) --------------------------------------------------------------

export { cronWords, everyWords };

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
export function outcomeWords(status: RoutineRunStatus, note: string | null): string {
  const why = note?.trim() ? `: ${note.trim()}` : "";
  switch (status) {
    case "reserved":
      return "starting";
    case "running":
      return "running now";
    case "reported":
      return note === "stopped" ? "stopped" : "result in chat";
    case "quiet":
      return CHAT_LABELS.quiet;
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
  /** AGT-606: the sections and threads its runs may send into, and the outcome rule; only when set. */
  sendSections?: NonNullable<Routine["sendSections"]>;
  threadSendTargets?: string[];
  requireEventOutcomes?: true;
  /** AGT-360: the probe block (sources, state, last activity, gap), from probes.json only. */
  probeInfo?: ProbeView | null;
  /** AGT-492: the saved trigger, to fill the Edit form. */
  schedule: ScheduleView;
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

/** AGT-492: the saved trigger as the Edit form shows it. */
export function scheduleOf(
  t: RoutineTrigger,
  zone: string,
  threadTitle?: string | null,
): ScheduleView {
  switch (t.type) {
    case "cron":
      return { type: "cron", cron: t.cron, timezone: t.timezone };
    case "interval":
      return { type: "interval", everyMinutes: t.everyMinutes };
    case "once":
      return { type: "once", at: wallTime(Date.parse(t.at), zone) };
    case "hook":
      return { type: "hook" };
    case "thread":
      return { type: "thread", thread: threadTitle?.trim() || t.threadId };
  }
}

/** AGT-606: the routine's send rules, only those that are set. */
function sendRulesOf(
  r: Routine,
): Pick<RoutineView, "sendSections" | "threadSendTargets" | "requireEventOutcomes"> {
  return {
    ...(r.sendSections?.length ? { sendSections: r.sendSections } : {}),
    ...(r.threadSendTargets?.length ? { threadSendTargets: r.threadSendTargets } : {}),
    ...(r.requireEventOutcomes ? { requireEventOutcomes: true } : {}),
  };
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
  const all = rt.store
    .slugs()
    .reduce((n, s) => n + chargesInDay(rt.store.get(s)?.routines.charges ?? [], now), 0);
  const runView = (x: RoutineRun, tz: string): RoutineRunView => ({
    id: x.id,
    at: x.firedAt,
    when: whenWords(Date.parse(x.firedAt), tz, now),
    cause: CAUSE_WORDS[x.cause],
    status: x.status,
    outcome: outcomeWords(x.status, x.note),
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
        ...sendRulesOf(r),
        probeInfo: probeView(rt, slug, r.id, now),
        schedule: scheduleOf(r.trigger, zone, title),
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

// ----- AGT-492: Save in the Edit form --------------------------------------------

export type PanelSaveResult =
  | { ok: true; next: string[]; timezone: string; changed: string[] }
  | { ok: false; code: "missing" | "archived" | "invalid"; text: string };

/**
 * routines.save (D-096): the user's own Save in a routine row. Only the fields
 * the form changed arrive; with a new schedule the label is written here from
 * the trigger, so it never goes stale. Refusals (floor, budget, a past time, a
 * cron the parser rejects) come back as data, word for word. Takes the agent's
 * queue.
 */
export async function panelRoutineSave(
  rt: Runtime,
  slug: string,
  args: { id: string } & PanelPatch,
  now = Date.now(),
): Promise<PanelSaveResult> {
  return rt.store.run(slug, async (): Promise<PanelSaveResult> => {
    const record = rt.store.require(slug);
    if (record.agent.archivedAt)
      return { ok: false, code: "archived", text: "The agent is archived." };
    const r = record.routines.routines.find((x) => x.id === args.id);
    if (!r) return { ok: false, code: "missing", text: "This routine no longer exists." };
    const zone = rt.clockZone();
    let label: string | undefined;
    if (args.when) {
      const t = triggerOf(args.when, zone, now);
      if (typeof t === "string") return { ok: false, code: "invalid", text: t };
      // A one-time routine's label names its date, not «tomorrow», which goes stale.
      const tz = (args.when.type === "once" && args.when.timezone.trim()) || zone;
      label =
        t.type === "once"
          ? `once ${fmtLocal(Date.parse(t.at), tz)} ${tz}`
          : triggerWords(t, zone, now);
    }
    try {
      const out = await storeFromPanel(
        rt,
        slug,
        {
          id: r.id,
          ...(args.title !== undefined ? { title: args.title } : {}),
          ...(args.brief !== undefined ? { brief: args.brief } : {}),
          ...(args.when ? { when: args.when, label } : {}),
        },
        now,
      );
      if (!("id" in out)) return { ok: false, code: "invalid", text: out.preview };
      return {
        ok: true,
        next: out.next,
        timezone: out.timezone,
        changed: "changed" in out ? (out.changed ?? []) : [],
      };
    } catch (err) {
      return { ok: false, code: "invalid", text: errMessage(err) };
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
  /** AGT-606: as in RoutineView; the click approves them, so the block shows them. */
  sendSections?: NonNullable<Routine["sendSections"]>;
  threadSendTargets?: string[];
  requireEventOutcomes?: true;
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
          ...sendRulesOf(r),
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
    // AGT-606: the right to send into sections stays with the agent whose chat the owner gave it in.
    const found = list[i];
    if (found && usesThreadSend(found)) return "sends" as const;
    const [taken] = list.splice(i, 1);
    await rt.store.saveRoutines(from);
    await rt.store.appendLog(from, `routine «${taken?.title}» moved to ${to}`);
    return taken ?? null;
  });
  if (!r) return { ok: false, text: "This routine no longer exists." };
  if (r === "sends")
    return {
      ok: false,
      text: `This routine may send into sections, and that right does not move to another agent. Ask «${dst.agent.name}» in its chat to create the routine.`,
    };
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
