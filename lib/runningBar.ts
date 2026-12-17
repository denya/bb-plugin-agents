// AGT-370: the "working now" bar above the composer. A work's own line in the
// chat scrolls away with new messages, and a phone hides the header status
// behind ⋯, so running work and what waits in its queue stay in sight here.

import type { TaskView } from "./ops.ts";

export interface RunningItem {
  ref: string;
  title: string;
  threadId: string | null;
  modelLabel: string;
  startedAt: string | null;
  state: TaskView["state"];
  queued: number;
  queuedText: string | null;
  /** AGT-577: the work this one starts after; the note says it. */
  waitsFor?: string;
  /** B-146/B-147: why it was restarted or moved to another model (AGT-556: shown in the tray). */
  note: string | null;
}

const LIVE: readonly TaskView["state"][] = ["running", "starting", "queued"];

/** AGT-579: what waiting work waits for, or that it waits in vain; "" when it waits for nothing. */
export function waitNote(t: Pick<TaskView, "waitsFor" | "waitEnded">): string {
  if (!t.waitsFor) return "";
  return t.waitEnded
    ? `«${t.waitsFor}» ended without a result · needs a decision`
    : `after «${t.waitsFor}»`;
}

/** Live work of this agent (not messages routed into the user's threads): what runs, then what waits, newest first. */
export function runningItems(tasks: readonly TaskView[] | undefined): RunningItem[] {
  return (tasks ?? [])
    .filter((t) => LIVE.includes(t.state) && !t.routed)
    .sort(
      (a, b) =>
        Number(a.state === "queued") - Number(b.state === "queued") ||
        (b.startedAt ?? b.createdAt).localeCompare(a.startedAt ?? a.createdAt),
    )
    .map((t) => ({
      ref: t.ref,
      title: t.title,
      threadId: t.threadId,
      modelLabel: t.modelLabel,
      startedAt: t.startedAt,
      state: t.state,
      queued: t.queued?.count ?? 0,
      queuedText: t.queued?.text ?? null,
      note: waitNote(t) || t.recoveryNote || null,
      ...(t.waitsFor ? { waitsFor: t.waitsFor } : {}),
    }));
}

/** "1 message waits for its current step" / "2 messages wait …", or "". */
export function queuedLabel(n: number): string {
  if (n <= 0) return "";
  return n === 1
    ? "1 message waits for its current step"
    : `${n} messages wait for its current step`;
}

export interface StackSummary {
  /** Work items in the bar. */
  count: number;
  /** AGT-579: how many of them have not started. */
  waiting: number;
  /** Messages waiting in all of them together. */
  queuedTotal: number;
  /** How many of them have a message waiting. */
  queuedWorkers: number;
}

/**
 * AGT-438: what the collapsed stack shows on its one line. The queue of every
 * item counts, so a hidden line never hides a waiting message (D-046).
 */
export function stackSummary(
  items: readonly Pick<RunningItem, "queued" | "state">[],
): StackSummary {
  let queuedTotal = 0;
  let queuedWorkers = 0;
  for (const i of items) {
    if (i.queued > 0) {
      queuedTotal += i.queued;
      queuedWorkers += 1;
    }
  }
  const waiting = items.filter((i) => i.state === "queued").length;
  return { count: items.length, waiting, queuedTotal, queuedWorkers };
}

/** AGT-579: "1 working · 2 waiting": work that waits is not counted as working. */
export function workCountLabel(working: number, waiting: number): string {
  return [working > 0 ? `${working} working` : "", waiting > 0 ? `${waiting} waiting` : ""]
    .filter(Boolean)
    .join(" · ");
}

/**
 * The queue badge's label: one worker reads as `queuedLabel`, several as
 * "3 messages wait in 2 workers"; "" when nothing waits.
 */
export function stackQueuedLabel(s: StackSummary): string {
  if (s.queuedTotal <= 0) return "";
  if (s.queuedWorkers <= 1) return queuedLabel(s.queuedTotal);
  return `${s.queuedTotal} messages wait in ${s.queuedWorkers} workers`;
}

/**
 * AGT-438 v2: the one word for how a work is going, the same in the tray and in
 * the work's line in the chat, on a phone and on a desktop. It comes from the
 * task's state and the live phase only, never from the live label or detail:
 * those carry the worker's command, which the chat never shows.
 */
export function workStateWord(
  state: TaskView["state"] | undefined,
  phase: "working" | "running" | "quiet" | "checking" | "retrying" | undefined,
): string {
  if (state === "queued") return "waiting for a slot";
  if (phase === "quiet" || phase === "checking" || phase === "retrying") return phase;
  return "working";
}

/**
 * AGT-528: only special states get an explicit phase badge on the RunningBar
 * subline; normal "working" is already shown by the spinner and stack header.
 */
export function runningPhaseBadge(
  state: TaskView["state"] | undefined,
  phase: Parameters<typeof workStateWord>[1],
  waitsForWork = false,
): { label: string; warn: boolean } | null {
  // AGT-579: the note says what it waits for; a badge would say it twice.
  if (state === "queued") return waitsForWork ? null : { label: "waiting for a slot", warn: false };
  if (phase === "quiet" || phase === "retrying") return { label: phase, warn: true };
  if (phase === "checking") return { label: "checking", warn: false };
  return null;
}

/** "3m", "quiet · 16m", or "waiting for a slot" (no time while it waits). */
export function workStateLine(
  state: TaskView["state"] | undefined,
  phase: Parameters<typeof workStateWord>[1],
  time: string,
): string {
  const word = workStateWord(state, phase);
  if (state === "queued" || !time) return word;
  return word === "working" ? time : `${word} · ${time}`;
}
