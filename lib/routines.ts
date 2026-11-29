// Routines: procedures an agent runs on its own clock (automations design
// §3–§9, step 1 of the plan). Every trigger goes through fireRoutine(); a run
// is an ordinary worker task with the agent's context and no approvals. The
// pure time and limit logic lives in routine-time.ts.
//
// Queue rule (as in exchange.ts): no function here that runs inside
// store.run(x) calls store.run(y). The sweep takes the agents one by one.

import { resolve } from "node:path";
import { turnEntry } from "./exchange.ts";
import { newRoutineId, newRunId, newTaskRef, sha256 } from "./ids.ts";
import { renderNotes } from "./notes.ts";
import {
  CONFIRM_BELOW_MINUTES,
  chargesInDay,
  cronProblem,
  DAY,
  decideDue,
  fmtLocal,
  MIN_GAP_MINUTES,
  MINUTE,
  minGapMinutes,
  nextAfter,
  occurrencesAfter,
  parseAt,
  plannedPerDay,
  type RoutineTrigger,
  serverTimezone,
  validTimezone,
} from "./routine-time.ts";
import type { Runtime } from "./runtime.ts";
import { errMessage, expandPath, isLive } from "./runtime.ts";
import { scrub } from "./scrub.ts";
import { cut, fence, renderBindings } from "./seed.ts";
import { archiveCheck, detectLanguage, resolveModel, workDirName } from "./tasks.ts";
import {
  LIMITS,
  type Routine,
  type RoutineAction,
  type RoutineRun,
  type Task,
  type TaskKind,
} from "./types.ts";

export const ROUTINE_TITLE_PREFIX = "⏰ ";
const MAX_BRIEF = 4000;
/** Per tick: at most one due routine per agent and three in all (design §6). */
const SWEEP_PER_AGENT = 1;
const SWEEP_TOTAL = 3;
/** A run reserved this long ago with no task did not start (crash between the two writes). */
const RESERVE_TIMEOUT = 2 * MINUTE;
/** The clock ticks every 20 s: a scheduled run may start this much under the floor. */
const TICK_TOLERANCE = MINUTE;

const iso = (ms: number) => new Date(ms).toISOString();

/** Zone for a routine without its own: the plugin setting, else the server's. */
export function routineZone(rt: Runtime): string {
  const z = rt.settings.routineTimezone?.trim();
  return z && validTimezone(z) ? z : serverTimezone();
}

/** Routine runs may hold at most this many of the agent's worker slots (design §8). */
export const routineCap = (maxWorkers: number): number => Math.max(1, maxWorkers - 1);

export function scopeHashOf(r: Pick<Routine, "trigger" | "action" | "authorised">): string {
  return sha256(JSON.stringify([r.trigger, r.action, r.authorised])).slice(0, 16);
}

/** A turn of the user's own message (not a wake, an agent's ask or another thread). */
export function userTurn(rt: Runtime, slug: string): boolean {
  return turnEntry(rt, slug)?.sender.kind === "user";
}

/** The routine task whose wake is the running turn, if any. */
export function routineWakeTask(rt: Runtime, slug: string): Task | null {
  const id = rt.store.require(slug).agent.frontDesk.turnEntryId ?? "";
  const ref = /^wake:(t_[a-z0-9]{6}):/.exec(id)?.[1];
  const task = ref ? rt.store.task(slug, ref) : undefined;
  return task?.routine ? task : null;
}

/** Refusals in the wake turn of a routine run (design §9.4). */
export function routineRefusal(
  rt: Runtime,
  slug: string,
  tool: string,
  args: Record<string, unknown>,
): string | null {
  const t = routineWakeTask(rt, slug);
  if (!t?.routine) return null;
  const why = "This turn reports a scheduled routine run, not a message from the user";
  switch (tool) {
    case "agents_task_start":
      if (Array.isArray(args.authorised) && args.authorised.length)
        return `${why}: it cannot authorise outside actions. Draft them and ask the user.`;
      if (args.provider || args.model || args.reasoning)
        return `${why}: only the user picks the model. Start the work without provider, model or reasoning.`;
      if (args.wake === true) return `${why}: work started from here cannot wake you again.`;
      return null;
    case "agents_task_tell":
    case "agents_task_stop":
    case "agents_task_close": {
      const other = rt.store.task(slug, String(args.ref ?? ""));
      return other?.routine?.id === t.routine.id
        ? null
        : `${why}: only this routine's own work can be changed.`;
    }
    case "agents_thread_send":
    case "agents_route_forget":
      return `${why}: nothing goes into the user's own threads from here.`;
    case "agents_routine_save":
      return `${why}: routines are created and changed only in the user's own message.`;
    case "agents_routine_do":
      return args.action === "pause"
        ? null
        : `${why}: from here a routine can only be paused; the rest needs the user's message.`;
    case "agents_remember":
      return args.target === "note" ? `${why}: a standing rule needs the user's message.` : null;
    default:
      return null;
  }
}

// ----- budgets ---------------------------------------------------------------

function agentRuns(rt: Runtime, slug: string, now: number): number {
  return chargesInDay(rt.store.require(slug).routines.charges, now);
}

function allRuns(rt: Runtime, now: number): number {
  return rt.store.slugs().reduce((n, s) => n + agentRuns(rt, s, now), 0);
}

function plannedFor(rt: Runtime, slug: string, now: number, except: string | null): number {
  return rt.store
    .require(slug)
    .routines.routines.filter((r) => r.paused === null && r.id !== except)
    .reduce((n, r) => n + plannedPerDay(r.trigger, now), 0);
}

// ----- save ------------------------------------------------------------------

export type When =
  | { type: "cron"; cron: string; timezone?: string | undefined }
  | {
      type: "once";
      at?: string | undefined;
      inMinutes?: number | undefined;
      timezone?: string | undefined;
    }
  | { type: "interval"; everyMinutes: number };

export interface SaveArgs {
  id?: string | undefined;
  title: string;
  label: string;
  when: When;
  brief: string;
  kind?: TaskKind | undefined;
  where?: RoutineAction["where"] | undefined;
  provider?: string | undefined;
  model?: string | undefined;
  reasoning?: string | undefined;
  report?: RoutineAction["report"] | undefined;
  wake?: boolean | undefined;
  confirmed?: boolean | undefined;
}

/** The trigger for `when`, or a refusal sentence. */
export function triggerOf(when: When, zone: string, now: number): RoutineTrigger | string {
  switch (when.type) {
    case "cron": {
      const tz = when.timezone?.trim() || zone;
      const problem = cronProblem(when.cron, tz);
      if (problem) return problem;
      return { type: "cron", cron: when.cron.trim().split(/\s+/).join(" "), timezone: tz };
    }
    case "once": {
      const tz = when.timezone?.trim() || zone;
      if (!validTimezone(tz)) return `Unknown time zone "${tz}".`;
      const hasAt = typeof when.at === "string" && when.at.trim() !== "";
      const hasIn = typeof when.inMinutes === "number";
      if (hasAt === hasIn) return "A one-time routine needs either `at` or `inMinutes`.";
      const at = hasIn
        ? now + Math.round(when.inMinutes as number) * MINUTE
        : parseAt(when.at as string, tz);
      if (at === null) return `Cannot read the time "${when.at}". Use 2026-11-30T18:30.`;
      if (at <= now + 30_000) return "That time has already passed.";
      if (at > now + 366 * DAY) return "A one-time routine can be at most a year ahead.";
      return { type: "once", at: iso(at) };
    }
    case "interval": {
      const every = Math.round(when.everyMinutes);
      if (!(every >= 1) || every > 31 * 24 * 60)
        return "An interval is between 15 minutes and 31 days.";
      return { type: "interval", everyMinutes: every, anchor: iso(now) };
    }
  }
}

/** Synchronous on purpose: fireRoutine calls it with no await before the budget charge. */
function readPathAllowed(rt: Runtime, slug: string, path: string): string | null {
  // resolve() folds "..": "<bound>/../.ssh" is not inside "<bound>".
  const want = resolve(expandPath(path));
  const bound = rt.store
    .require(slug)
    .agent.bindings.map((b) => b.path)
    .filter((p): p is string => !!p)
    .map((p) => resolve(expandPath(p)));
  if (!bound.some((b) => want === b || want.startsWith(`${b}/`)))
    return "A routine may read only folders bound to this agent.";
  return null;
}

export type SaveResult =
  | {
      id: string;
      state: "on";
      label: string;
      timezone: string;
      next: string[];
      note?: string;
    }
  | { needsConfirmation: true; preview: string };

/** agents_routine_save. Inside the agent queue. */
export async function saveRoutine(
  rt: Runtime,
  slug: string,
  args: SaveArgs,
  now = Date.now(),
): Promise<SaveResult> {
  if (!userTurn(rt, slug))
    throw new Error("Only the user can create or change a routine, in his own message.");
  const record = rt.store.require(slug);
  if (record.agent.archivedAt) throw new Error("This agent is archived.");
  const file = record.routines;
  const existing = args.id ? file.routines.find((r) => r.id === args.id) : undefined;
  if (args.id && !existing) throw new Error("No such routine. Call agents_routines for the list.");
  if (!existing && file.routines.length >= rt.settings.routinesPerAgent)
    throw new Error(
      `This agent has ${file.routines.length} routines, the limit is ${rt.settings.routinesPerAgent}. Delete one first.`,
    );
  const title = scrub(args.title.trim()).slice(0, 80);
  const brief = args.brief.trim();
  if (!title) throw new Error("A routine needs a title.");
  if (!brief) throw new Error("A routine needs a brief: what the run should do.");
  if (brief.length > MAX_BRIEF) throw new Error(`A brief holds at most ${MAX_BRIEF} characters.`);
  const zone = routineZone(rt);
  const trigger = triggerOf(args.when, zone, now);
  if (typeof trigger === "string") throw new Error(trigger);
  const gap = minGapMinutes(trigger, now);
  if (gap < MIN_GAP_MINUTES)
    throw new Error(
      `Runs would be ${Math.round(gap)} minutes apart; routines run at most every ${MIN_GAP_MINUTES} minutes.`,
    );
  const next = occurrencesAfter(trigger, now, 3);
  if (next.length === 0) throw new Error("That schedule never runs.");
  const where = args.where ?? { mode: "scratch" as const };
  if (where.mode === "read") {
    const refusal = readPathAllowed(rt, slug, where.path);
    if (refusal) throw new Error(refusal);
  }
  const kind = args.kind ?? "text";
  if (kind === "code" || kind === "image")
    throw new Error("A routine reads and drafts; it cannot run code or image work.");
  if (args.provider || args.model) {
    const choice = await resolveModel(rt, {
      kind,
      provider: args.provider,
      model: args.model,
      where: { mode: "scratch" },
    });
    if ("error" in choice) throw new Error(choice.error);
  }
  // Budgets at save (design §8): the planned daily runs must fit both.
  const perDay = plannedPerDay(trigger, now);
  const agentPlanned = plannedFor(rt, slug, now, existing?.id ?? null) + perDay;
  const allPlanned =
    rt.store
      .slugs()
      .filter((s) => s !== slug)
      .reduce((n, s) => n + plannedFor(rt, s, now, null), 0) + agentPlanned;
  if (agentPlanned > rt.settings.routineRunsPerAgentDay)
    throw new Error(
      `This would plan ${agentPlanned} runs a day for this agent; the budget is ${rt.settings.routineRunsPerAgentDay}. Run it less often, or the user raises routineRunsPerAgentDay.`,
    );
  if (allPlanned > rt.settings.routineRunsPerDay)
    throw new Error(
      `This would plan ${allPlanned} runs a day across all agents; the budget is ${rt.settings.routineRunsPerDay}. Run it less often, or the user raises routineRunsPerDay.`,
    );
  const tz = trigger.type === "cron" ? trigger.timezone : zone;
  const nextText = next.map((t) => fmtLocal(t, tz));
  if (gap < CONFIRM_BELOW_MINUTES && args.confirmed !== true)
    return {
      needsConfirmation: true,
      preview: `«${title}» would run every ${Math.round(gap)} minutes or so (up to ${perDay} runs a day), next ${nextText.join(", ")} (${tz}). Ask the user; call again with confirmed: true only after his yes.`,
    };
  const action: RoutineAction = {
    kind: "work",
    brief,
    taskKind: kind,
    where,
    ...(args.provider ? { provider: args.provider } : {}),
    ...(args.model ? { model: args.model } : {}),
    ...(args.reasoning ? { reasoning: args.reasoning } : {}),
    report: args.report ?? "when-something",
    wake: args.wake ?? true,
  };
  const at = iso(now);
  const label = scrub(args.label.trim()).slice(0, 120);
  let r: Routine;
  if (existing) {
    const changed =
      JSON.stringify([existing.trigger, existing.action]) !== JSON.stringify([trigger, action]);
    existing.title = title;
    existing.label = label;
    existing.trigger = trigger;
    existing.action = action;
    existing.authorised = [];
    if (changed) existing.rev += 1;
    existing.paused = null;
    existing.pausedNote = null;
    existing.failures = 0;
    existing.scopeHash = scopeHashOf(existing);
    existing.nextRunAt = iso(next[0] as number);
    existing.updatedAt = at;
    r = existing;
  } else {
    r = {
      id: newRoutineIdUnique(rt, slug),
      title,
      label,
      trigger,
      action,
      authorised: [],
      paused: null,
      pausedNote: null,
      rev: 1,
      scopeHash: "",
      nextRunAt: iso(next[0] as number),
      lastStartAt: null,
      failures: 0,
      createdAt: at,
      updatedAt: at,
      createdEntryId: record.agent.frontDesk.turnEntryId,
    };
    r.scopeHash = scopeHashOf(r);
    file.routines.push(r);
  }
  await rt.store.saveRoutines(slug);
  await rt.store.appendLog(
    slug,
    `routine ${existing ? "changed" : "created"} «${r.title}» (${r.label}); next ${nextText[0]} (${tz})`,
  );
  rt.signal(slug, "routines");
  return { id: r.id, state: "on", label: r.label, timezone: tz, next: nextText };
}

function newRoutineIdUnique(rt: Runtime, slug: string): string {
  const ids = new Set(rt.store.require(slug).routines.routines.map((r) => r.id));
  for (;;) {
    const id = newRoutineId();
    if (!ids.has(id)) return id;
  }
}

// ----- list and do -----------------------------------------------------------

function stateOf(r: Routine): string {
  if (r.paused === null) return "on";
  const why =
    r.paused === "user"
      ? "paused by the user"
      : r.paused === "failures"
        ? "paused after 3 failed runs"
        : r.paused === "expired"
          ? "done (one-time)"
          : `blocked${r.pausedNote ? `: ${r.pausedNote}` : ""}`;
  return why;
}

/** agents_routines. */
export function listRoutines(rt: Runtime, slug: string, now = Date.now()): string {
  const file = rt.store.require(slug).routines;
  const zone = routineZone(rt);
  const lines = [
    `Now: ${fmtLocal(now, zone)} (${zone})`,
    `Runs in the last 24 h: this agent ${agentRuns(rt, slug, now)} of ${rt.settings.routineRunsPerAgentDay}, all agents ${allRuns(rt, now)} of ${rt.settings.routineRunsPerDay}.`,
  ];
  if (file.routines.length === 0) lines.push("No routines.");
  for (const r of file.routines) {
    const tz = r.trigger.type === "cron" ? r.trigger.timezone : zone;
    const last = [...file.runs].reverse().find((x) => x.routine === r.id);
    const today = file.charges.filter(
      (c) => c.routine === r.id && Date.parse(c.at) > now - DAY,
    ).length;
    const busy = rt.store
      .require(slug)
      .tasks.tasks.some((t) => t.routine?.id === r.id && (t.state === "queued" || isLive(t)));
    lines.push(
      `- ${r.id} · «${r.title}» · ${r.label} · ${stateOf(r)}` +
        (r.nextRunAt && r.paused === null
          ? ` · next ${fmtLocal(Date.parse(r.nextRunAt), tz)}`
          : "") +
        (last ? ` · last ${fmtLocal(Date.parse(last.firedAt), tz)} ${last.status}` : "") +
        (busy ? " · running now" : "") +
        ` · ${today} runs in 24 h`,
    );
  }
  return lines.join("\n").slice(0, 4000);
}

/** agents_routine_do. Inside the agent queue. */
export async function routineDo(
  rt: Runtime,
  slug: string,
  args: { id: string; action: "pause" | "resume" | "delete" | "run" },
  now = Date.now(),
): Promise<Record<string, unknown>> {
  // Pause is allowed in a routine's own wake (design §9.4); the rest only for the user.
  if (args.action !== "pause" && !userTurn(rt, slug))
    throw new Error("Only the user can resume, delete or run a routine, in his own message.");
  if (args.action === "pause" && !userTurn(rt, slug) && !routineWakeTask(rt, slug))
    throw new Error("Only the user can pause a routine, in his own message.");
  const file = rt.store.require(slug).routines;
  const r = file.routines.find((x) => x.id === args.id);
  if (!r) throw new Error("No such routine. Call agents_routines for the list.");
  const running = rt.store
    .require(slug)
    .tasks.tasks.some((t) => t.routine?.id === r.id && (t.state === "queued" || isLive(t)));
  switch (args.action) {
    case "pause": {
      r.paused = "user";
      r.pausedNote = null;
      r.updatedAt = iso(now);
      await rt.store.saveRoutines(slug);
      await rt.store.appendLog(slug, `routine paused «${r.title}»`);
      rt.signal(slug, "routines");
      return {
        state: "paused",
        ...(running
          ? { note: "A run that already started goes on; stop it as work if needed." }
          : {}),
      };
    }
    case "resume": {
      const next = nextAfter(r.trigger, now);
      if (next === null) throw new Error("Its time has passed. Save it again with a new time.");
      r.paused = null;
      r.pausedNote = null;
      r.failures = 0;
      r.nextRunAt = iso(next);
      r.updatedAt = iso(now);
      await rt.store.saveRoutines(slug);
      await rt.store.appendLog(slug, `routine resumed «${r.title}»`);
      rt.signal(slug, "routines");
      const tz = r.trigger.type === "cron" ? r.trigger.timezone : routineZone(rt);
      return { state: "on", next: fmtLocal(next, tz), timezone: tz };
    }
    case "delete": {
      file.routines = file.routines.filter((x) => x.id !== r.id);
      await rt.store.saveRoutines(slug);
      await rt.store.appendLog(slug, `routine deleted «${r.title}»`);
      rt.signal(slug, "routines");
      return {
        state: "deleted",
        ...(running
          ? { note: "A run that already started goes on; stop it as work if needed." }
          : {}),
      };
    }
    case "run": {
      const out = await fireRoutine(rt, slug, r.id, { cause: "manual", scheduledFor: null, now });
      if (out.status === "skipped" || out.status === "blocked" || out.status === "failed")
        throw new Error(out.note ?? "The routine did not run.");
      return { state: out.status };
    }
  }
}

// ----- fire ------------------------------------------------------------------

export interface FireOptions {
  cause: RoutineRun["cause"];
  scheduledFor: number | null;
  now: number;
}

export interface FireResult {
  status: "started" | "queued" | "skipped" | "blocked" | "failed" | "duplicate";
  note: string | null;
  run: string | null;
}

async function notice(
  rt: Runtime,
  slug: string,
  text: string,
  key: string,
  level: "info" | "error",
) {
  await rt.append(slug, { kind: "notice", level, text, eventKey: key });
}

function recordRun(file: { runs: RoutineRun[] }, run: RoutineRun): RoutineRun {
  file.runs.push(run);
  return run;
}

/**
 * The one entry point of every trigger (design §5). Inside the agent queue.
 * The run is reserved (run record, charge, last start) before the task exists.
 */
export async function fireRoutine(
  rt: Runtime,
  slug: string,
  id: string,
  opts: FireOptions,
): Promise<FireResult> {
  const record = rt.store.require(slug);
  const file = record.routines;
  const r = file.routines.find((x) => x.id === id);
  const now = opts.now;
  const skipped = async (note: string): Promise<FireResult> => {
    if (r && opts.cause !== "manual") {
      recordRun(file, {
        id: newRunId(),
        routine: r.id,
        rev: r.rev,
        slot: `${r.id}:${r.rev}:${opts.scheduledFor === null ? iso(now) : iso(opts.scheduledFor)}`,
        cause: opts.cause,
        scheduledFor: opts.scheduledFor === null ? null : iso(opts.scheduledFor),
        firedAt: iso(now),
        task: null,
        status: "skipped",
        note,
      });
      await rt.store.saveRoutines(slug);
    }
    return { status: "skipped", note, run: null };
  };
  if (!r) return { status: "skipped", note: "No such routine.", run: null };
  if (record.agent.archivedAt) return skipped("The agent is archived.");
  if (opts.cause !== "manual" && r.paused !== null) return skipped("The routine is paused.");
  if (r.paused === "blocked") return skipped("The routine is blocked.");
  const slot =
    opts.cause === "manual"
      ? `${r.id}:manual:${iso(now)}`
      : `${r.id}:${r.rev}:${iso(opts.scheduledFor ?? now)}`;
  if (file.runs.some((x) => x.slot === slot && x.status !== "skipped"))
    return { status: "duplicate", note: "That run already happened.", run: null };
  if (record.tasks.tasks.some((t) => t.routine?.id === r.id && (t.state === "queued" || isLive(t))))
    return skipped("The previous run is still running.");
  const tz = r.trigger.type === "cron" ? r.trigger.timezone : routineZone(rt);
  if (r.lastStartAt) {
    const since = now - Date.parse(r.lastStartAt);
    const floor = MIN_GAP_MINUTES * MINUTE - (opts.cause === "manual" ? 0 : TICK_TOLERANCE);
    if (since < floor)
      return skipped(
        `It last ran ${Math.max(0, Math.round(since / MINUTE))} minutes ago; the earliest next run is ${fmtLocal(Date.parse(r.lastStartAt) + MIN_GAP_MINUTES * MINUTE, tz)}.`,
      );
  }
  // Checked at fire (design §9.4): a hand edit of the file or a removed binding blocks.
  const blockedBy =
    scopeHashOf(r) !== r.scopeHash
      ? "its saved scope changed outside the chat"
      : r.authorised.length
        ? "it carries approvals, which v1 does not allow"
        : r.action.where.mode === "read"
          ? readPathAllowed(rt, slug, r.action.where.path)
          : null;
  if (blockedBy) {
    r.paused = "blocked";
    r.pausedNote = blockedBy;
    r.updatedAt = iso(now);
    await rt.store.saveRoutines(slug);
    await notice(
      rt,
      slug,
      `Routine «${r.title}» is blocked: ${blockedBy}. Ask the agent to save it again.`,
      `routine-blocked:${slot}`,
      "error",
    );
    rt.signal(slug, "routines");
    return { status: "blocked", note: blockedBy, run: null };
  }
  // Budgets: counted and charged with no await in between (one process, one
  // event loop), so two agents cannot both take the last run of the day.
  const mine = agentRuns(rt, slug, now);
  const all = allRuns(rt, now);
  const overAgent = mine >= rt.settings.routineRunsPerAgentDay;
  const overAll = all >= rt.settings.routineRunsPerDay;
  if (overAgent || overAll) {
    const note = overAgent
      ? `This agent already ran ${mine} routine runs in 24 h (budget ${rt.settings.routineRunsPerAgentDay}).`
      : `All agents already ran ${all} routine runs in 24 h (budget ${rt.settings.routineRunsPerDay}).`;
    const lastNotice = file.quotaNoticeAt ? Date.parse(file.quotaNoticeAt) : 0;
    if (opts.cause !== "manual" && now - lastNotice > DAY) {
      file.quotaNoticeAt = iso(now);
      await notice(
        rt,
        slug,
        `Routine «${r.title}» skipped: ${note}`,
        `routine-quota:${slot}`,
        "info",
      );
    }
    return skipped(note);
  }
  const ref = newTaskRef();
  const run = recordRun(file, {
    id: newRunId(),
    routine: r.id,
    rev: r.rev,
    slot,
    cause: opts.cause,
    scheduledFor: opts.scheduledFor === null ? null : iso(opts.scheduledFor),
    firedAt: iso(now),
    task: ref,
    status: "reserved",
    note: null,
  });
  file.charges.push({ at: iso(now), routine: r.id });
  r.lastStartAt = iso(now);
  await rt.store.saveRoutines(slug, now);
  await rt.store.appendLog(slug, `routine fired «${r.title}» (${opts.cause})`);
  let task: Task;
  try {
    task = await routineTask(rt, slug, r, run, ref);
  } catch (err) {
    const note = `could not start: ${errMessage(err)}`;
    run.status = "failed";
    run.note = note.slice(0, 300);
    await countFailure(rt, slug, r, note, null);
    await rt.store.saveRoutines(slug);
    return { status: "failed", note, run: run.id };
  }
  record.tasks.tasks.push(task);
  await rt.store.saveTasks(slug);
  run.status = "running";
  await rt.store.saveRoutines(slug);
  await rt.drain(slug);
  rt.signal(slug, "routines");
  // drain settles a spawn that failed at once (runtime.drain → onRoutineSettled).
  if (task.state === "failed")
    return { status: "failed", note: task.result?.text ?? "could not start", run: run.id };
  return { status: task.state === "queued" ? "queued" : "started", note: null, run: run.id };
}

/** The agent's role, notes, working state and bindings for a run (design §5). */
export async function routineContext(rt: Runtime, slug: string): Promise<string> {
  const record = rt.store.require(slug);
  const [identity, state] = await Promise.all([
    rt.store.readFileText(slug, "identity"),
    rt.store.readFileText(slug, "state"),
  ]);
  return [
    "<routine-context>",
    "The agent you work for: its role, its notes, where its work stands and what is bound to it. Use it to judge what matters; the task above is what to do.",
    `Agent: ${record.agent.name.replace(/[\r\n]/g, " ")}`,
    "Role:",
    fence(cut(identity, 6000) || "(empty)"),
    "Notes:",
    fence(cut(renderNotes(record.notes.notes), LIMITS.notes) || "(empty)"),
    "State:",
    fence(cut(state, LIMITS.state) || "(empty)"),
    "Bindings:",
    renderBindings(record.agent.bindings, (id) => rt.projectName(id)),
    "</routine-context>",
  ].join("\n");
}

async function routineBrief(rt: Runtime, slug: string, r: Routine): Promise<string> {
  const lines = [
    r.action.brief,
    "",
    await routineContext(rt, slug),
    "---",
    `This is a scheduled run of the routine «${r.title}» (${r.label}), started by the system, not by a new message from the user.`,
    "Authorised outside actions: none. Anything that sends, publishes, pays, deletes or that another person would see: do not do it; draft it in the result and stop.",
    "Do not create BB automations, routines or other threads.",
    "If there is nothing worth the user's attention, end with exactly `STATUS: nothing` and no text.",
    `Your workspace is shared with other work of this agent. Put every file you create under ./${workDirName()}/ and list those paths under FILES:.`,
  ];
  if (r.action.where.mode === "read")
    lines.push(`Folder to read (read-only; change nothing there): ${r.action.where.path}`);
  if (rt.memoryOn())
    lines.push(
      "Background about the user and his affairs: use the my-memory skill to recall. Save to it only if the task says so.",
    );
  const user = [...rt.store.view(slug)]
    .reverse()
    .find((e) => e.kind === "user" && e.sender.kind === "user");
  const identity = await rt.store.readFileText(slug, "identity");
  lines.push(
    `Result language: ${detectLanguage(user?.kind === "user" ? user.text : `${identity}\n${r.action.brief}`)}`,
  );
  return lines.join("\n");
}

/** The worker task of a run, queued; never the front desk's turn pick or exchange. */
async function routineTask(
  rt: Runtime,
  slug: string,
  r: Routine,
  run: RoutineRun,
  ref: string,
): Promise<Task> {
  await rt.ensureContext();
  const where = r.action.where;
  let choice = await resolveModel(rt, {
    kind: r.action.taskKind,
    provider: r.action.provider,
    model: r.action.model,
    where,
  });
  if ("error" in choice && (r.action.provider || r.action.model)) {
    rt.bb.log.warn(`routine ${r.id}: saved model unusable (${choice.error}); default worker`);
    choice = await resolveModel(rt, { kind: r.action.taskKind, where });
  }
  if ("error" in choice) throw new Error(choice.error);
  const planned = await rt.planWhere(where, r.action.taskKind, slug, ref);
  if (typeof planned === "string") throw new Error(planned);
  const now = iso(Date.now());
  return {
    ref,
    title: `${ROUTINE_TITLE_PREFIX}${r.title}`,
    kind: r.action.taskKind,
    state: "queued",
    threadId: null,
    spawnTicket: null,
    spawnTicketAt: null,
    projectId: planned.projectId,
    environmentId: null,
    hostId: null,
    provider: choice.provider,
    model: choice.model,
    modelLabel: choice.label,
    reasoning:
      (choice.model === r.action.model ? r.action.reasoning : undefined) ??
      (choice.model === rt.settings.defaultWorkerModel
        ? rt.settings.defaultWorkerReasoning || null
        : null),
    pick: null,
    routine: { id: r.id, run: run.id, rev: r.rev, title: r.title, report: r.action.report },
    where,
    sources: [],
    attachments: [],
    authorised: [],
    wake: r.action.wake,
    wakeDelivery: null,
    brief: await routineBrief(rt, slug, r),
    lastInstruction: null,
    revision: 1,
    eventCursor: 0,
    needsYou: null,
    result: null,
    stoppedByPlugin: false,
    createdAt: now,
    startedAt: null,
    finishedAt: null,
    closedAt: null,
  };
}

// ----- settle ----------------------------------------------------------------

async function countFailure(
  rt: Runtime,
  slug: string,
  r: Routine,
  note: string,
  task: Task | null,
): Promise<void> {
  r.failures += 1;
  if (r.failures < 3 || r.paused !== null) return;
  r.paused = "failures";
  r.pausedNote = note.slice(0, 200);
  r.updatedAt = iso(Date.now());
  const text = `Routine «${r.title}» is paused after 3 failed runs in a row. Ask the agent to resume it when the cause is fixed.`;
  await notice(rt, slug, text, `routine-paused:${r.id}:${r.rev}:${r.updatedAt}`, "error");
  await rt.store.appendLog(slug, `routine paused after 3 failures «${r.title}»`);
  if (task) await rt.notify(slug, task, text, "needs_you");
  rt.signal(slug, "routines");
}

/**
 * Takes a run's status from its task (design §5 table). Idempotent: called
 * when the worker settles and again by the sweep, which also catches spawn
 * failures and gone threads. Inside the agent queue.
 */
export async function settleRun(rt: Runtime, slug: string, task: Task): Promise<void> {
  if (!task.routine) return;
  const file = rt.store.require(slug).routines;
  const run = file.runs.find((x) => x.id === task.routine?.run);
  if (!run || (run.status !== "reserved" && run.status !== "running")) return;
  const r = file.routines.find((x) => x.id === task.routine?.id);
  switch (task.state) {
    case "queued":
    case "starting":
    case "running":
    case "needs_you":
      return;
    case "done":
      run.status = task.routine.quiet ? "quiet" : "reported";
      if (r) r.failures = 0;
      break;
    case "review":
      run.status = "reported";
      if (r) r.failures = 0;
      break;
    case "failed":
      run.status = "failed";
      run.note = (task.result?.text ?? "failed").slice(0, 300);
      if (r) await countFailure(rt, slug, r, run.note, task);
      break;
    case "stopped":
    case "closed":
      run.status = task.routine.quiet ? "quiet" : task.result ? "reported" : "skipped";
      run.note = task.result ? null : "stopped";
      break;
  }
  await rt.store.saveRoutines(slug);
  // A quiet run leaves nothing behind: its thread is archived and the task closed.
  if (task.routine.quiet && task.state === "done") {
    task.state = "closed";
    task.closedAt = iso(Date.now());
    if (task.threadId) {
      const check = await archiveCheck(rt, task.threadId);
      if (check.ok)
        await rt.sdk.threads
          .archive({ threadId: task.threadId })
          .catch((err) => rt.bb.log.warn(`routine archive: ${errMessage(err)}`));
    }
    rt.pruneTasks(slug);
    await rt.store.saveTasks(slug);
  }
  rt.signal(slug, "routines");
}

/** Open runs whose task settled or never came (sweep step 1). Inside the agent queue. */
async function settleOpen(rt: Runtime, slug: string, now: number): Promise<void> {
  const record = rt.store.require(slug);
  for (const run of record.routines.runs) {
    if (run.status !== "reserved" && run.status !== "running") continue;
    const task = run.task ? rt.store.task(slug, run.task) : undefined;
    if (task) {
      await settleRun(rt, slug, task);
      continue;
    }
    if (run.status === "reserved" && now - Date.parse(run.firedAt) < RESERVE_TIMEOUT) continue;
    run.status = run.status === "reserved" ? "failed" : "reported";
    run.note = run.status === "failed" ? "did not start" : "its work is no longer listed";
    await rt.store.saveRoutines(slug);
  }
}

// ----- the clock ---------------------------------------------------------------

/** One due routine: advance the calendar, then fire or record a miss. Inside the queue. */
async function handleDue(rt: Runtime, slug: string, id: string, now: number): Promise<void> {
  const file = rt.store.require(slug).routines;
  const r = file.routines.find((x) => x.id === id);
  if (!r || r.paused !== null || !r.nextRunAt) return;
  const d = decideDue(r.trigger, Date.parse(r.nextRunAt), now);
  if (!d) return;
  r.nextRunAt = d.next === null ? null : iso(d.next);
  await rt.store.saveRoutines(slug);
  // A one-time routine is spent by this occurrence, run or missed.
  const spend = async () => {
    if (r.trigger.type !== "once") return;
    r.paused = "expired";
    r.updatedAt = iso(now);
    await rt.store.saveRoutines(slug);
  };
  if (d.fire !== null) {
    const cause = d.lateMs > 2 * MINUTE ? "catch-up" : "schedule";
    const out = await fireRoutine(rt, slug, r.id, { cause, scheduledFor: d.fire, now });
    await spend();
    rt.bb.log.info(
      `routine ${slug}/${r.id} ${cause}: ${out.status}${out.note ? ` (${out.note})` : ""}`,
    );
    return;
  }
  const missed = d.missed as number;
  recordRun(file, {
    id: newRunId(),
    routine: r.id,
    rev: r.rev,
    slot: `${r.id}:${r.rev}:${iso(missed)}`,
    cause: "schedule",
    scheduledFor: iso(missed),
    firedAt: iso(now),
    task: null,
    status: "missed",
    note: `late by ${Math.round(d.lateMs / MINUTE)} min`,
  });
  await rt.store.saveRoutines(slug);
  await spend();
  // One line for routines that run daily or less often, and one-time ones.
  const after = r.trigger.type === "once" ? null : nextAfter(r.trigger, missed);
  if (after === null || after - missed >= DAY) {
    const tz = r.trigger.type === "cron" ? r.trigger.timezone : routineZone(rt);
    await notice(
      rt,
      slug,
      `Routine «${r.title}» did not run at ${fmtLocal(missed, tz)}: the computer was asleep or BB was closed.`,
      `routine-missed:${r.id}:${r.rev}:${iso(missed)}`,
      "info",
    );
  }
}

let sweeping = false;

/**
 * One clock tick (design §2, §6): settle open runs, drop old one-time
 * routines, then fire at most one due routine per agent and three in all,
 * oldest first. Outside any queue; takes each agent's queue in turn.
 */
export async function sweepRoutines(rt: Runtime, now = Date.now()): Promise<void> {
  if (sweeping) return;
  sweeping = true;
  try {
    const due: Array<{ slug: string; id: string; at: number }> = [];
    for (const slug of rt.store.slugs()) {
      const record = rt.store.get(slug);
      if (!record) continue;
      await rt.store
        .run(slug, async () => {
          await settleOpen(rt, slug, now);
          const before = record.routines.routines.length;
          record.routines.routines = record.routines.routines.filter(
            (r) => !(r.paused === "expired" && now - Date.parse(r.updatedAt) > 7 * DAY),
          );
          if (record.routines.routines.length !== before) await rt.store.saveRoutines(slug);
        })
        .catch((err) => rt.bb.log.warn(`routines settle ${slug}: ${errMessage(err)}`));
      if (record.agent.archivedAt) continue;
      due.push(
        ...record.routines.routines
          .filter((r) => r.paused === null && r.nextRunAt && Date.parse(r.nextRunAt) <= now)
          .map((r) => ({ slug, id: r.id, at: Date.parse(r.nextRunAt as string) }))
          .sort((a, b) => a.at - b.at)
          .slice(0, SWEEP_PER_AGENT),
      );
    }
    for (const d of due.sort((a, b) => a.at - b.at).slice(0, SWEEP_TOTAL)) {
      await rt.store
        .run(d.slug, () => handleDue(rt, d.slug, d.id, now))
        .catch((err) => rt.bb.log.warn(`routine ${d.slug}/${d.id}: ${errMessage(err)}`));
    }
  } finally {
    sweeping = false;
  }
}
