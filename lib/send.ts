// AGT-606 (D-170, D-181): a routine's run writes by itself into the user's own threads, where
// the routine's approved sections allow it. This module admits a send, drives it to one
// provable delivery and lets the owner settle a doubt. lib/sendStore.ts keeps the rows.
//
// One rule holds it together: a second copy goes out only after proof that the first did not.

import { randomBytes, randomUUID } from "node:crypto";
import {
  type MessageDispatchHookContext,
  type MessageDispatchHookDecision,
  PluginCliError,
} from "@get-bb/plugin-sdk";
import { boundAgent } from "./bindings.ts";
import { readCliFile, SPEC_FILE_MAX_BYTES } from "./briefFile.ts";
import { outsideThreadCircle } from "./circles.ts";
import { sha256 } from "./ids.ts";
import { pauseReason } from "./pause.ts";
import { classifierModeOf } from "./probeClassify.ts";
import {
  approvedRunEvents,
  cachedProbes,
  loadProbes,
  probeScopeHash,
  probeStopped,
  startedOnEvents,
} from "./probes.ts";
import { workerTaskOf } from "./progress.ts";
import {
  bindRoute,
  definiteRefusal,
  outsideSendRules,
  RECEIPT_ROWS,
  receiptRows,
  releaseHeld,
  routedOpenFor,
  runSendsItself,
  sendOnce,
  whyNotSendable,
} from "./route.ts";
import { blockedReason, internalThreadIds, unapproved, usesThreadSend } from "./routines.ts";
import { errMessage, httpStatus, type Runtime, type Sdk } from "./runtime.ts";
import { maskSecrets, scrub } from "./scrub.ts";
import {
  type AttemptRow,
  change,
  type DeliveryDb,
  type Expected,
  hasSends,
  look,
  SEND_WAIT_MAX,
  type SendProof,
  type SendRow,
  type SendState,
} from "./sendStore.ts";
import { StoreClosedError } from "./store.ts";
import type { Routine, Task } from "./types.ts";

type Thread = Awaited<ReturnType<Sdk["threads"]["get"]>>;

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const DAY = 24 * 60 * MINUTE;
export const SEND_LIMITS = {
  attempts: 5,
  quotaLooks: 6,
  /** Between two tries, and between two looks at what could not be read. */
  retry: MINUTE,
  quotaRetry: 5 * MINUTE,
  /** Neither in BB's queue nor in the thread. */
  absent: 2 * MINUTE,
  /** In the thread, but no turn began. */
  noStart: 10 * MINUTE,
  /** In BB's queue, or unreadable: the owner is told once and may end it. */
  stuck: 30 * MINUTE,
  waiting: SEND_WAIT_MAX,
  /** How long a late start still settles a doubt. */
  watch: DAY,
  notice: 7 * DAY,
};
const TURN = "Another message to this thread goes first.";

const markLine = (mark: string) => `<send-attempt>${mark}</send-attempt>`;
const MARK = /<send-attempt>([^<]*)<\/send-attempt>/g;
const textOf = (content: unknown): string =>
  Array.isArray(content)
    ? content
        .map((b: { type?: unknown; text?: unknown }) =>
          b?.type === "text" && typeof b.text === "string" ? b.text : "\u0000",
        )
        .join("\n")
    : "";
/** BB puts a line with the sender's thread before the text it delivers. */
const payloadOf = (text: string) =>
  sha256(text.replace(/^\[bb message from thread:[^\]\n]*\]\s*/, "").trim());

// ----- who may send where ---------------------------------------------------------

function targetProblem(rt: Runtime, slug: string, r: Routine, t: Thread): string | null {
  const why = whyNotSendable(t, internalThreadIds(rt));
  if (why) return why;
  if (t.parentThreadId) return "That thread is a child of another thread.";
  if (t.originPluginId && t.originPluginId !== "session-history")
    return "That thread belongs to a plugin, not to the user.";
  for (const s of rt.store.slugs())
    for (const task of rt.store.get(s)?.tasks.tasks ?? [])
      if (task.matter?.prev?.includes(t.id) || task.attempts?.some((a) => a.threadId === t.id))
        return "That thread is an earlier thread of an agent's work.";
  if (outsideThreadCircle(rt, slug, t.id)) return "That thread is outside this agent's circle.";
  const owner = boundAgent(rt, t.id);
  if (owner && owner !== slug) return "That thread belongs to another agent.";
  return outsideSendRules(r, t);
}

/**
 * What changed since the send was admitted, or null: the routine, its probe and the thread
 * are compared with the proof. The run's batch being settled is not a change (D-181).
 * The probes file must have been loaded. "none": nothing is sent, so no thread is judged.
 */
function rightsProblem(
  rt: Runtime,
  slug: string,
  proof: SendProof,
  t: Thread | null | "none",
): string | null {
  const rec = rt.store.get(slug);
  if (!rec || rec.agent.archivedAt) return "the agent is gone";
  const paused = pauseReason(rt, slug);
  if (paused) return paused;
  const r = rec.routines.routines.find((x) => x.id === proof.routine);
  if (!r) return "the routine is gone";
  if (r.paused !== null) return "the routine is off";
  if (unapproved(r)) return "the routine is not approved";
  if (!usesThreadSend(r)) return "the routine has no section to write into";
  if (r.rev !== proof.rev || r.scopeHash !== proof.scope) return "the routine was edited";
  const blocked = blockedReason(rt, slug, r);
  if (blocked) return blocked;
  if (proof.probe) {
    const p = cachedProbes(rt, slug)?.probes.find((x) => x.routineId === r.id);
    if (!p?.trigger) return "the routine's probe is gone";
    if (probeStopped(rt, slug, p)) return "the routine's probe is stopped";
    if (classifierModeOf(rt, p.trigger) !== "on") return "the probe no longer decides by itself";
    if (probeScopeHash(p) !== proof.probe.scope || p.trigger.rev !== proof.probe.triggerRev)
      return "the routine's probe was edited";
  }
  if (t === "none") return null;
  return t ? targetProblem(rt, slug, r, t) : "That thread does not exist.";
}

/** The thread now; null when it is gone, undefined when BB did not say. */
const threadNow = (rt: Runtime, threadId: string): Promise<Thread | null | undefined> =>
  rt.sdk.threads
    .get({ threadId })
    .catch((err: unknown) => (httpStatus(err) === 404 ? null : undefined));

// ----- admission, status -----------------------------------------------------------

export interface SendView {
  id: string;
  key: string;
  thread: string;
  attempts: number;
  state: SendState;
  reason?: string;
  nextTry?: number;
}
const viewOf = (db: DeliveryDb, s: SendRow): SendView => ({
  id: s.id,
  key: s.key,
  thread: s.thread,
  attempts: db.attempts(s.id).length,
  state: s.state,
  ...(s.reason ? { reason: s.reason } : {}),
  ...(s.state === "queued" ? { nextTry: s.next_try ?? s.queued_at } : {}),
});

const refuse = (message: string, code: string) => new PluginCliError(message, { code });
const forbidden = (message: string) => refuse(message, "forbidden");

/** The running routine run whose own thread this is. */
function runOf(rt: Runtime, threadId: string | undefined) {
  const w = workerTaskOf(rt, threadId);
  return w?.task.routine && w.task.threadId === threadId && w.task.state === "running"
    ? { slug: w.slug, task: w.task, run: w.task.routine }
    : null;
}

export async function submitSend(
  rt: Runtime,
  threadId: string | undefined,
  a: { key: string; file: string; to: string; events: readonly string[] },
): Promise<SendView> {
  const who = runOf(rt, threadId);
  const routine = who
    ? rt.store.require(who.slug).routines.routines.find((x) => x.id === who.run.id)
    : undefined;
  if (!threadId || !who || !routine || !usesThreadSend(routine))
    throw forbidden("Only a running run of a routine with approved sections sends this way.");
  const { slug, task, run } = who;
  const key = a.key.trim();
  if (!/^\S{1,200}$/.test(key))
    throw refuse("Give a key of 1 to 200 characters without spaces.", "usage");
  const text = (
    await readCliFile(rt, threadId, a.file, SPEC_FILE_MAX_BYTES, { scoped: true })
  ).trim();
  if (!text) throw refuse("The file is empty.", "usage");
  if (/<\/?send-attempt>/.test(text))
    throw refuse("The text holds a delivery mark of the plugin: take it out.", "usage");
  await loadProbes(rt, slug);
  const events = [...new Set(a.events.map((e) => e.trim()).filter(Boolean))].sort();
  const target = await threadNow(rt, a.to);
  if (target === undefined) throw refuse("BB did not show that thread. Try again.", "unavailable");

  const id = `snd_${randomBytes(6).toString("hex")}`;
  const view = change(rt.store, (db) => {
    // Read here, with no wait before the write: the files above took their time.
    const approved = run.probe ? approvedRunEvents(rt, slug, task) : [];
    if (run.probe && !events.length) throw forbidden("Name the events this is about: --event.");
    if (!approved || events.some((e) => !approved.includes(e)))
      throw forbidden("An event named here is not in this run's approved batch.");
    const p = cachedProbes(rt, slug)?.probes.find((x) => x.routineId === routine.id);
    const proof: SendProof = {
      routine: routine.id,
      rev: run.rev,
      run: run.run,
      task: task.ref,
      sender: threadId,
      scope: routine.scopeHash,
      ...(run.probe && p?.trigger
        ? {
            probe: {
              scope: probeScopeHash(p),
              triggerRev: p.trigger.rev,
              approvalKey: p.pending?.approval?.key ?? "",
              events,
            },
          }
        : {}),
    };
    const problem =
      task.state === "running"
        ? rightsProblem(rt, slug, proof, target)
        : "the run is no longer running";
    const now = Date.now();
    const hash = sha256(text);
    const same = db.byKey(slug, key);
    if (
      same &&
      (same.text_hash !== hash ||
        same.thread !== a.to ||
        JSON.stringify(same.events) !== JSON.stringify(events))
    )
      throw refuse(
        `The key already names ${same.id} with another text, thread or events.`,
        "key_conflict",
      );
    // The same run may ask for its send again: that writes nothing. Any other caller needs
    // the right to send it now.
    if (problem && !same?.runs.includes(run.run)) throw forbidden(`Not sent: ${problem}`);
    for (const event of events) {
      const had = db.outcome(slug, routine.id, event);
      if (had && had.send_id !== same?.id)
        throw refuse(
          `${event} already has its outcome${had.send_id ? `: ${had.send_id}` : ""}.`,
          "event_claimed",
        );
    }
    if (!same) db.add({ id, slug, key, hash, text, target, events, proof, now });
    else if (!same.runs.includes(run.run)) db.addRun(same, run.run);
    for (const event of events)
      db.claimEvent({
        slug,
        routine: routine.id,
        event,
        send: same?.id ?? id,
        run: run.run,
        now,
      });
    return viewOf(db, db.send(same?.id ?? id) as SendRow);
  });
  rt.wakeSends();
  return view;
}

const NOT_FOUND = "No such send.";

/** For a running run about its own agent's sends, and for the owner's terminal. */
export function sendStatus(
  rt: Runtime,
  threadId: string | undefined,
  slug: string,
  by: { id: string } | { key: string },
): SendView {
  if (threadId && runOf(rt, threadId)?.slug !== slug)
    throw forbidden("Only this agent's running routine run or a terminal sees its sends.");
  if (!hasSends(rt.store.root)) throw refuse(NOT_FOUND, "not_found");
  return look(rt.store.root, (db) => {
    const s = "id" in by ? db.send(by.id) : db.byKey(slug, by.key);
    if (s?.slug !== slug) throw refuse(NOT_FOUND, "not_found");
    return viewOf(db, s);
  });
}

// ----- the outcome of each event of a batch ----------------------------------------------

/** "Nothing to send" for events of this run's approved batch: all of them, or no record. */
export async function recordNone(
  rt: Runtime,
  threadId: string | undefined,
  a: { events: readonly string[] | "all"; reason: string },
): Promise<{ kind: "none"; count: number }> {
  const reason = maskSecrets(a.reason.trim());
  if (!reason) throw refuse("Give the reason.", "usage");
  const named = a.events === "all" ? null : a.events.map((e) => e.trim()).filter(Boolean);
  if (named && !named.length) throw refuse("Name the events with --event, or --all.", "usage");
  const who = runOf(rt, threadId);
  const routine = who
    ? rt.store.require(who.slug).routines.routines.find((x) => x.id === who.run.id)
    : undefined;
  if (!threadId || !who?.run.probe || !routine || !usesThreadSend(routine))
    throw forbidden("Only a running probe run of a routine with approved sections records this.");
  const { slug, task, run } = who;
  await loadProbes(rt, slug);
  return change(rt.store, (db) => {
    // Read here, with no wait before the write. The accessor also checks the probe's own rights.
    const approved = approvedRunEvents(rt, slug, task);
    if (!approved) throw forbidden("This run has no approved batch now.");
    const events = [...new Set(named ?? approved)];
    if (events.some((e) => !approved.includes(e)))
      throw forbidden("An event named here is not in this run's approved batch.");
    const proof = {
      routine: routine.id,
      rev: run.rev,
      run: run.run,
      task: task.ref,
      sender: threadId,
      scope: routine.scopeHash,
    };
    const problem = rightsProblem(rt, slug, proof, "none");
    if (problem) throw forbidden(`Not recorded: ${problem}`);
    const had = events.map((event) => ({ event, was: db.disposition(slug, routine.id, event) }));
    const taken = had.filter((x) => x.was && (x.was.kind !== "none" || x.was.reason !== reason));
    if (taken.length)
      throw refuse(
        `Nothing recorded. These already have an outcome, which stays: ${taken.map((x) => x.event).join(", ")}. Name only the others.`,
        "event_claimed",
      );
    const now = Date.now();
    for (const { event, was } of had)
      if (!was) db.addNone({ slug, routine: routine.id, event, reason, run: run.run, now });
    return { kind: "none" as const, count: events.length };
  });
}

/**
 * Why a probe run may not end well yet, or null: the rules it started with ask for an outcome
 * of every message, and some have none, from this run or an earlier one. Without the batch of
 * this very run nothing can be counted, so that fails too. Any state of a send is an outcome.
 * An edit of the routine since then changes what the run may do, not what it owes.
 */
export async function eventOutcomesProblem(
  rt: Runtime,
  slug: string,
  task: Task,
): Promise<string | null> {
  const run = task.routine;
  const r = rt.store.get(slug)?.routines.routines.find((x) => x.id === run?.id);
  // A run with no note of it started before the note existed: the same revision, the same rules.
  const asked = r?.rev === run?.rev && !!r?.requireEventOutcomes && usesThreadSend(r);
  if (!run?.probe || !(run.owesOutcomes || asked)) return null;
  // The run ended well before: this is a later turn of its work, about something else.
  const row = rt.store.require(slug).routines.runs.find((x) => x.id === run.run);
  if (row?.status === "reported" || row?.status === "quiet") return null;
  // A run may end right after a start, before anything else read the file.
  await loadProbes(rt, slug);
  const batch = startedOnEvents(rt, slug, task);
  if (!batch)
    return "The approved batch of this run is gone, so its outcomes could not be checked.";
  const events = [...new Set(batch)];
  const missing = hasSends(rt.store.root)
    ? look(rt.store.root, (db) => events.filter((e) => !db.disposition(slug, run.id, e)))
    : events;
  return missing.length ? `No outcome recorded for ${missing.length} message(s).` : null;
}

// ----- one line per thread -----------------------------------------------------------

interface Lines {
  tail: Map<string, Promise<unknown>>;
  /** Passes that wait for the line and will read everything anew. */
  waiting: Map<string, Promise<void>>;
}
const lines = new WeakMap<Runtime, Lines>();
function linesOf(rt: Runtime): Lines {
  let l = lines.get(rt);
  if (!l) {
    l = { tail: new Map(), waiting: new Map() };
    lines.set(rt, l);
  }
  return l;
}
/** One at a time per name. The dispatch hook runs inside our own transport: never take it there. */
function inLine<T>(rt: Runtime, name: string, fn: () => Promise<T>): Promise<T> {
  const { tail } = linesOf(rt);
  const next = (tail.get(name) ?? Promise.resolve()).then(fn, fn);
  const settled = next
    .catch(() => undefined)
    .then(() => {
      if (tail.get(name) === settled) tail.delete(name);
    });
  tail.set(name, settled);
  return next;
}

// ----- receipts ------------------------------------------------------------------------

type Evidence =
  | { kind: "started"; requestId: string | null; turnId: string }
  | { kind: "rejected"; reason: string }
  | { kind: "requested"; requestId: string | null; at: number }
  | { kind: "queued" }
  | { kind: "absent" }
  | { kind: "unreadable" };
type Seen = { a: AttemptRow; e: Evidence };

/** What the thread and BB's queue say about these attempts; the target's answers are not read. */
async function evidence(rt: Runtime, thread: string, of: readonly AttemptRow[]): Promise<Seen[]> {
  // "Not found" is an empty list only when the thread itself is gone.
  const gone = async (err: unknown) =>
    httpStatus(err) === 404 && (await threadNow(rt, thread)) === null ? [] : null;
  // The queue first: a message that leaves it meanwhile is in the history read after.
  const queue = await rt.sdk.threads.queuedMessages.list({ threadId: thread }).catch(gone);
  const rows = await receiptRows(rt, thread, Math.min(...of.map((a) => a.intent_seq))).catch(gone);
  return of.map((a) => {
    const line = markLine(a.mark);
    const asked = (after: number) =>
      bindRoute(
        (rows ?? []).filter((r) => r.seq > after),
        { head: a.mark, footer: line },
        rt.bb.pluginId,
      );
    let b = asked(0);
    // A queued message that was refused once may be asked for again: the last request counts.
    while (b.state === "rejected") {
      const next = asked(b.requestSeq);
      if (next.state === "none") break;
      b = next;
    }
    if (b.state === "bound")
      return { a, e: { kind: "started", requestId: b.requestId, turnId: b.turnId } };
    // Before a refusal: while the message is in the queue it may still go.
    if (queue?.some((q) => q.id === a.queue_id || textOf(q.content).includes(line)))
      return { a, e: { kind: "queued" } };
    if (b.state === "rejected")
      return { a, e: queue ? { kind: "rejected", reason: b.reason } : { kind: "unreadable" } };
    if (b.state === "requested") {
      const at = Number(rows?.find((r) => r.seq === b.requestSeq)?.createdAt);
      return {
        a,
        e: { kind: "requested", requestId: b.requestId, at: at > 0 ? at : a.started_at },
      };
    }
    const whole = queue && rows && rows.length < RECEIPT_ROWS;
    return { a, e: { kind: whole ? "absent" : "unreadable" } };
  });
}

const over = (s: SendRow) => s.state === "delivered" || s.state === "dropped";

/** Moves one send by what was seen. The rows are read again: a newer attempt may be open. */
function applySeen(db: DeliveryDb, id: string, seen: readonly Seen[], now: number): void {
  const s = db.send(id);
  if (!s || over(s)) return;
  const attempts = db.attempts(id);
  for (const { a, e } of seen) {
    if (e.kind !== "started") continue;
    db.receipt(a, e.requestId, e.turnId);
    db.endAttempt(a, "started", now);
    for (const other of attempts)
      if (other.n !== a.n && other.result === null) db.endAttempt(other, "superseded", now);
    db.setState(id, "delivered", now);
    return;
  }
  const open = attempts.find((a) => a.result === null);
  const e = seen.find((x) => x.a.n === open?.n)?.e;
  if (!open || !e) return;
  const doubt = (reason: string) => {
    db.endAttempt(open, "uncertain", now);
    db.setState(id, "uncertain", now, { reason });
  };
  if (e.kind === "rejected") {
    db.endAttempt(open, "refused", now);
    db.setState(id, "failed", now, { reason: `BB refused the message: ${e.reason}` });
  } else if (e.kind === "requested") {
    db.receipt(open, e.requestId, null);
    if (now - e.at >= SEND_LIMITS.noStart)
      doubt("The message is in the thread, but no turn began in 10 minutes.");
  } else if (e.kind === "absent") {
    if (now - open.started_at >= SEND_LIMITS.absent)
      doubt("BB shows the message neither in the thread nor in its queue.");
  } else if (now - open.started_at >= SEND_LIMITS.stuck && !s.reason)
    db.setState(id, "sending", now, {
      reason:
        e.kind === "queued"
          ? "The message waits in the thread's queue for over 30 minutes."
          : "The thread or its queue could not be read for over 30 minutes.",
    });
}

/** Reads the receipts of one thread's sends that something may still happen to. In its line. */
async function settle(rt: Runtime, thread: string): Promise<void> {
  const since = Date.now() - SEND_LIMITS.watch;
  const of = look(rt.store.root, (db) =>
    db
      .live(since)
      .filter((s) => s.thread === thread)
      .flatMap((s) => db.attempts(s.id))
      .filter((a) => !a.result || (a.result === "uncertain" && (a.ended_at ?? 0) > since)),
  );
  if (!of.length) return;
  const seen = await evidence(rt, thread, of);
  change(rt.store, (db) => {
    for (const id of new Set(of.map((a) => a.send_id)))
      applySeen(
        db,
        id,
        seen.filter((x) => x.a.send_id === id),
        Date.now(),
      );
  });
}

// ----- the next message to a thread ------------------------------------------------------

/** Who goes next into a free thread: a desk's held message or a run's, the older first. */
function nextUp(rt: Runtime, db: DeliveryDb, thread: string): { desk?: string; send?: SendRow } {
  if (db.holder(thread)) return {};
  const routes = routedOpenFor(rt, thread);
  if (routes.some((h) => !h.task.route?.held)) return {};
  const desk = routes.sort((x, y) => x.task.createdAt.localeCompare(y.task.createdAt))[0];
  const send = db.waiting(thread)[0];
  // The same order as behindSend gives to the desk's side.
  if (desk && !(send && send.queued_at <= Date.parse(desk.task.createdAt)))
    return { desk: desk.slug };
  return send ? { send } : {};
}

interface Flight {
  send: SendRow;
  n: number;
  text: string;
  sender: string | null;
}
type Step = { desk: string } | { flight: Flight };

/** Takes the thread for this send and writes the intent down; "again" when things moved. */
async function claim(rt: Runtime, s: SendRow): Promise<Flight | "again" | null> {
  const { slug, thread } = s;
  /** Nothing went out and no attempt is spent. */
  const wait = (reason: string, ms: number, quotaLooks: number) => {
    change(rt.store, (db) => {
      const cur = db.send(s.id);
      if (cur?.state !== "queued" || cur.queued_at !== s.queued_at) return;
      db.setState(s.id, "queued", Date.now(), { reason, nextTry: Date.now() + ms });
      db.setLooks(s.id, quotaLooks);
    });
    return null;
  };
  const fail = (db: DeliveryDb, reason: string) => {
    if (db.send(s.id)?.state === "queued") db.setState(s.id, "failed", Date.now(), { reason });
    return "again" as const;
  };
  const changed = (why: string) => `authority changed: ${why}`;

  if (rt.store.get(slug)) await loadProbes(rt, slug);
  const before = await threadNow(rt, thread);
  if (before === undefined)
    return wait("BB did not show the thread.", SEND_LIMITS.retry, s.quota_looks);
  const lost = rightsProblem(rt, slug, s.proof, before);
  if (lost || !before) return change(rt.store, (db) => fail(db, changed(lost ?? "")));

  const options = await rt.sdk.threads
    .defaultExecutionOptions({ threadId: thread })
    .catch(() => null);
  const env = before.environmentId
    ? await rt.sdk.environments.get({ environmentId: before.environmentId }).catch(() => null)
    : null;
  // One look at a time: two at once read each other's lock as "unknown".
  const quota = options?.model
    ? await inLine(rt, "quota", () =>
        rt.targetQuota(env?.hostId ?? null, before.providerId, options.model),
      )
    : ({ state: "unknown" } as const);
  if (quota.state === "limit") {
    const ms = (quota.until ?? 0) - Date.now();
    return wait(
      "The provider of the thread is at its usage limit.",
      ms > 0 ? ms : SEND_LIMITS.quotaRetry,
      0,
    );
  }
  if (quota.state === "unknown") {
    const looks = s.quota_looks + 1;
    if (looks >= SEND_LIMITS.quotaLooks)
      return change(rt.store, (db) =>
        fail(db, `The provider's quota could not be read ${looks} times.`),
      );
    return wait("The provider's quota could not be read.", SEND_LIMITS.quotaRetry, looks);
  }

  const sender = await threadNow(rt, s.proof.sender);
  const intentSeq = await rt.newestSeq(thread);
  const target = await threadNow(rt, thread);
  if (intentSeq === null || target === undefined || sender === undefined)
    return wait("BB did not show the thread.", SEND_LIMITS.retry, 0);
  const from = sender && !sender.deletedAt ? sender.id : null;

  return change(rt.store, (db) => {
    const cur = db.send(s.id);
    if (cur?.state !== "queued" || cur.queued_at !== s.queued_at) return "again";
    // Nothing is awaited from here to the commit: a pause or an edit is seen now or by the hook.
    const why = rightsProblem(rt, slug, cur.proof, target);
    if (why) return fail(db, changed(why));
    if (nextUp(rt, db, thread).send?.id !== s.id) return "again";
    const n = db.attempts(s.id).length + 1;
    if (n > SEND_LIMITS.attempts) return fail(db, `${SEND_LIMITS.attempts} tries were used up.`);
    const mark = randomUUID();
    const missing = db.missing(thread, s.id);
    const text = [
      ...(missing.length
        ? [`An earlier message to this thread may be missing (send ${missing.join(", ")}).`]
        : []),
      cur.text,
      "",
      markLine(mark),
    ].join("\n");
    const expect: Expected = {
      sender: from,
      payload: payloadOf(text),
      environment: target?.environmentId ?? null,
      provider: target?.providerId ?? null,
      model: options?.model ?? null,
      mode: options?.permissionMode ?? null,
    };
    const now = Date.now();
    db.addAttempt({ send: s.id, thread, n, mark, intentSeq, expect, now });
    db.setState(s.id, "sending", now);
    db.setLooks(s.id, 0);
    return { send: cur, n, text, sender: from };
  });
}

/** The one call that sends. Outside the thread's line: it may take as long as it takes. */
async function transport(rt: Runtime, f: Flight): Promise<void> {
  const { id, thread } = f.send;
  let queueId: string | null = null;
  let refusal: unknown = null;
  try {
    const res = await sendOnce(rt, {
      threadId: thread,
      sender: f.sender,
      input: [{ type: "text", text: f.text, mentions: [] }],
    });
    if (res.delivery === "queued") queueId = res.queuedMessage.id;
  } catch (err) {
    // Anything but a clear no may have gone out: only the thread's own events tell.
    if (!definiteRefusal(err)) {
      rt.bb.log.warn(`send ${id}: no acknowledgement: ${errMessage(err)}`);
      return;
    }
    refusal = err;
  }
  change(rt.store, (db) => {
    const a = db.attempts(id).find((x) => x.n === f.n);
    if (!a || a.result !== null) return;
    if (queueId) db.setQueueId(a, queueId);
    if (!refusal) return;
    const now = Date.now();
    const status = httpStatus(refusal);
    const busy = status === 429 || status === 409;
    const why = maskSecrets(errMessage(refusal));
    db.endAttempt(a, busy ? "busy" : "refused", now);
    if (busy && f.n < SEND_LIMITS.attempts)
      db.setState(id, "queued", now, {
        reason: `BB was busy: ${why}`,
        nextTry: now + SEND_LIMITS.retry,
      });
    else
      db.setState(id, "failed", now, {
        reason: busy
          ? `BB was busy ${SEND_LIMITS.attempts} times: ${why}`
          : `BB refused the message: ${why}`,
      });
  });
}

/** What to do next in this thread, with everything that is due written down. In its line. */
async function prepare(rt: Runtime, thread: string, released: Set<string>): Promise<Step | null> {
  await settle(rt, thread);
  while (!rt.disposed) {
    const now = Date.now();
    const next = change(rt.store, (db) => {
      for (const s of db.waiting(thread))
        if (now - s.queued_at >= SEND_LIMITS.waiting)
          db.setState(s.id, "failed", now, { reason: `waited 24 h: ${s.reason}` });
      const up = nextUp(rt, db, thread);
      for (const s of db.waiting(thread))
        if (s.id !== up.send?.id && (s.next_try ?? 0) <= now)
          db.setState(s.id, "queued", now, { reason: TURN, nextTry: now + SEND_LIMITS.retry });
      return up;
    });
    if (next.desk) {
      if (released.has(next.desk)) return null;
      released.add(next.desk);
      return { desk: next.desk };
    }
    const s = next.send;
    // One that only waited for its turn goes as soon as the turn comes.
    if (!s || (s.reason !== TURN && (s.next_try ?? 0) > now)) return null;
    const flight = await claim(rt, s);
    if (flight !== "again") return flight && { flight };
  }
  return null;
}

/** Everything that can be done now for one thread. */
function drive(rt: Runtime, thread: string): Promise<void> {
  const { waiting } = linesOf(rt);
  const same = waiting.get(thread);
  if (same) return same;
  const released = new Set<string>();
  const step = () => inLine(rt, thread, () => prepare(rt, thread, released));
  const run = (async () => {
    let next = await inLine(rt, thread, () => {
      waiting.delete(thread);
      return prepare(rt, thread, released);
    });
    while (next && !rt.disposed) {
      if ("flight" in next) await transport(rt, next.flight);
      else {
        const slug = next.desk;
        await rt.store.run(slug, () => releaseHeld(rt, slug, thread));
      }
      next = await step();
    }
  })();
  waiting.set(thread, run);
  return run;
}

// ----- the driver ------------------------------------------------------------------------

/** Each send that ended without a delivery, or hangs, is told once in its agent's chat. */
async function tell(rt: Runtime): Promise<void> {
  const now = Date.now();
  const rows = look(rt.store.root, (db) => [
    ...db.ended(now - SEND_LIMITS.notice),
    ...db.live(now).filter((s) => s.state === "sending" && s.reason),
  ]);
  for (const s of rows) {
    if (!rt.store.get(s.slug)) continue;
    const title = scrub(s.title) || "a thread";
    const what = {
      failed: "was not delivered",
      uncertain: "may not have arrived",
      sending: "hangs",
    }[s.state as "failed" | "uncertain" | "sending"];
    const ways = {
      failed: "--resend or --drop",
      uncertain: "--arrived if it is there, else --resend or --drop",
      sending: "--drop",
    }[s.state as "failed" | "uncertain" | "sending"];
    await rt.append(s.slug, {
      kind: "notice",
      level: "error",
      text: `A routine's message to «${title}» ${what}. ${scrub(s.reason ?? "")} To settle it, in a terminal: \`bb agents thread-send-resolve ${s.slug} ${s.id}\` with ${ways}, and \`--reason\`.`,
      link: { threadId: s.thread, title },
      eventKey: `send:${s.id}:${s.queued_at}:${s.state}`,
    });
  }
}

/** One timer for the earliest thing due, from the rows: a reload loses nothing. */
function rearm(rt: Runtime): void {
  const now = Date.now();
  const due = look(rt.store.root, (db) => db.live(now - SEND_LIMITS.watch)).map((s) => {
    if (s.state === "sending") return now + MINUTE;
    if (s.state === "uncertain") return now + 10 * MINUTE;
    return Math.min(s.next_try ?? now, s.queued_at + SEND_LIMITS.waiting);
  });
  if (!due.length) return;
  const ms = Math.min(...due) - now;
  rt.timers.set("sends", "due", ms > 0 ? Math.min(ms, DAY) : 20 * SECOND, () => {
    void sweepSends(rt);
  });
}

/**
 * One pass over what is due: receipts, bounds, waiting messages, notices, the next timer.
 * `only`: one thread, after an event in it. Errors are logged; the next pass reads the rows.
 */
export async function sweepSends(rt: Runtime, only?: string): Promise<void> {
  if (rt.disposed || !hasSends(rt.store.root)) return;
  const logged = async (what: () => unknown) => {
    try {
      if (!rt.disposed) await what();
    } catch (err) {
      // A copy that was replaced writes nothing: the new one goes on from the rows.
      if (!(err instanceof StoreClosedError)) rt.bb.log.warn(`sends: ${errMessage(err)}`);
    }
  };
  await logged(async () => {
    const threads = look(
      rt.store.root,
      (db) =>
        new Set([
          ...db.live(Date.now() - SEND_LIMITS.watch).map((s) => s.thread),
          // A desk's message that waited behind a send when the plugin stopped.
          ...db
            .threads()
            .filter((t) => only === undefined || t === only)
            .filter((t) => routedOpenFor(rt, t).some((h) => h.task.route?.held)),
        ]),
    );
    if (only !== undefined && !threads.has(only)) return;
    // Before the passes too: one of them may hang in BB.
    rearm(rt);
    await Promise.all(
      [...(only === undefined ? threads : [only])].map((t) =>
        logged(async () => {
          await drive(rt, t);
          rearm(rt);
        }),
      ),
    );
    await logged(() => tell(rt));
  });
}

// ----- the owner's say ---------------------------------------------------------------------

export type Resolution = "arrived" | "resend" | "drop";

/** Settles a send by hand, after one more look at what BB shows. From a terminal only. */
export async function resolveSend(
  rt: Runtime,
  threadId: string | undefined,
  slug: string,
  id: string,
  how: Resolution,
  reason: string,
): Promise<SendView> {
  if (threadId) throw forbidden("Only the owner settles a send, from a terminal.");
  const why = maskSecrets(reason.trim());
  if (!why) throw refuse("Give the reason.", "usage");
  const known = hasSends(rt.store.root) ? look(rt.store.root, (db) => db.send(id)) : null;
  if (known?.slug !== slug) throw refuse(NOT_FOUND, "not_found");
  const view = await inLine(rt, known.thread, async () => {
    const { was, of } = look(rt.store.root, (db) => ({
      was: db.send(id)?.state,
      of: db.attempts(id),
    }));
    const seen = of.length ? await evidence(rt, known.thread, of) : [];
    change(rt.store, (db) => applySeen(db, id, seen, Date.now()));
    return change(rt.store, (db) => {
      const s = db.send(id) as SendRow;
      const now = Date.now();
      // It arrived after all: nothing is left to settle.
      if (s.state === "delivered" && was !== "delivered") return viewOf(db, s);
      if (over(s)) throw refuse(`This send is final: ${s.state}.`, "final");
      const attempts = db.attempts(id);
      const open = attempts.find((a) => a.result === null);
      const e = seen.find((x) => x.a.n === open?.n)?.e.kind;
      if (how === "arrived") {
        if (s.state !== "uncertain")
          throw refuse(
            `Only a send in doubt is marked as arrived; this one is ${s.state}.`,
            "refused",
          );
        const last = attempts.at(-1);
        if (last) db.endAttempt(last, "arrived", now);
        db.setState(id, "delivered", now, { reason: `Marked as arrived by the owner: ${why}` });
      } else if (how === "resend") {
        const clear = (k: Evidence["kind"]) => k === "absent" || k === "rejected";
        if (
          s.state === "sending" ||
          attempts.some((a) => !seen.some((x) => x.a.n === a.n && clear(x.e.kind)))
        )
          throw refuse(
            "Not sent again: BB does not show that the earlier copy is gone.",
            "unsafe_resend",
          );
        if (s.state === "queued")
          throw refuse("It still waits and goes by itself.", "unsafe_resend");
        if (attempts.length >= SEND_LIMITS.attempts)
          throw refuse(`${SEND_LIMITS.attempts} tries were used up.`, "refused");
        db.requeue(id, `The owner asked to send it again: ${why}`, now);
      } else {
        const hangs =
          !!open &&
          now - open.started_at >= SEND_LIMITS.stuck &&
          (e === "queued" || e === "unreadable");
        if (s.state === "sending" && !hangs)
          throw refuse("It is on its way: drop it once it has hung for 30 minutes.", "refused");
        if (open) db.endAttempt(open, "dropped", now);
        db.setState(id, "dropped", now, { reason: `Dropped by the owner: ${why}` });
      }
      return viewOf(db, db.send(id) as SendRow);
    });
  });
  rt.wakeSends();
  return view;
}

// ----- the dispatch hook -------------------------------------------------------------------

interface HookRow {
  sender: string | null;
  origin: string | null;
  by: string;
  text: string;
}

/**
 * The marks this plugin put on the message: issued here, and either its last line or sent by
 * that send's own thread. Any other text with the tag, a quoted send too, is ordinary text.
 */
function marksOf(rt: Runtime, row: HookRow): string[] {
  const found = [...row.text.matchAll(MARK)];
  if (!found.length || !hasSends(rt.store.root)) return [];
  const text = row.text.trimEnd();
  return look(rt.store.root, (db) =>
    found
      .filter((m) => {
        const a = db.attemptOfMark(m[1] as string);
        return !!a && (text.endsWith(m[0]) || a.expect.sender === row.sender);
      })
      .map((m) => m[1] as string),
  );
}

const LAST_MARK =
  /(?:^|\n)<send-attempt>([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})<\/send-attempt>$/;
/** The plugin's own message closes with a mark the store does not know: its row is lost. */
function lostMark(rt: Runtime, row: HookRow & { marks: string[] }): boolean {
  const last = LAST_MARK.exec(row.text.trimEnd())?.[1];
  return row.origin === rt.bb.pluginId && last !== undefined && !row.marks.includes(last);
}

/** The owner's own words, or BB's notice about another thread. An unknown author is neither. */
const ownerOrBb = (row: HookRow) =>
  row.origin === null && (row.by === "system" || (row.by === "user" && row.sender === null));

/**
 * The last check before a message starts a turn, for each message of the group. It also runs
 * inside our own transport, so it takes no line and waits for no other send.
 */
export async function sendDispatch(
  rt: Runtime,
  ctx: MessageDispatchHookContext,
): Promise<MessageDispatchHookDecision | null> {
  try {
    return await judge(rt, ctx);
  } catch (err) {
    rt.bb.log.warn(`send dispatch: ${errMessage(err)}`);
    return {
      action: "wait",
      reason: "The routine's message could not be checked yet.",
      sendAt: Date.now() + 15 * SECOND,
    };
  }
}

async function judge(
  rt: Runtime,
  ctx: MessageDispatchHookContext,
): Promise<MessageDispatchHookDecision | null> {
  const rows: HookRow[] = ctx.queuedMessages.length
    ? ctx.queuedMessages.map((q) => ({
        sender: q.senderThreadId ?? null,
        origin: q.originPluginId ?? null,
        by: q.initiator,
        text: textOf(q.content),
      }))
    : [
        {
          sender: ctx.senderThreadId ?? null,
          origin: ctx.originPluginId ?? null,
          by: ctx.initiator,
          text: textOf(ctx.input.blocks),
        },
      ];
  const own = rows.map((row) => {
    const w = workerTaskOf(rt, row.sender);
    const run = !!w && runSendsItself(rt, w.slug, w.task);
    return {
      ...row,
      marks: marksOf(rt, row),
      // Words of a person or of another agent that quote a mark are no send.
      ours: run || row.origin === rt.bb.pluginId,
      probeRun: run && !!w?.task.routine?.probe,
    };
  });
  if (own.some((row) => row.probeRun && !row.marks.length))
    return {
      action: "reject",
      message: "A run of this routine writes into threads only with `bb agents thread-send`.",
    };
  const stale: MessageDispatchHookDecision = {
    action: "reject",
    message: "This routine message no longer matches its send; nothing was started.",
  };
  if (own.some((row) => lostMark(rt, row))) return stale;
  const marked = own.filter((row) => row.ours && row.marks.length);
  if (!marked.length) return null;
  if (
    own.some((row) => row.ours && row.marks.length !== 1) ||
    // The owner's own words and BB's notices may stand beside a send. An agent's or another
    // plugin's message may not: nothing here approves it.
    own.some((row) => !row.ours && !ownerOrBb(row)) ||
    new Set(marked.map((row) => row.marks[0])).size !== marked.length
  )
    return stale;
  for (const row of marked) {
    const at = look(rt.store.root, (db) => {
      const a = db.attemptOfMark(row.marks[0] as string);
      const s = a && db.send(a.send_id);
      return a && s && a.result === null && db.holds(s, a.n) ? { a, s } : null;
    });
    const x = at?.a.expect;
    const run = ctx.requestedExecution;
    const differs = (want: string | null, got: string | null) => want !== null && want !== got;
    if (
      !at ||
      !x ||
      ctx.attempt !== "start-turn" ||
      ctx.thread.id !== at.s.thread ||
      row.origin !== rt.bb.pluginId ||
      row.sender !== x.sender ||
      payloadOf(row.text) !== x.payload ||
      differs(x.environment, ctx.environment?.id ?? ctx.thread.environmentId ?? null) ||
      differs(x.provider, run.providerId) ||
      differs(x.model, run.model) ||
      differs(x.mode, run.permissionMode)
    )
      return stale;
    if (rt.store.get(at.s.slug)) await loadProbes(rt, at.s.slug);
    const lost = rightsProblem(rt, at.s.slug, at.s.proof, ctx.thread);
    if (!lost) continue;
    // This very attempt is stopped here, so it is known not to have started a turn.
    change(rt.store, (db) => {
      if (!db.holds(at.s, at.a.n)) return;
      db.endAttempt(at.a, "refused", Date.now());
      db.setState(at.s.id, "failed", Date.now(), { reason: `authority changed: ${lost}` });
    });
    rt.wakeSends();
    return stale;
  }
  return marked.length === own.length ? { action: "proceed" } : null;
}
