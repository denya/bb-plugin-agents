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
  delete task.unread;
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
    if (task.threadId) task.placeFrom = task.threadId;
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

// ----- B-164 group 1: stop, close, follow-up revive, requeue (tasks.ts, ops.ts) -----
// Each mutates the task and returns what the caller wires; the callers keep
// their own entries and eventKeys (replay keys) byte for byte.

const none: Effects = {
  card: null,
  returnText: null,
  drain: false,
  wake: false,
  routineSettle: false,
};

/** Queued work that never had a thread stops (agents_task_stop, archiving the agent). */
export function stopUnstarted(task: Task, now = Date.now()): Effects {
  task.state = "stopped";
  task.finishedAt = nowIso(now);
  return { ...none, card: { event: "stopped", text: "" } };
}

/** Live work the user stopped, after its thread went idle (agents_task_stop). */
export function stopLive(task: Task, now = Date.now()): Effects {
  task.state = "stopped";
  task.needsYou = null;
  delete task.unread;
  task.stoppedByPlugin = false;
  task.finishedAt = nowIso(now);
  return { ...none, card: { event: "stopped", text: "" }, drain: true };
}

/** Finished work is closed (agents_task_close); a routed message only marks it. */
export function close(task: Task, now = Date.now(), routed = false): Effects {
  task.state = "closed";
  task.closedAt = nowIso(now);
  if (routed) return none;
  task.needsYou = null;
  task.chain = null;
  return { ...none, card: { event: "closed", text: "" }, drain: true };
}

export function reopenMatter(task: Task): void {
  if (task.matter) delete task.matter.closedAt;
  if (task.state === "closed") {
    task.state = "done";
    task.closedAt = null;
  }
}

/** A follow-up or answer goes to idle work: the same task, the next revision. */
export function reviveForFollowup(task: Task, now = Date.now()): Effects {
  task.state = "running";
  task.needsYou = null;
  delete task.stoppedFor;
  delete task.stoppedBy;
  delete task.cancelled;
  task.revision += 1;
  task.startedAt = nowIso(now);
  return none;
}

/** Work goes back to the queue for a fresh start (retry with no thread). */
export function requeue(task: Task): Effects {
  task.revision += 1;
  task.state = "queued";
  delete task.after;
  delete task.cancelled;
  task.result = null;
  return { ...none, drain: true };
}

// ----- B-164 group 2: routed messages (route.ts) and a decided card (questionRoute.ts) -----

/** A routed message that could not go out: failed with its reason. */
export function failRouted(task: Task, text: string, now = Date.now()): Effects {
  task.state = "failed";
  task.finishedAt = nowIso(now);
  task.result = { status: "failed", text, turnId: null };
  return { ...none, card: { event: "failed", text } };
}

/** A routed message (or work) waits in the queue. */
export function enqueue(task: Task): Effects {
  task.state = "queued";
  return none;
}

/** A routed message's turn started in the thread: a new revision. */
export function startRouted(task: Task, now = Date.now()): Effects {
  task.state = "running";
  task.startedAt = nowIso(now);
  task.revision += 1;
  return { ...none, card: { event: "started", text: "" } };
}

/** The work waits on a card or a question. */
export function awaitCard(task: Task, needsYou: NonNullable<Task["needsYou"]>): Effects {
  task.state = "needs_you";
  task.needsYou = needsYou;
  return { ...none, card: { event: "needs_you", text: needsYou.text } };
}

/** A card was decided: the work runs on; `bump` starts a new revision (a routed thread). */
export function resume(task: Task, bump = false): Effects {
  task.state = "running";
  task.needsYou = null;
  if (bump) task.revision += 1;
  return { ...none, card: { event: "started", text: "" } };
}

/** A routed message is finished with: closed, finished if it was not yet. */
export function closeRoutedMessage(task: Task, now = Date.now()): Effects {
  task.state = "closed";
  task.closedAt = nowIso(now);
  task.finishedAt = task.finishedAt ?? task.closedAt;
  task.needsYou = null;
  delete task.unread;
  return { ...none, card: { event: "closed", text: "" } };
}

// ----- B-164 groups 3–5: start, queue, the worker's ends (runtime.ts) -----

/** A worker is being spawned for the task. */
export function markStarting(task: Task, ticket: string, now = Date.now()): Effects {
  task.state = "starting";
  task.spawnTicket = ticket;
  task.spawnTicketAt = nowIso(now);
  task.startedAt = nowIso(now);
  return none;
}

/** The worker could not be started (plan refusal, spawn error, never appeared). */
export function startFailed(
  task: Task,
  result: NonNullable<Task["result"]>,
  now = Date.now(),
): Effects {
  task.spawnTicket = null;
  task.state = "failed";
  task.result = result;
  task.finishedAt = nowIso(now);
  return { ...none, card: { event: "failed", text: result.text } };
}

/** The spawned worker's thread is active. */
export function markRunning(task: Task): Effects {
  task.state = "running";
  return none;
}

/** The worker took new input in its thread: a new revision, not finished. */
export function newRevision(task: Task, now = Date.now()): Effects {
  reviveForFollowup(task, now);
  task.finishedAt = null;
  return { ...none, card: { event: "started", text: "" } };
}

/** Finished work whose thread is gone is closed (not stopped). */
export function closeEnded(task: Task, now = Date.now()): Effects {
  task.state = "closed";
  task.closedAt = nowIso(now);
  task.needsYou = null;
  return { ...none, card: { event: "closed", text: "" }, drain: true };
}

/** The worker's turn ended with a result: done, review or failed (by the envelope). */
export function finish(
  task: Task,
  to: "done" | "review" | "failed",
  result: NonNullable<Task["result"]>,
): Effects {
  task.state = to;
  task.result = result;
  task.needsYou = null;
  const event = to === "done" ? "result" : to;
  return {
    ...none,
    card: { event, text: result.text },
    returnText: to === "failed" ? result.text : null,
    drain: true,
    wake: task.wake,
    routineSettle: !!task.routine,
  };
}

/** The worker's turn ended with a question. */
export function askQuestion(
  task: Task,
  result: NonNullable<Task["result"]>,
  needsYou: NonNullable<Task["needsYou"]>,
): Effects {
  task.state = "needs_you";
  task.result = result;
  task.needsYou = needsYou;
  return { ...none, card: { event: "needs_you", text: needsYou.text } };
}

/** The worker's turn failed and nothing recovers it; the caller writes the result. */
export function failWorker(task: Task): Effects {
  task.state = "failed";
  task.needsYou = null;
  task.recovery = null;
  return { ...none, drain: true, wake: task.wake, routineSettle: !!task.routine };
}

/** The worker's turn was interrupted: stopped when the plugin stopped it, else failed. */
export function interrupted(task: Task, turnId: string | null): Effects {
  task.needsYou = null;
  if (task.stoppedByPlugin) {
    task.state = "stopped";
    return { ...none, card: { event: "stopped", text: "" }, drain: true };
  }
  task.state = "failed";
  task.result = { status: "failed", text: "interrupted", turnId };
  return {
    ...none,
    card: { event: "failed", text: "interrupted" },
    returnText: "interrupted",
    drain: true,
  };
}

/** Idle work a follow-up would reopen (markRevived's test; AGT-308 holds agents' ones). */
export function revivable(task: Task): boolean {
  return (
    task.state === "done" ||
    task.state === "review" ||
    task.state === "failed" ||
    task.state === "stopped" ||
    (task.state === "needs_you" &&
      (task.needsYou?.type === "question" || task.needsYou?.type === "step"))
  );
}
