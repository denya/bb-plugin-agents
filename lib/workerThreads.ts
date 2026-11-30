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

/** A thread as BB lists it: only the fields the house list reads. */
export interface ListedLite {
  id: string;
  parentThreadId?: string | null;
  title?: string | null;
  titleFallback?: string | null;
  createdAt?: number | string | null;
  updatedAt?: number | string | null;
  visibility?: string | null;
}

/** One row of the house list: a work thread, or a subthread under it. */
export interface HiddenThreadRow {
  threadId: string;
  title: string;
  /** The task's state; null for a subthread (fork or subagent). */
  state: TaskState | null;
  at: string;
  routine: boolean;
  /** 0 for the work thread, 1+ for its subthreads. */
  depth: number;
  /** Hidden in BB's thread list; unknown counts as hidden. */
  hidden: boolean;
}

export const HOUSE_ROWS = 15;
const MAX_DEPTH = 4;

const iso = (v: number | string | null | undefined): string =>
  v === null || v === undefined ? "" : new Date(v).toISOString();

/**
 * Work threads with their subthreads (forks, subagents) right under them, as
 * the house list shows them. `listed` gives what BB knows of the work threads;
 * `children` are BB's child threads, hidden included.
 */
export function withSubthreads(
  rows: readonly WorkerThreadRow[],
  listed: ReadonlyMap<string, ListedLite>,
  children: readonly ListedLite[],
): HiddenThreadRow[] {
  const byParent = new Map<string, ListedLite[]>();
  for (const c of children) {
    if (!c.parentThreadId) continue;
    const list = byParent.get(c.parentThreadId) ?? [];
    list.push(c);
    byParent.set(c.parentThreadId, list);
  }
  for (const list of byParent.values())
    list.sort((a, b) => iso(a.createdAt).localeCompare(iso(b.createdAt)));
  const out: HiddenThreadRow[] = [];
  const seen = new Set<string>();
  const walk = (parent: string, depth: number) => {
    if (depth > MAX_DEPTH) return;
    for (const c of byParent.get(parent) ?? []) {
      if (seen.has(c.id)) continue;
      seen.add(c.id);
      out.push({
        threadId: c.id,
        title: c.title || c.titleFallback || "(untitled)",
        state: null,
        at: iso(c.updatedAt ?? c.createdAt),
        routine: false,
        depth,
        hidden: c.visibility !== "visible",
      });
      walk(c.id, depth + 1);
    }
  };
  for (const r of rows) {
    if (seen.has(r.threadId)) continue;
    seen.add(r.threadId);
    out.push({ ...r, depth: 0, hidden: listed.get(r.threadId)?.visibility !== "visible" });
    walk(r.threadId, 1);
  }
  return out;
}
