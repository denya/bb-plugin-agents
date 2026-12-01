// The agent's own work threads: hidden worker threads the plugin
// started for its tasks. The Threads list shows them behind a switch, newest
// first, so the user can open one without hunting through BB's hidden threads.

import type { Task, TaskState } from "./types.ts";

export interface WorkerThreadRow {
  threadId: string;
  title: string;
  state: TaskState;
  at: string;
  routine: boolean;
}

export const WORKER_ROWS = 50;

const whenOf = (t: Task) => t.finishedAt ?? t.startedAt ?? t.createdAt;

export function workerThreads(
  tasks: readonly Task[],
  limit = WORKER_ROWS,
): { rows: WorkerThreadRow[]; total: number } {
  // Matters have their own group (matterRows); these are the small tasks.
  const own = tasks.filter((t) => t.threadId && !t.route && t.purpose !== "avatar" && !t.matter);
  const rows = own
    .map((t) => ({
      threadId: t.threadId as string,
      title: t.title,
      state: t.state,
      at: whenOf(t),
      routine: !!t.routine,
    }))
    .sort((a, b) => b.at.localeCompare(a.at));
  // One row per thread: a reused thread (routine runs) shows its newest task.
  const seen = new Set<string>();
  const unique = rows.filter((r) => !seen.has(r.threadId) && seen.add(r.threadId));
  return { rows: unique.slice(0, limit), total: unique.length };
}

/** B-068: one row per matter in the Threads tab. */
export interface MatterRow {
  ref: string;
  title: string;
  state: TaskState;
  threadId: string | null;
  projectId: string | null;
  at: string;
  uses: number;
}

/**
 * B-068: the agent's matters, newest use first: open ones, and the archive
 * (closed by the owner's archive or a closed record). One row per matter key:
 * the newest record speaks for it.
 */
export function matterRows(tasks: readonly Task[]): { open: MatterRow[]; archive: MatterRow[] } {
  const newest = new Map<string, Task>();
  for (const t of tasks) {
    if (!t.matter || t.route) continue;
    const had = newest.get(t.matter.key);
    if (!had || (t.matter.lastUseAt ?? "") > (had.matter?.lastUseAt ?? ""))
      newest.set(t.matter.key, t);
  }
  const rows = [...newest.values()]
    .sort((a, b) => (b.matter?.lastUseAt ?? "").localeCompare(a.matter?.lastUseAt ?? ""))
    .map((t) => ({
      row: {
        ref: t.ref,
        title: t.matter?.title ?? t.title,
        state: t.state,
        threadId: t.threadId,
        projectId: t.projectId,
        at: t.matter?.lastUseAt ?? whenOf(t),
        uses: t.matter?.uses ?? 1,
      },
      closed: !!t.matter?.closedAt || t.state === "closed",
    }));
  return {
    open: rows.filter((r) => !r.closed).map((r) => r.row),
    archive: rows.filter((r) => r.closed).map((r) => r.row),
  };
}
