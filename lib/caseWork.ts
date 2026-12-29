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
  owedRecords,
  resumeLater,
  settle,
  update,
} from "./caseJournal.ts";
import { openProblem } from "./caseSteps.ts";
import { denial } from "./quota.ts";
import { bindRoute, definiteRefusal } from "./route.ts";
import { httpStatus, isLive, type Runtime } from "./runtime.ts";
import { scrub } from "./scrub.ts";
import { askLine } from "./threadMessage.ts";
import { type EventRowLike, reduceTurns } from "./turns.ts";
import { DeliveryError } from "./workBrief.ts";
import {
  closeUnbegun,
  openRevision,
  planRevisionInput,
  restoreWork,
  sendToWorkThread,
  syncWorkMode,
  workBusy,
} from "./workSend.ts";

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
    const reason = workBusy(rt, slug, task, at.t);
    if (reason) return void waits(reason);
    if (!caseAllowed(rt, c, fact, c.root)) return;
    await syncWorkMode(rt, c.root, task);
    const cursor = await rt.newestSeq(c.root);
    if (cursor === null) return;
    const flight = update(root, key, token, (s, j) => {
      const head = s.pending[0];
      if (s.hold || s.flight || s.generation !== c.generation || head?.id !== fact.id) return null;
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
        owed: owedRecords(j, head),
      };
      delete s.wait;
      return s.flight;
    });
    if (!flight) return;
    const proof =
      fact.begun === "elsewhere" ? await rt.store.handoffText(fact.slug, c.history.join("\n")) : "";
    const text = [guidance, proof, fact.text, stepsText(rt, fact)].filter(Boolean).join("\n\n");
    let planned: Awaited<ReturnType<typeof planRevisionInput>>;
    try {
      planned = await planRevisionInput(
        rt,
        task,
        text,
        markOf(flight.key),
        askLine(rt.store.get(fact.slug)?.agent.name ?? fact.slug, fact.original ?? fact.text),
      );
    } catch (err) {
      if (!(err instanceof DeliveryError)) throw err;
      // Nothing went out: the step waits and is tried again.
      update(root, key, token, (s) => {
        if (s.flight?.key !== flight.key) return;
        delete s.flight;
        s.wait = `Could not send the update to «${scrub(task.title)}» because ${err.reason}.`;
        defer(s, Date.now());
      });
      return;
    }
    const before = structuredClone(task);
    const was = openRevision(task, text);
    task.caseUpdate = { revision: task.revision, flight: flight.key, was };
    await rt.store.saveTasks(slug);
    try {
      const sent = await sendToWorkThread(rt, task, {
        threadId: c.root,
        input: planned.input,
      });
      update(root, key, token, (s) => {
        if (s.flight?.key !== flight.key) return;
        s.flight.phase = sent.delivery === "queued" ? "queued" : "sending";
        if (sent.delivery === "queued") s.flight.queueId = sent.queuedMessage.id;
      });
    } catch (err) {
      // Refused outright: nothing went out, the work is as it was. Otherwise it may have
      // gone: the flight stays and its mark in the thread decides.
      if (!definiteRefusal(err)) throw err;
      restoreWork(task, before);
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
      closeUnbegun(task, task.caseUpdate.was, now);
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
