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
