// The background-work side panel of an agent's chat: what runs for the agent
// right now. Pure, so the grouping is tested; ui/BackgroundPanel.tsx draws it.

import type { TaskView } from "./ops.ts";
import { waitNote, workCountLabel } from "./runningBar.ts";

/** The routine fields the panel needs (a subset of routines.list). */
export interface RoutineLite {
  id: string;
  title: string;
  label: string;
  state: "active" | "paused" | "blocked" | "done";
  why: string | null;
  next: { at: string; when: string } | null;
  running: boolean;
}

export type WorkerGroup = "needs" | "running" | "queued";

export interface WorkerItem {
  ref: string;
  title: string;
  group: WorkerGroup;
  /** One muted line under the title. */
  detail: string;
  /** The question or approval text, for "needs". */
  question: string | null;
  threadId: string | null;
  /** Started (running) or created (queued, needs) — for an elapsed time. */
  since: string;
}

export interface RoutineItem {
  id: string;
  title: string;
  /** "next today 09:00", "running now", "paused: …". */
  detail: string;
  running: boolean;
  /** For the countdown and the refetch when it passes. */
  nextAt: string | null;
  muted: boolean;
}

export interface Background {
  needs: WorkerItem[];
  running: WorkerItem[];
  queued: WorkerItem[];
  routines: RoutineItem[];
  /** Live worker slots in use, of maxWorkers (routed messages are not workers). */
  slots: { used: number; max: number };
  /** The count on the header toggle: work that runs, waits or waits on you. */
  live: number;
}

const byTime = (a: { since: string }, b: { since: string }) => a.since.localeCompare(b.since);

/** One worker line; null when the task is not live (done, failed, closed, review). */
export function workerItem(t: TaskView, slots: { used: number; max: number }): WorkerItem | null {
  const base = { ref: t.ref, title: t.title, threadId: t.threadId };
  if (t.state === "needs_you") {
    const what =
      t.needsType === "approval"
        ? "Waits for your approval"
        : t.needsType === "native-question"
          ? "Asks you in its thread"
          : "Waits for your answer";
    return {
      ...base,
      group: "needs",
      // Dismissed: still blocked, but no longer counted as waiting on you (B-044).
      detail: t.needsDismissed ? `${what} · dismissed` : what,
      question: t.needsText?.trim() || null,
      since: t.startedAt ?? t.createdAt,
    };
  }
  if (t.state === "running" || t.state === "starting") {
    return {
      ...base,
      group: "running",
      detail: [t.state === "starting" ? "Starting" : "Working", t.modelLabel, t.recoveryNote]
        .filter(Boolean)
        .join(" · "),
      question: null,
      since: t.startedAt ?? t.createdAt,
    };
  }
  if (t.state === "queued") {
    // A routed message waits in the user's own thread, not for a worker slot.
    const detail = t.routed
      ? t.routed.waiting === "held"
        ? `Waits for our previous message in «${t.routed.title}»`
        : `Waits for «${t.routed.title}» to finish its turn`
      : t.waitsFor
        ? t.waitEnded
          ? waitNote(t)
          : `Waits for «${t.waitsFor}»`
        : slots.used >= slots.max
          ? `Waits for a free slot · ${slots.used} of ${slots.max} busy`
          : "Waits to start";
    return { ...base, group: "queued", detail, question: null, since: t.createdAt };
  }
  return null;
}

export function routineItem(r: RoutineLite): RoutineItem | null {
  if (r.state === "done") return null;
  const base = { id: r.id, title: r.title, running: r.running, nextAt: r.next?.at ?? null };
  if (r.running) return { ...base, detail: "Running now", muted: false };
  if (r.state === "paused") return { ...base, detail: "Paused", nextAt: null, muted: true };
  if (r.state === "blocked")
    return { ...base, detail: r.why ? `Blocked: ${r.why}` : "Blocked", nextAt: null, muted: true };
  return {
    ...base,
    detail: r.next ? `Next ${r.next.when}` : r.label,
    muted: false,
  };
}

/** Live slots per the runtime's cap (isLive): routed messages never count. */
function usedSlots(tasks: readonly TaskView[]): number {
  return tasks.filter(
    (t) =>
      !t.routed &&
      (t.state === "running" ||
        t.state === "starting" ||
        (t.state === "needs_you" && !!t.interactionId && t.needsType !== "question")),
  ).length;
}

export function background(
  tasks: readonly TaskView[],
  routines: readonly RoutineLite[],
  maxWorkers: number,
): Background {
  const slots = { used: usedSlots(tasks), max: maxWorkers };
  const out: Background = {
    needs: [],
    running: [],
    queued: [],
    routines: [],
    slots,
    live: 0,
  };
  for (const t of tasks) {
    const item = workerItem(t, slots);
    if (item) out[item.group].push(item);
  }
  out.needs.sort(byTime);
  out.running.sort(byTime);
  out.queued.sort(byTime);
  // Running first, then by the next run; paused and blocked last.
  out.routines = routines
    .map(routineItem)
    .filter((r): r is RoutineItem => r !== null)
    .sort(
      (a, b) =>
        Number(b.running) - Number(a.running) ||
        Number(a.muted) - Number(b.muted) ||
        (a.nextAt ?? "~").localeCompare(b.nextAt ?? "~"),
    );
  out.live = out.needs.length + out.running.length + out.queued.length;
  return out;
}

/** The header toggle's words: "3 working · 2 waiting · 1 asks you · 1 needs you", or "" when idle. */
export function toggleLabel(working: number, needsYou: number, asks = 0, waiting = 0): string {
  return [
    workCountLabel(working, waiting),
    asks > 0 ? `${asks} ask${asks === 1 ? "s" : ""} you` : "",
    needsYou > 0 ? `${needsYou} need${needsYou === 1 ? "s" : ""} you` : "",
  ]
    .filter(Boolean)
    .join(" · ");
}

/**
 * Below this width of the chat area the panel covers the chat as a sheet
 * instead of taking a column: a 288 px column would leave the chat too thin.
 */
export const OVERLAY_BELOW_PX = 720;

export function panelOverlays(chatAreaWidth: number): boolean {
  return chatAreaWidth > 0 && chatAreaWidth < OVERLAY_BELOW_PX;
}

/** "in 5 min", "in 2 h", "" for past or far times. Used to refresh `next`. */
export function untilWords(at: string | null, now: number): string {
  if (!at) return "";
  const ms = Date.parse(at) - now;
  if (!Number.isFinite(ms) || ms <= 0) return "";
  const min = Math.ceil(ms / 60_000);
  if (min < 60) return `in ${min} min`;
  const h = Math.round(min / 60);
  return h < 24 ? `in ${h} h` : "";
}
