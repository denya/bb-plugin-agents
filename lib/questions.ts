// B-142: a worker's plain question settles by itself.
//
// A question entry in the chat (kind task, event needs_you, needsType question)
// is settled when its task no longer waits on it: the work resumed, finished,
// was stopped, closed or pruned, or someone answered. Settling appends one
// patch line `settled: {how, by, at}` to the entry; chat.jsonl is never
// rewritten and the entry text never changes. A settled question is a status
// line, not a message: it leaves the unread count without moving the read cursor.
//
// The sweep (`questionsToSettle`) is the commit point's healer: tasks.json says
// what waits, and every entry that disagrees gets its patch. It touches no
// task, no read cursor, no card and no question the agent asked in its own
// words (askedBy "agent"), and it never resumes or pushes anything.

import type { PublicEntry, QuestionSettled, QuestionSettleHow, Task, TaskEntry } from "./types.ts";

/** A plain question entry of a worker (not a card, not a status line the agent asked). */
export function isQuestionEntry(e: PublicEntry): e is TaskEntry {
  return (
    e.kind === "task" &&
    e.event === "needs_you" &&
    e.needsType === "question" &&
    !e.cardId &&
    e.askedBy !== "agent"
  );
}

/**
 * A question or proposed-edit id: q_ and 8–12 letters or digits (edits use
 * 10). The one check for every input that takes such an id (B-186).
 */
export const QUESTION_ID_RE = /^q_[a-z0-9]{8,12}$/;

/** A new question id: `q_` + 8 characters. With a seed, the same seed gives the same id (q_ + 10). */
export function newQuestionId(seed?: string): string {
  if (seed !== undefined) return `q_${fnv(seed)}`;
  // Web crypto: this file is also bundled into the page (settledLabel).
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(8));
  return `q_${Array.from(bytes, (b) => "abcdefghijklmnopqrstuvwxyz0123456789"[b % 36]).join("")}`;
}

/** The entry of the question the task waits on now, or null. */
export function liveQuestionEntry(entries: readonly PublicEntry[], task: Task): string | null {
  if (task.state !== "needs_you" || task.needsYou?.type !== "question") return null;
  // A dismissed question no longer waits on anyone (tasks.dismissNeeds).
  if (task.needsYou.dismissedAt) return null;
  if (task.needsYou.entryId) return task.needsYou.entryId;
  // Rows from before B-142: the task's newest question entry.
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i] as PublicEntry;
    if (e.kind === "task" && e.task === task.ref && e.event === "needs_you") return e.id;
  }
  return null;
}

/** How a question whose task moved on is settled, from the task's state. */
export function howMovedOn(task: Task | undefined): QuestionSettleHow {
  if (!task) return "pruned";
  if (task.state === "needs_you" && task.needsYou?.dismissedAt) return "dismissed";
  if (task.state === "closed") return "closed";
  if (task.state === "stopped") return "stopped";
  return "moved on";
}

export interface ToSettle {
  entryId: string;
  task: string;
  how: QuestionSettleHow;
  ts: string;
}

/**
 * Question entries that no longer wait: their task is gone or waits on
 * something else. Already settled entries and the live question are left alone.
 */
export function questionsToSettle(
  entries: readonly PublicEntry[],
  tasks: readonly Task[],
): ToSettle[] {
  const byRef = new Map(tasks.map((t) => [t.ref, t]));
  const live = new Set<string>();
  for (const t of tasks) {
    const id = liveQuestionEntry(entries, t);
    if (id) live.add(id);
  }
  const out: ToSettle[] = [];
  for (const e of entries) {
    if (!isQuestionEntry(e) || e.settled || live.has(e.id)) continue;
    out.push({ entryId: e.id, task: e.task, how: howMovedOn(byRef.get(e.task)), ts: e.ts });
  }
  return out;
}

/** The short label of a settled question, as the chat shows it. */
export function settledLabel(s: QuestionSettled): string {
  switch (s.how) {
    case "answered":
      return s.by ? `answered by ${s.by}` : "answered";
    case "moved on":
      return "work went on";
    case "pruned":
      return "work went on";
    case "stopped":
      return "work stopped";
    case "closed":
      return "work closed";
    case "dismissed":
      return "dismissed";
  }
}

/** Counts per agent and per day for a dry run (B-142 migration report). */
export function countByDay(items: readonly ToSettle[], day: string): { all: number; day: number } {
  return { all: items.length, day: items.filter((i) => i.ts.startsWith(day)).length };
}

/** 10 lowercase hex characters of a seed (FNV-1a, two rounds): stable, page-safe. */
function fnv(seed: string): string {
  let a = 0x811c9dc5;
  let b = 0x01000193 ^ seed.length;
  for (let i = 0; i < seed.length; i++) {
    const c = seed.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193) >>> 0;
    b = Math.imul(b ^ c ^ (a >>> 7), 0x01000193) >>> 0;
  }
  return (a.toString(16).padStart(8, "0") + b.toString(16).padStart(8, "0")).slice(0, 10);
}
