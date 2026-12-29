// AGT-606: a message from outside that goes into a piece of Agents' work. The work owns the
// turn: such a message opens a new revision that holds none of the earlier permissions, counts
// as begun by someone else's text and keeps its result internal. Who sends, and what is kept
// about the delivery, is the caller's business.
import { pauseReason } from "./pause.ts";
import { syncSessionMode } from "./permission.ts";
import { browserHolder, type Runtime } from "./runtime.ts";
import { change, hasSends, look, markLine } from "./sendStore.ts";
import { newRevision } from "./taskLife.ts";
import type { Task } from "./types.ts";
import { planStartInput, recordEffectiveFollowup } from "./workBrief.ts";

export type WorkRef = { slug: string; ref: string };
/** What the work was before the revision: what it goes back to when nothing began. */
export type WorkBefore = "done" | "review" | "failed";

/** Why the work, or its thread, cannot take a message now; null when it can. */
export function workBusy(
  rt: Runtime,
  slug: string,
  task: Task,
  t: { status: string; queuedMessageCount: number },
): string | null {
  if (pauseReason(rt, slug)) return "The agent that does the work is paused.";
  if (task.state === "needs_you") return "The work waits for the user's answer.";
  if (!["done", "review", "failed"].includes(task.state)) return "The work is running.";
  if (task.recovery || task.pendingTell || task.reviewQueue?.length)
    return "The work has an earlier message to finish.";
  if (task.chain && !task.chain.pausedAt) return "The work is on a standing order.";
  if (task.computer && browserHolder(rt.store.require(slug).tasks.tasks, task))
    return "The agent's browser is busy.";
  if (rt.liveCount(slug) >= rt.maxWorkersFor(slug))
    return "All of the agent's worker slots are taken.";
  return !["idle", "error"].includes(t.status) || t.queuedMessageCount > 0
    ? "The work's thread is busy."
    : null;
}

/** Puts the thread of the work into the mode its workers run in, before a message to it. */
export const syncWorkMode = (rt: Runtime, threadId: string, task: Task) =>
  syncSessionMode(rt, threadId, task.provider, task.model, rt.settings.workerPermissionMode);

/**
 * A new revision for words from outside: nothing the earlier assignment was allowed, asked
 * for or owed carries over, and what it starts counts as begun by someone else's text.
 * Returns the state before it.
 */
export function openRevision(task: Task, text: string): WorkBefore {
  const was = task.state === "review" || task.state === "failed" ? task.state : "done";
  newRevision(task);
  task.authorised = [];
  task.questionsRouted = 0;
  task.wake = false;
  task.handoff = null;
  task.turn = null;
  task.tellTurn = null;
  task.startTainted = true;
  for (const k of [
    "authorisedBans",
    "approvedStep",
    "blockedAnswered",
    "exchange",
    "exchangeReturned",
    "boardCard",
    "answer",
    "reviewInput",
    "lastTellHash",
    "lastTellEarlierHashes",
  ] as const)
    delete task[k];
  recordEffectiveFollowup(task, `rev:${task.revision}`, [{ kind: "desk", text }]);
  if (task.lastInstruction)
    task.instructions = [...(task.instructions ?? []), task.lastInstruction];
  task.lastInstruction = text;
  task.lastInstructionAt = new Date().toISOString();
  return was;
}

/** The message was refused outright: the work is as it was. */
export function restoreWork(task: Task, before: Task): void {
  for (const k of Object.keys(task)) Reflect.deleteProperty(task, k);
  Object.assign(task, before);
}

/** The revision never began a turn: the work ends as it had ended, with no permission back. */
export function closeUnbegun(task: Task, was: WorkBefore | undefined, now = Date.now()): void {
  task.state = was ?? "done";
  task.finishedAt = new Date(now).toISOString();
  // The worker never got it, so no check may read it as asked.
  task.effectiveFollowups = task.effectiveFollowups?.filter((f) => f.id !== `rev:${task.revision}`);
}

/** What the worker reads: the text, the language of the result and the mark of the delivery. */
export const planRevisionInput = (
  rt: Runtime,
  task: Task,
  text: string,
  mark: string,
  shown: string,
  /** The plugin's own line before the text; it stays in the message. */
  lead = "",
) =>
  planStartInput(
    rt,
    task.projectId ?? rt.personalProjectId ?? "proj_personal",
    [
      ...(lead ? [{ kind: "technical" as const, text: lead }] : []),
      { kind: "desk", text, ...(lead ? { join: "\n" as const } : {}) },
      ...(task.language
        ? [{ kind: "technical" as const, text: `Result language: ${task.language}` }]
        : []),
      { kind: "technical", text: mark },
    ],
    { shown, shownFrom: [], supplied: [] },
  );

/** One message into the work's thread, on the work's own model. */
export const sendToWorkThread = (
  rt: Runtime,
  task: Pick<Task, "model" | "reasoning">,
  m: {
    threadId: string;
    sender?: string | null;
    input: Awaited<ReturnType<typeof planStartInput>>["input"];
  },
) =>
  rt.sdk.threads.send({
    threadId: m.threadId,
    mode: "queue-if-active",
    ...(m.sender ? { senderThreadId: m.sender } : {}),
    model: task.model,
    ...(task.reasoning ? { reasoningLevel: task.reasoning } : {}),
    input: m.input,
  });

// ----- a routine's own send (lib/send.ts) in the work's life ---------------------------

/** The work whose current thread this is, if it takes such messages: no run, not ended for good. */
export function workAt(rt: Runtime, threadId: string): WorkRef | null {
  const role = rt.roles.get(threadId);
  if (role?.role !== "worker" || !role.ref) return null;
  const rec = rt.store.get(role.slug);
  const task = rec && !rec.agent.archivedAt ? rt.store.task(role.slug, role.ref) : undefined;
  if (!task || task.threadId !== threadId || task.routine || task.route) return null;
  return task.state === "stopped" || task.state === "closed"
    ? null
    : { slug: role.slug, ref: role.ref };
}

/** The revision this very send opened, and that no later one replaced. */
export const holdsRevision = (
  task: Task | undefined,
  send: string,
  revision: number | null,
): task is Task & { sentUpdate: NonNullable<Task["sentUpdate"]> } =>
  task?.sentUpdate?.send === send &&
  task.sentUpdate.revision === task.revision &&
  task.revision === revision;

/**
 * The mark for the first message of a new thread of this work, while its send is unconfirmed.
 * Only that message repeats the send's text: another recovery message must not count as it.
 */
export function sendMark(rt: Runtime, task: Task): string {
  const u = task.sentUpdate;
  // Work without a send has no mark, also when it has no revision number either (P11).
  if (!u || u.revision !== task.revision || !hasSends(rt.store.root)) return "";
  const mark = look(rt.store.root, (db) => db.openMark(u.send));
  return mark ? `\n\n${markLine(mark)}` : "";
}

/** The work has a new thread: what waits for it, and the open send of this revision, follow. */
export function followSends(rt: Runtime, slug: string, task: Task): void {
  const thread = task.threadId;
  if (!thread || task.routine || !hasSends(rt.store.root)) return;
  change(rt.store, (db) => db.moveWork(slug, task.ref, task.revision, thread));
}
