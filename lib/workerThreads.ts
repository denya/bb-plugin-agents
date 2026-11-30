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

/** A thread as BB lists it: only the fields the History list reads. */
export interface ListedLite {
  id: string;
  visibility?: string | null;
}

/** One row of the sidebar History: an agent's work thread hidden from BB's list. */
export interface HistoryRow extends WorkerThreadRow {
  slug: string;
  agent: string;
}

/** Rows the server returns at most; the sidebar shows 5 and grows on Show more. */
export const HISTORY_ROWS = 50;

/**
 * Every live agent's work threads, newest first, as History candidates.
 * Over-fetch: visibility is known only after BB lists them.
 */
export function historyCandidates(
  agents: ReadonlyArray<{ slug: string; name: string; tasks: readonly Task[] }>,
  limit = HISTORY_ROWS * 2,
): HistoryRow[] {
  return agents
    .flatMap((a) =>
      workerThreads(a.tasks, Number.MAX_SAFE_INTEGER).rows.map((r) => ({
        ...r,
        slug: a.slug,
        agent: a.name,
      })),
    )
    .sort((a, b) => b.at.localeCompare(a.at))
    .slice(0, limit);
}

/**
 * The History rows: candidates BB still knows and keeps out of its thread list
 * (a thread shown in the list, or deleted, is left out).
 */
export function historyRows(
  candidates: readonly HistoryRow[],
  listed: ReadonlyMap<string, ListedLite>,
  limit = HISTORY_ROWS,
): HistoryRow[] {
  return candidates
    .filter((r) => {
      const t = listed.get(r.threadId);
      return !!t && t.visibility !== "visible";
    })
    .slice(0, limit);
}
