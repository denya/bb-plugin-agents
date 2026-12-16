// AGT-563 (D-130): a case update that goes into a piece of Agents' work. The case
// queue owns the fact (order, no repeats, steps, the confirmation); the work owns the
// turn: its revision, its model at a limit, its result. No reserve, no account claim.
import { randomUUID } from "node:crypto";
import type { MessageDispatchHookDecision } from "@get-bb/plugin-sdk";
import { type Found, threadKind } from "./caseBinding.ts";
import { caseAllowed, guidance, history, stepsText } from "./caseDelivery.ts";
import { followFlight, markOf, ownRevision } from "./caseFollow.ts";
import {
  type CaseState,
  type CaseWork,
  defer,
  type Fact,
  type Flight,
  resumeLater,
  settle,
  update,
} from "./caseJournal.ts";
import { denial } from "./caseQuota.ts";
import { openProblem } from "./caseSteps.ts";
import { pauseReason } from "./pause.ts";
import { syncSessionMode } from "./permission.ts";
import { bindRoute } from "./route.ts";
import { browserHolder, httpStatus, isLive, type Runtime } from "./runtime.ts";
import { newRevision } from "./taskLife.ts";
import { askLine, workerText } from "./threadMessage.ts";
import { type EventRowLike, reduceTurns } from "./turns.ts";
import type { Task } from "./types.ts";

/** Why the work cannot take an update now; null when it can. */
function busy(rt: Runtime, slug: string, task: Task): string | null {
  if (pauseReason(rt, slug)) return "The agent that does the work is paused.";
  if (task.state === "needs_you") return "The work waits for the user's answer.";
  if (!["done", "review", "failed"].includes(task.state)) return "The work is running.";
  if (task.recovery || task.pendingTell || task.reviewQueue?.length)
    return "The work has an earlier message to finish.";
  if (task.chain && !task.chain.pausedAt) return "The work is on a standing order.";
  if (task.computer && browserHolder(rt.store.require(slug).tasks.tasks, task))
    return "The agent's browser is busy.";
  return rt.liveCount(slug) >= rt.maxWorkersFor(slug)
    ? "All of the agent's worker slots are taken."
    : null;
}

/**
 * A new revision for a client's words: nothing the earlier assignment was allowed, asked
 * for or owed carries over, and what it starts counts as begun by someone else's text.
 */
export function openCaseRevision(task: Task, flight: string, text: string) {
  const was = task.state === "review" || task.state === "failed" ? task.state : "done";
  newRevision(task);
  task.caseUpdate = { revision: task.revision, flight, was };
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
  if (task.lastInstruction && task.lastInstruction !== text)
    task.instructions = [...(task.instructions ?? []), task.lastInstruction];
  task.lastInstruction = text;
  task.lastInstructionAt = new Date().toISOString();
}
function restore(task: Task, before: Task) {
  for (const k of Object.keys(task)) Reflect.deleteProperty(task, k);
  Object.assign(task, before);
}

export async function sendToWork(
  rt: Runtime,
  key: string,
  token: string,
  c: CaseState,
  fact: Fact,
  at: Found,
) {
  const root = rt.store.root;
  const { slug, ref } = c.work as CaseWork;
  const waits = (reason: string) =>
    update(root, key, token, (s) => {
      s.wait = reason;
      s.due = Date.now() + 60000;
    });
  // The owner's queue: the slot, the revision and the send are one step for that agent.
  await rt.store.run(slug, async () => {
    const task = rt.store.task(slug, ref);
    if (rt.disposed || !task || task.threadId !== c.root) return;
    const reason =
      busy(rt, slug, task) ??
      (!["idle", "error"].includes(at.t.status) || at.t.queuedMessageCount > 0
        ? "The work's thread is busy."
        : null);
    if (reason) return void waits(reason);
    if (!caseAllowed(rt, c, fact, c.root)) return;
    await syncSessionMode(rt, c.root, task.provider, task.model, rt.settings.workerPermissionMode);
    const cursor = await rt.newestSeq(c.root);
    if (cursor === null) return;
    const flight = update(root, key, token, (s) => {
      if (s.hold || s.flight || s.generation !== c.generation || s.pending[0]?.id !== fact.id)
        return null;
      s.flight = {
        key: randomUUID(),
        generation: ++s.generation,
        dest: {
          provider: task.provider,
          model: task.model,
          account: "",
          thread: c.root,
          reasoning: task.reasoning ?? "",
        },
        fact: fact.id,
        phase: "sending",
        cursor,
        at: Date.now(),
        revision: task.revision + 1,
      };
      delete s.wait;
      return s.flight;
    });
    if (!flight) return;
    const proof =
      fact.begun === "elsewhere" ? await rt.store.handoffText(fact.slug, c.history.join("\n")) : "";
    const text = [guidance, proof, fact.text, stepsText(rt, fact)].filter(Boolean).join("\n\n");
    const before = structuredClone(task);
    openCaseRevision(task, flight.key, text);
    await rt.store.saveTasks(slug);
    try {
      const sent = await rt.sdk.threads.send({
        threadId: c.root,
        mode: "queue-if-active",
        model: task.model,
        ...(task.reasoning ? { reasoningLevel: task.reasoning } : {}),
        input: workerText(
          rt,
          `${text}${task.language ? `\n\nResult language: ${task.language}` : ""}\n\n${markOf(flight.key)}`,
          askLine(rt.store.get(fact.slug)?.agent.name ?? fact.slug, fact.original ?? fact.text),
        ),
      });
      update(root, key, token, (s) => {
        if (s.flight?.key !== flight.key) return;
        s.flight.phase = sent.delivery === "queued" ? "queued" : "sending";
        if (sent.delivery === "queued") s.flight.queueId = sent.queuedMessage.id;
      });
    } catch (err) {
      const status = httpStatus(err);
      // Refused outright: nothing went out, the work is as it was. Otherwise it may have
      // gone: the flight stays and its mark in the thread decides.
      if (status === null || status < 400 || status >= 500 || status === 408) throw err;
      restore(task, before);
      await rt.store.saveTasks(slug);
      update(root, key, token, (s) => {
        if (s.flight?.key !== flight.key) return;
        delete s.flight;
        s.wait = "The work's thread refused the message.";
        defer(s, Date.now());
      });
      return;
    }
    await rt.taskEntry(slug, task, "started", `${task.ref}:${task.revision}:started`);
    rt.signal(slug, "task");
  });
}

const data = (r: EventRowLike) => (r.data ?? {}) as Record<string, unknown>;
const textOf = (r: EventRowLike) =>
  (Array.isArray(data(r).input) ? (data(r).input as { text?: unknown }[]) : [])
    .map((i) => (typeof i?.text === "string" ? i.text : ""))
    .join("\n");
/**
 * The turns of this send: those a message with its mark started, and BB's own repeat
 * of one that failed. Any other turn in the thread confirms nothing.
 */
export function markedTurns(rows: readonly EventRowLike[], id: string, pluginId: string) {
  const turns: string[] = [];
  let last: ReturnType<typeof bindRoute>["state"] = "none";
  let own = false;
  for (const [i, r] of rows.entries()) {
    if (r.type !== "client/turn/requested") continue;
    const origin = data(r).originPluginId ?? null;
    const repeat: boolean =
      own && origin === null && !data(r).senderThreadId && textOf(r).trim() === "Please continue.";
    own = repeat || (origin === pluginId && textOf(r).includes(markOf(id)));
    if (!own) continue;
    const b = bindRoute(rows.slice(i), { head: "", footer: "", requestSeq: r.seq }, pluginId);
    last = b.state;
    if (b.state === "bound") turns.push(b.turnId);
  }
  return { turns, last };
}

export async function reconcileWork(
  rt: Runtime,
  key: string,
  token: string,
  c: CaseState,
  f: Flight,
) {
  const root = rt.store.root;
  const task = c.work ? rt.store.task(c.work.slug, c.work.ref) : undefined;
  const own = ownRevision(task) && task.caseUpdate.flight === f.key;
  // The work is getting a new thread; its first message carries this mark.
  if (own && !task.threadId && task.state !== "failed") return;
  if (own && task.threadId && task.threadId !== f.dest.thread) followFlight(rt, task);
  const id = own && task.threadId ? task.threadId : f.dest.thread;
  const cursor = id === f.dest.thread ? f.cursor : 0;
  const rows = await history(rt, id, cursor).catch((err) => {
    if (httpStatus(err) === 404) return [];
    throw err;
  });
  const { turns, last } = markedTurns(rows, f.key, rt.bb.pluginId);
  const now = Date.now();
  const finished = reduceTurns(rows).some(
    (o) =>
      turns.includes(o.turnId) &&
      o.status === "completed" &&
      !denial(
        rows.filter(
          (r) => r.scope?.turnId === o.turnId || r.type === "provider/rateLimits/updated",
        ),
        now,
      ),
  );
  if (finished)
    return void update(root, key, token, (s, j) => {
      const fact = s.pending[0];
      if (s.flight?.key !== f.key || !fact) return;
      if (openProblem(j, fact.steps ?? [])) resumeLater(s, j, now);
      else settle(s, j, s.flight, now, "done");
    });
  if (last === "rejected") {
    if (own && task.state === "running" && c.work) {
      task.state = task.caseUpdate.was ?? "done";
      task.finishedAt = new Date(now).toISOString();
      await rt.store.saveTasks(c.work.slug);
    }
    return void update(root, key, token, (s) => {
      if (s.flight?.key !== f.key) return;
      delete s.flight;
      defer(s, now);
    });
  }
  // The work goes on by itself after a limit or an error: wait for its marked turn.
  if (own && (isLive(task) || task.recovery || task.state === "queued")) return;
  if (now - f.at <= 120000) return;
  const queue = await rt.sdk.threads.queuedMessages.list({ threadId: id }).catch(() => []);
  if (queue.some((q) => q.id === f.queueId || JSON.stringify(q.content).includes(markOf(f.key))))
    return;
  update(root, key, token, (s, j) => {
    if (s.flight?.key === f.key) settle(s, j, s.flight, now, "uncertain");
  });
}
/** A message with a case mark to a piece of work: its binding, revision and consent, no quota. */
export function workDispatch(
  rt: Runtime,
  c: CaseState,
  f: Flight,
  fact: Fact,
  thread: Parameters<typeof threadKind>[1],
  refused: MessageDispatchHookDecision,
): MessageDispatchHookDecision | null {
  const task = c.work ? rt.store.task(c.work.slug, c.work.ref) : undefined;
  if (
    c.hold ||
    f.generation !== c.generation ||
    fact.id !== f.fact ||
    !ownRevision(task) ||
    task.caseUpdate.flight !== f.key ||
    task.revision !== f.revision ||
    // A replacement thread is known to the task only once its start is confirmed.
    (task.threadId
      ? task.threadId !== thread.id || "stop" in threadKind(rt, thread)
      : task.state !== "starting")
  )
    return refused;
  return caseAllowed(rt, c, fact, c.root)
    ? null
    : {
        action: "wait",
        reason: "Waiting for an active approval of the case routine.",
        sendAt: Date.now() + 60000,
      };
}
