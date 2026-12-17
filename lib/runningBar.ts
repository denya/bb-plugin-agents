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
  /** AGT-577: the work this one starts after. */
  waitsFor?: string;
  /** B-146/B-147: why it was restarted or moved to another model (AGT-556: shown in the tray). */
  note: string | null;
}

const LIVE: readonly TaskView["state"][] = ["running", "starting", "queued"];

/** Live work of this agent (not messages routed into the user's threads), newest first. */
export function runningItems(tasks: readonly TaskView[] | undefined): RunningItem[] {
  return (tasks ?? [])
    .filter((t) => LIVE.includes(t.state) && !t.routed)
    .sort((a, b) => (b.startedAt ?? b.createdAt).localeCompare(a.startedAt ?? a.createdAt))
    .map((t) => ({
      ref: t.ref,
      title: t.title,
      threadId: t.threadId,
      modelLabel: t.modelLabel,
      startedAt: t.startedAt,
      state: t.state,
      queued: t.queued?.count ?? 0,
      queuedText: t.queued?.text ?? null,
      note: t.recoveryNote ?? (t.waitsFor ? `Starts after «${t.waitsFor}»` : null),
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
  /** Messages waiting in all of them together. */
  queuedTotal: number;
  /** How many of them have a message waiting. */
  queuedWorkers: number;
}

/**
 * AGT-438: what the collapsed stack shows on its one line. The queue of every
 * item counts, so a hidden line never hides a waiting message (D-046).
 */
export function stackSummary(items: readonly Pick<RunningItem, "queued">[]): StackSummary {
  let queuedTotal = 0;
  let queuedWorkers = 0;
  for (const i of items) {
    if (i.queued > 0) {
      queuedTotal += i.queued;
      queuedWorkers += 1;
    }
  }
  return { count: items.length, queuedTotal, queuedWorkers };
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
  waits = false,
): { label: string; warn: boolean } | null {
  if (state === "queued")
    return { label: waits ? "waiting for other work" : "waiting for a slot", warn: false };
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
