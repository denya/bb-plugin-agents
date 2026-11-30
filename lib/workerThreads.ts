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
  const own = tasks.filter((t) => t.threadId && !t.route && t.purpose !== "avatar");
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
