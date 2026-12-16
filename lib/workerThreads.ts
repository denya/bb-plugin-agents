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
  /** AGT-557: its thread stands in BB's list, and why, in the user's words. */
  shown?: boolean;
  keep?: string;
  threadKept?: string;
  filesMissing?: boolean;
}

/** Matters are ordered by last use. Each archived record can be restored. */
export function matterRows(tasks: readonly Task[]): { open: MatterRow[]; archive: MatterRow[] } {
  const matters = tasks
    .filter((t): t is Task & { matter: NonNullable<Task["matter"]> } => !!t.matter && !t.route)
    .sort((a, b) => (b.matter.lastUseAt ?? "").localeCompare(a.matter.lastUseAt ?? ""));
  const open: MatterRow[] = [];
  const archive: MatterRow[] = [];
  const seen = new Set<string>();
  for (const t of matters) {
    const row = {
      ref: t.ref,
      title: t.matter.title ?? t.title,
      state: t.state,
      threadId: t.threadId,
      projectId: t.projectId,
      at: t.matter.lastUseAt ?? whenOf(t),
      uses: t.matter.uses ?? 1,
      ...(t.matter.shown ? { shown: true } : {}),
      ...(t.matter.keep ? { keep: t.matter.keep } : {}),
      ...(t.matter.threadKept ? { threadKept: t.matter.threadKept } : {}),
      ...(t.matter.filesMissing ? { filesMissing: true } : {}),
    };
    if (t.matter.closedAt || t.state === "closed") archive.push(row);
    else if (!seen.has(t.matter.key)) {
      seen.add(t.matter.key);
      open.push(row);
    }
  }
  return { open, archive };
}
