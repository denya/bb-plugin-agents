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
