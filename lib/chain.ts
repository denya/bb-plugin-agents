/**
 * A standing order to go on item after item (`chain` on a task). When a run of
 * such work ends with a result, the plugin itself sends the same worker on to
 * the next item: no front-desk turn, so the work keeps its grants, its asker
 * and its thread, and nobody has to nudge it. A run that finished nothing (no
 * progress line) backs off: 30 min, then 2 h, then the order pauses and the
 * asker hears it once. Stop, close or `chain: false` end the order.
 */

import { queueReturn } from "./exchange.ts";
import { syncSessionMode } from "./permission.ts";
import type { Runtime } from "./runtime.ts";
import { markRevived } from "./tasks.ts";
import type { Task } from "./types.ts";
import { planStartInput, recordEffectiveFollowup } from "./workBrief.ts";

/** Waits after the 1st and 2nd run in a row that finished nothing; the 3rd pauses. */
export const CHAIN_BACKOFF_MS = [30 * 60_000, 2 * 3_600_000] as const;

export interface TaskChain {
  since: string;
  /** Runs ended with a result since the order was given. */
  runs: number;
  /** Runs in a row that posted no progress line. */
  idle: number;
  /** task.progress.count when the current run began. */
  progressAt: number;
  /** A continuation waiting for its time (a backoff). */
  nextAt: string | null;
  /** Paused after idle runs; a new tell with chain: true resumes it. */
  pausedAt: string | null;
}

export function newChain(task: Pick<Task, "progress">, now = Date.now()): TaskChain {
  return {
    since: new Date(now).toISOString(),
    runs: 0,
    idle: 0,
    progressAt: task.progress?.count ?? 0,
    nextAt: null,
    pausedAt: null,
  };
}

/** The line a brief or follow-up carries when the work is a standing order. */
export const CHAIN_BRIEF_LINE =
  "Standing order: this work goes on item after item until the requester says stop. Post one line per finished item with `bb agents progress` and go straight on. When you end with a result, the plugin sends you on to the next item by itself. An item is blocked only when it waits on the user, on a live action you cannot take, or on other work not done yet; a decision the requester left to you is yours to make. End your run only when no item is left that you can do, and list each skipped item with what it waits on.";

/** The follow-up the plugin sends when a run ended. */
export function chainContinueText(c: TaskChain): string {
  const idle =
    c.idle > 0
      ? ` Your last run finished no item. Look again: re-read the list from its source, take an item you skipped if what it waited on is done now, and decide yourself what the requester left to you.`
      : "";
  return `Go on with the next item (standing order, run ${c.runs + 1}).${idle} Same rules as before: one progress line per finished item; end only when no item is left that you can do.`;
}

export type ChainStep = { kind: "now" } | { kind: "later"; at: number } | { kind: "pause" };

/**
 * After a run of chain work ended with a result: what comes next. Mutates the
 * chain's counters; the caller acts on the step. Null: not a running chain.
 */
export function chainAfterRun(task: Task, now = Date.now()): ChainStep | null {
  const c = task.chain;
  if (!c || c.pausedAt || task.state !== "done") return null;
  const count = task.progress?.count ?? 0;
  const progressed = count > c.progressAt;
  c.runs += 1;
  c.progressAt = count;
  if (progressed) {
    c.idle = 0;
    c.nextAt = null;
    return { kind: "now" };
  }
  c.idle += 1;
  const wait = CHAIN_BACKOFF_MS[c.idle - 1];
  if (wait === undefined) {
    c.pausedAt = new Date(now).toISOString();
    c.nextAt = null;
    return { kind: "pause" };
  }
  c.nextAt = new Date(now + wait).toISOString();
  return { kind: "later", at: now + wait };
}

/** A chain continuation whose wait is over. */
export function chainDue(task: Task, now = Date.now()): boolean {
  const c = task.chain;
  return (
    !!c &&
    !c.pausedAt &&
    !!c.nextAt &&
    Date.parse(c.nextAt) <= now &&
    task.state === "done" &&
    !!task.threadId
  );
}

/** The one line the owner's chat and the asker get when the order pauses. */
export function chainPausedLine(task: Task): string {
  return `«${task.title}»: the standing order is paused: ${task.chain?.idle ?? 0} runs in a row finished nothing. A follow-up with chain on resumes it.`;
}

/**
 * Sends the worker on to the next item, in the owner's queue. The task's
 * grants, asker and model stay; the thread reopens as a new revision.
 */
export async function continueChain(rt: Runtime, slug: string, task: Task): Promise<boolean> {
  const c = task.chain;
  if (!c || !task.threadId) return false;
  const text = chainContinueText(c);
  try {
    const planned = await planStartInput(
      rt,
      task.projectId ?? rt.personalProjectId ?? "proj_personal",
      [
        { kind: "desk", text },
        {
          kind: "technical",
          text: `Result language: ${task.language ?? "the language of the brief"}`,
        },
      ],
      { shown: "", supplied: [] },
    );
    await syncSessionMode(
      rt,
      task.threadId,
      task.provider,
      task.model,
      rt.settings.workerPermissionMode,
    );
    await rt.sdk.threads.send({
      threadId: task.threadId,
      mode: "queue-if-active",
      model: task.model,
      ...(task.reasoning ? { reasoningLevel: task.reasoning } : {}),
      input: planned.input,
    });
  } catch (err) {
    rt.bb.log.warn(`chain continue ${task.ref}: ${String(err)}`);
    // Tried again by the next sweep in a few minutes.
    c.nextAt = new Date(Date.now() + 5 * 60_000).toISOString();
    await rt.store.saveTasks(slug);
    return false;
  }
  c.nextAt = null;
  recordEffectiveFollowup(task, `chain:${task.revision}`, [{ kind: "desk", text }]);
  task.lastInstruction = text;
  await markRevived(rt, slug, task);
  return true;
}

/** Tells the asker, without a turn, that a run ended and the work goes on. */
export async function chainRelay(rt: Runtime, slug: string, task: Task, line: string) {
  const x = task.exchange;
  if (!x || x.asker === slug) return;
  await queueReturn(rt, slug, {
    asker: x.asker,
    from: slug,
    exchange: x.id,
    kind: "progress",
    text: line.replace(/\s+/g, " ").trim().slice(0, 300),
    title: task.title,
    key: `${x.id}:chain:${task.ref}:${task.revision}`,
  });
}
