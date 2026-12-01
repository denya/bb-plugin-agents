// The end and the revival of a piece of work, decided in one place (B-164,
// started with B-146/B-147). A transition changes the task and returns the
// effects; the runtime runs them all in one function (Runtime.runEffects), so
// no end forgets a listener. Ends and revivals written before this module
// still live in runtime.ts and tasks.ts; they move here one by one.

import type { Task, TaskEvent } from "./types.ts";

export interface Effects {
  /** The chat card of this transition. */
  card: { event: TaskEvent; text: string } | null;
  /** A failed end tells the asking agent the text (a stopped card does that itself). */
  returnText: string | null;
  /** Start queued work: a slot is free. */
  drain: boolean;
  /** Wake the front desk with the outcome (task.wake). */
  wake: boolean;
  /** A routine run is settled (a stop is never a routine failure). */
  routineSettle: boolean;
}

const nowIso = (now: number) => new Date(now).toISOString();

/**
 * Ends running work for good.
 * - stopped: its thread is gone (archived, deleted, missing); no restart (W1).
 * - failed: the recovery ladder or the caps ran out (B-146), or the chain did (B-147).
 */
export function end(task: Task, to: "stopped" | "failed", text: string, now = Date.now()): Effects {
  task.state = to;
  task.needsYou = null;
  task.recovery = null;
  task.recoveryNote = null;
  task.stoppedByPlugin = false;
  task.finishedAt = nowIso(now);
  task.result = { status: "failed", text, turnId: null };
  return {
    card: { event: to, text },
    returnText: to === "failed" ? text : null,
    drain: true,
    wake: task.wake,
    routineSettle: !!task.routine,
  };
}

/**
 * Work goes on after a failure or a stall: on the same thread, or on a new
 * one (`threadId` null until it is spawned). A changed model is kept on the
 * task; the note is the owner's one line.
 */
export function revive(
  task: Task,
  change: {
    provider?: string;
    model?: string;
    modelLabel?: string;
    reasoning?: string | null;
    newThread?: boolean;
    note: string;
  },
): Effects {
  if (change.provider) task.provider = change.provider;
  if (change.model) task.model = change.model;
  if (change.modelLabel) task.modelLabel = change.modelLabel;
  if (change.reasoning !== undefined) task.reasoning = change.reasoning;
  if (change.newThread) {
    task.threadId = null;
    task.eventCursor = 0;
    task.state = "queued";
  } else task.state = "running";
  task.result = null;
  task.needsYou = null;
  task.finishedAt = null;
  task.recoveryNote = change.note;
  return { card: null, returnText: null, drain: false, wake: false, routineSettle: false };
}
