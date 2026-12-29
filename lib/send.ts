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
import { workerModelOf } from "./ops.ts";
import { pauseReason } from "./pause.ts";
import { spawnModeFor } from "./permission.ts";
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
import { errMessage, httpStatus, type Runtime, type Sdk, type WorkerFileItem } from "./runtime.ts";
import { maskSecrets, scrub } from "./scrub.ts";
import {
  type AttemptRow,
  change,
  type DeliveryDb,
  type Expected,
  hasSends,
  look,
  markLine,
  SEND_WAIT_MAX,
  type SendProof,
  type SendRow,
  type SendState,
} from "./sendStore.ts";
import type { TextItem } from "./stateblock.ts";
import { StoreClosedError } from "./store.ts";
import { askLine } from "./threadMessage.ts";
import type { Routine, Task } from "./types.ts";
import { DeliveryError } from "./workBrief.ts";
import {
  closeUnbegun,
  holdsRevision,
  openRevision,
  planRevisionInput,
  restoreWork,
  sendToWorkThread,
  syncWorkMode,
  type WorkRef,
  workAt,
  workBusy,
} from "./workSend.ts";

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
const OPEN_TITLE_MAX = 200;
/** What BB keeps on a thread that a send opened. */
const OPEN_ROLE = "send-open";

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

/** Where a send goes: a thread as BB shows it, one it opens in a section, or a work's thread. */
interface Aim {
  /** Null: BB has none. */
  thread: Thread | null;
  /** The section to open in, while the thread is not known. */
  opening?: string | undefined;
  /** The work it was addressed to. */
  work?: WorkRef | null;
}
const aimOf = (s: SendRow, thread: Thread | null): Aim => ({
  thread,
  ...(s.thread ? {} : { opening: s.section ?? "" }),
  work: s.work_slug && s.work_ref ? { slug: s.work_slug, ref: s.work_ref } : null,
});

/** The work a send was addressed to, as it is now. */
const workTask = (rt: Runtime, s: SendRow): Task | undefined =>
  s.work_slug && s.work_ref && rt.store.get(s.work_slug)
    ? rt.store.task(s.work_slug, s.work_ref)
    : undefined;

function targetProblem(
  rt: Runtime,
  slug: string,
  r: Routine,
  t: Thread,
  opened: boolean,
  meant: WorkRef | null,
): string | null {
  const work = workAt(rt, t.id);
  if (meant && (work?.slug !== meant.slug || work.ref !== meant.ref))
    return "That thread is no longer the thread of that work, or the work is over.";
  const why = whyNotSendable(t, work ? new Set() : internalThreadIds(rt));
  if (why) return why;
  if (!work) {
    if (t.parentThreadId) return "That thread is a child of another thread.";
    if (!opened && t.originPluginId && t.originPluginId !== "session-history")
      return "That thread belongs to a plugin, not to the user.";
    for (const s of rt.store.slugs())
      for (const task of rt.store.get(s)?.tasks.tasks ?? [])
        if (task.matter?.prev?.includes(t.id) || task.attempts?.some((a) => a.threadId === t.id))
          return "That thread is an earlier thread of an agent's work.";
  }
  if (outsideThreadCircle(rt, slug, t.id)) return "That thread is outside this agent's circle.";
  const owner = boundAgent(rt, t.id);
  if (owner && owner !== slug && owner !== work?.slug)
    return "That thread belongs to another agent.";
  return outsideSendRules(r, t);
}

/**
 * What changed since the send was admitted, or null: the routine, its probe and the thread
 * are compared with the proof. The run's batch being settled is not a change (D-181).
 * The probes file must have been loaded. "none": nothing is sent, so no thread is judged.
 */
function rightsProblem(
  rt: Runtime,
  db: DeliveryDb,
  slug: string,
  proof: SendProof,
  aim: Aim | "none",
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
  if (aim === "none") return null;
  const t = aim.thread;
  if (aim.opening !== undefined) {
    if (r.threadSendTargets?.length) return "a routine with a list of threads opens none";
    if (!r.sendSections?.some((x) => x.section === aim.opening && x.mayOpen))
      return "the routine may not open threads in that section";
    if (!t) return null;
  }
  if (!t) return "That thread does not exist.";
  const opened = aim.opening !== undefined || db.isOpened(t.id);
  return targetProblem(rt, slug, r, t, opened, aim.work ?? null);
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
  /** Null until the thread it opens is known. */
  thread: string | null;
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
  a: {
    key: string;
    file: string;
    events: readonly string[];
    /** One of the two: a thread, or the key, section and title of one to open. */
    to?: string | undefined;
    open?: string | undefined;
    section?: string | undefined;
    title?: string | undefined;
  },
): Promise<SendView> {
  const openKey = a.open?.trim() || null;
  const title = a.title?.trim() ?? "";
  const section = a.section?.trim() ?? "";
  if (
    a.open === undefined
      ? !a.to?.trim() || a.section !== undefined || a.title !== undefined
      : !openKey || !section || !title || a.to !== undefined
  )
    throw refuse("Give either --to, or --open with --section and --title.", "usage");
  if (openKey && !/^\S{1,200}$/.test(openKey))
    throw refuse("Give an open key of 1 to 200 characters without spaces.", "usage");
  if (title.length > OPEN_TITLE_MAX)
    throw refuse(`Give a title of at most ${OPEN_TITLE_MAX} characters.`, "usage");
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
  const known = openKey
    ? hasSends(rt.store.root)
      ? (look(rt.store.root, (db) => db.opening(slug, openKey))?.thread ?? null)
      : null
    : (a.to ?? null);
  const target = known ? await threadNow(rt, known) : null;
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
      ...(openKey
        ? { open: { project: task.projectId ?? "", environment: task.environmentId ?? "" } }
        : { to: a.to }),
    };
    const work = !openKey && target ? workAt(rt, target.id) : null;
    const opens = openKey && !known;
    const problem =
      task.state === "running"
        ? (rightsProblem(rt, db, slug, proof, {
            thread: target,
            work,
            ...(opens ? { opening: section } : {}),
          }) ??
          (opens && !(task.projectId && task.environmentId)
            ? "the run has no environment to reuse"
            : null))
        : "the run is no longer running";
    const now = Date.now();
    const hash = sha256(text);
    const o = openKey ? db.opening(slug, openKey) : null;
    if (o && (o.section !== section || db.send(o.first_send)?.title !== title))
      throw refuse(
        "That open key already names a thread with another section or title.",
        "open_conflict",
      );
    const same = db.byKey(slug, key);
    if (
      same &&
      (same.text_hash !== hash ||
        same.open_key !== openKey ||
        (!openKey && a.to !== same.proof.to && a.to !== same.thread) ||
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
    if (!same) {
      db.add({
        id,
        slug,
        key,
        hash,
        text,
        target: openKey
          ? { id: o?.thread ?? null, sectionId: section, title }
          : { id: a.to as string, sectionId: target?.sectionId, title: target?.title },
        openKey,
        work,
        events,
        proof,
        now,
      });
      if (openKey && !o)
        db.addOpen({ slug, open_key: openKey, section, first_send: id, ticket: randomUUID() }, now);
    } else if (!same.runs.includes(run.run)) db.addRun(same, run.run);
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
    const problem = rightsProblem(rt, db, slug, proof, "none");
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

/** The name of the line a send stands in: its thread, or the opening of one. */
const lineOf = (s: SendRow) => s.thread ?? `open ${s.slug} ${s.open_key}`;
interface Opening {
  slug: string;
  key: string;
}
/** Neither a slug nor a key holds a space, and no thread id does. */
function openingOf(line: string): Opening | null {
  const [word, slug, key] = line.split(" ");
  return word === "open" && slug && key ? { slug, key } : null;
}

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
  applyAll(rt, whileMoving(rt, await evidence(rt, thread, of)));
}

function applyAll(rt: Runtime, seen: readonly Seen[]): void {
  change(rt.store, (db) => {
    for (const id of new Set(seen.map((x) => x.a.send_id)))
      applySeen(
        db,
        id,
        seen.filter((x) => x.a.send_id === id),
        Date.now(),
      );
  });
}

/**
 * A piece of work goes on by itself after a limit or an error, maybe in a new thread: that its
 * old thread lacks the message then proves nothing.
 */
const whileMoving = (rt: Runtime, seen: Seen[]): Seen[] =>
  look(rt.store.root, (db) =>
    seen.map((x) => {
      const s = x.e.kind === "absent" ? db.send(x.a.send_id) : null;
      const task = s ? workTask(rt, s) : undefined;
      return s && holdsRevision(task, s.id, s.work_rev) && (task.recovery || !task.threadId)
        ? { a: x.a, e: { kind: "unreadable" } }
        : x;
    }),
  );

/** Threads that carry the ticket of an opening; undefined when BB could not be read. */
async function threadsOfTicket(rt: Runtime, ticket: string): Promise<string[] | undefined> {
  try {
    return (await rt.ownThreadMetadata())
      .filter((m) => m.metadata.ticket === ticket)
      .map((m) => m.threadId);
  } catch (err) {
    rt.bb.log.warn(`send ticket search failed: ${errMessage(err)}`);
    return undefined;
  }
}

/**
 * Looks for the thread of an opening by its ticket and binds it. True only when none can
 * exist: nothing was tried yet, or BB was read and shows none. In its line.
 */
async function settleOpening(rt: Runtime, { slug, key }: Opening): Promise<boolean> {
  const { o, of } = look(rt.store.root, (db) => ({
    o: db.opening(slug, key),
    of: db.openTries(slug, key),
  }));
  if (!o || o.thread || !of.length) return !o?.thread;
  const found = await threadsOfTicket(rt, o.ticket);
  if (!found?.length) {
    const kind = found ? "absent" : "unreadable";
    applyAll(
      rt,
      of.map((a) => ({ a, e: { kind } })),
    );
    return !!found;
  }
  let thread = found[0] as string;
  // Two carry it only after the owner had it sent again: the one with the message counts.
  if (found.length > 1)
    for (const id of found)
      if ((await evidence(rt, id, of)).some((x) => x.e.kind !== "absent")) {
        thread = id;
        break;
      }
  change(rt.store, (db) => db.bindOpen(o, thread, Date.now()));
  // Its sends stand in the thread's own line from here.
  rt.wakeSends();
  return false;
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

/** Who opens the thread: the send that reserved it, or the next one when that one is over. */
function nextToOpen(db: DeliveryDb, { slug, key }: Opening, none: boolean): { send?: SendRow } {
  const o = db.opening(slug, key);
  const first = o && !o.thread && none ? db.send(o.first_send) : null;
  if (first?.state === "queued") return { send: first };
  const next = db.waitingToOpen(slug, key)[0];
  // One in doubt keeps the place: a second thread must not appear beside its own.
  return next && (first?.state === "failed" || first?.state === "dropped") ? { send: next } : {};
}

type Input = (TextItem | WorkerFileItem)[];
interface Flight {
  send: SendRow;
  n: number;
  input: Input;
  sender: string | null;
  /** It opens a thread: the call that does. */
  spawn?: Parameters<Sdk["threads"]["spawn"]>[0];
  /** It opened a revision of this work: what the work was before, and right after. */
  work?: WorkRef & { task: Pick<Task, "model" | "reasoning">; before: Task; after: string };
}
type Step = { desk: string } | { flight: Flight };

const changed = (why: string) => `authority changed: ${why}`;
const NO_ANSWER = "BB did not show the thread.";

/** Two ways a try ends before it began. */
function outs(rt: Runtime, s: SendRow) {
  return {
    /** Nothing went out and no attempt is spent. */
    wait: (reason: string, ms: number, quotaLooks: number): null => {
      change(rt.store, (db) => {
        const cur = db.send(s.id);
        if (cur?.state !== "queued" || cur.queued_at !== s.queued_at) return;
        db.setState(s.id, "queued", Date.now(), { reason, nextTry: Date.now() + ms });
        db.setLooks(s.id, quotaLooks);
      });
      return null;
    },
    fail: (db: DeliveryDb, reason: string) => {
      if (db.send(s.id)?.state === "queued") db.setState(s.id, "failed", Date.now(), { reason });
      return "again" as const;
    },
  };
}

/** The limit of the provider: undefined when the message may go, else how the try ended. */
async function quotaStop(
  rt: Runtime,
  s: SendRow,
  host: string | null,
  provider: string,
  model: string | undefined,
): Promise<"again" | null | undefined> {
  const { wait, fail } = outs(rt, s);
  // One look at a time: two at once read each other's lock as "unknown".
  const quota = model
    ? await inLine(rt, "quota", () => rt.targetQuota(host, provider, model))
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
  return undefined;
}

/** The run's own thread, while BB still has it; undefined when BB did not say. */
async function senderNow(rt: Runtime, s: SendRow): Promise<string | null | undefined> {
  const t = await threadNow(rt, s.proof.sender);
  return t === undefined ? undefined : t && !t.deletedAt ? t.id : null;
}

/**
 * Writes the intent down, or says why not. Nothing is awaited from here to the commit: a pause
 * or an edit is seen now or by the hook.
 */
function commitAttempt(
  rt: Runtime,
  s: SendRow,
  a: {
    aim: Aim;
    next: (db: DeliveryDb) => SendRow | undefined;
    intentSeq: number;
    expect: Omit<Expected, "payload">;
    input: (text: string, mark: string) => Input;
    /** An input made before the commit, for exactly this line about missing messages. */
    planned?: { mark: string; lead: string; input: Input };
    also?: (db: DeliveryDb) => void;
  },
): Flight | "again" {
  const { fail } = outs(rt, s);
  return change(rt.store, (db) => {
    const cur = db.send(s.id);
    if (cur?.state !== "queued" || cur.queued_at !== s.queued_at || cur.thread !== s.thread)
      return "again";
    const why = rightsProblem(rt, db, cur.slug, cur.proof, a.aim);
    if (why) return fail(db, changed(why));
    if (a.next(db)?.id !== s.id) return "again";
    const n = db.attempts(s.id).length + 1;
    if (n > SEND_LIMITS.attempts) return fail(db, `${SEND_LIMITS.attempts} tries were used up.`);
    const mark = a.planned?.mark ?? randomUUID();
    const lead = missingLine(db, cur);
    if (a.planned && a.planned.lead !== lead) return "again";
    const input = a.planned?.input ?? a.input([...(lead ? [lead] : []), cur.text].join("\n"), mark);
    const expect: Expected = { ...a.expect, payload: payloadOf(textOf(input)) };
    const now = Date.now();
    a.also?.(db);
    const { intentSeq } = a;
    db.addAttempt({ send: s.id, thread: cur.thread, n, mark, intentSeq, expect, now });
    db.setState(s.id, "sending", now);
    db.setLooks(s.id, 0);
    return { send: cur, n, input, sender: expect.sender };
  });
}
function missingLine(db: DeliveryDb, s: SendRow): string {
  const missing = s.thread ? db.missing(s.thread, s.id) : [];
  return missing.length
    ? `An earlier message to this thread may be missing (send ${missing.join(", ")}).`
    : "";
}
const plainInput = (text: string, mark: string): Input => [
  { type: "text", text: `${text}\n\n${markLine(mark)}`, mentions: [] },
];

/** Takes the thread for this send and writes the intent down; "again" when things moved. */
async function claim(rt: Runtime, s: SendRow, thread: string): Promise<Flight | "again" | null> {
  const { slug } = s;
  const { wait, fail } = outs(rt, s);
  if (rt.store.get(slug)) await loadProbes(rt, slug);
  if (workTask(rt, s)?.threadId === null)
    return wait("The work is moving to a new thread.", SEND_LIMITS.retry, s.quota_looks);
  const before = await threadNow(rt, thread);
  if (before === undefined) return wait(NO_ANSWER, SEND_LIMITS.retry, s.quota_looks);
  const lost = look(rt.store.root, (db) => rightsProblem(rt, db, slug, s.proof, aimOf(s, before)));
  if (lost || !before) return change(rt.store, (db) => fail(db, changed(lost ?? "")));

  const work = workAt(rt, thread);
  const taskNow = () => (work ? rt.store.task(work.slug, work.ref) : undefined);
  const early = taskNow();
  const busy = work && early ? workBusy(rt, work.slug, early, before) : null;
  if (busy) return wait(busy, SEND_LIMITS.retry, s.quota_looks);

  const options = await rt.sdk.threads
    .defaultExecutionOptions({ threadId: thread })
    .catch(() => null);
  const env = before.environmentId
    ? await rt.sdk.environments.get({ environmentId: before.environmentId }).catch(() => null)
    : null;
  const model = early?.model ?? options?.model;
  const stop = await quotaStop(rt, s, env?.hostId ?? null, before.providerId, model);
  if (stop !== undefined) return stop;
  const sender = await senderNow(rt, s);

  const take = async (task?: Task): Promise<Flight | "again" | null> => {
    let planned: { mark: string; lead: string; input: Input } | undefined;
    if (work && task) {
      // Made before the commit: a long text is uploaded, and nothing may be awaited in there.
      const mark = randomUUID();
      const lead = look(rt.store.root, (db) => missingLine(db, s));
      const name = rt.store.get(slug)?.agent.name ?? slug;
      try {
        const { input } = await planRevisionInput(
          rt,
          task,
          s.text,
          markLine(mark),
          askLine(name, s.text),
          lead,
        );
        planned = { mark, lead, input };
      } catch (err) {
        if (!(err instanceof DeliveryError)) throw err;
        return wait(
          `Could not send the update to «${scrub(task.title)}» because ${err.reason}.`,
          SEND_LIMITS.retry,
          0,
        );
      }
    }
    const intentSeq = await rt.newestSeq(thread);
    const target = await threadNow(rt, thread);
    if (intentSeq === null || target === undefined || sender === undefined)
      return wait(NO_ANSWER, SEND_LIMITS.retry, 0);
    const reason = work && task && target ? workBusy(rt, work.slug, task, target) : null;
    if (reason) return wait(reason, SEND_LIMITS.retry, 0);
    return commitAttempt(rt, s, {
      aim: { ...aimOf(s, target), ...(work ? { work } : {}) },
      next: (db) => nextUp(rt, db, thread).send,
      intentSeq,
      expect: {
        sender,
        environment: target?.environmentId ?? null,
        provider: target?.providerId ?? null,
        model: model ?? null,
        mode: options?.permissionMode ?? null,
      },
      input: plainInput,
      ...(planned ? { planned } : {}),
      ...(work && task ? { also: (db) => db.setWork(s.id, work, task.revision + 1) } : {}),
    });
  };
  if (!work) return take();
  // The owner's queue: the free slot, the attempt and the saved revision are one step for that
  // agent. The message itself goes out after it, so a slow BB holds nobody's queue.
  return rt.store.run(work.slug, async () => {
    const task = taskNow();
    if (!task || rt.disposed) return null;
    await syncWorkMode(rt, thread, task);
    const flight = await take(task);
    if (!flight || flight === "again") return flight;
    const old = structuredClone(task);
    const was = openRevision(task, s.text);
    task.sentUpdate = { revision: task.revision, send: s.id, was };
    await rt.store.saveTasks(work.slug);
    const { model, reasoning } = task;
    return {
      ...flight,
      work: { ...work, task: { model, reasoning }, before: old, after: JSON.stringify(task) },
    };
  });
}

/** The same for a send that opens its thread: everything about it is written before BB hears. */
async function claimOpening(
  rt: Runtime,
  s: SendRow,
  at: Opening,
): Promise<Flight | "again" | null> {
  const { slug } = s;
  const { wait, fail } = outs(rt, s);
  const failed = (reason: string) => change(rt.store, (db) => fail(db, reason));
  const rec = rt.store.get(slug);
  if (rec) await loadProbes(rt, slug);
  const lost = look(rt.store.root, (db) => rightsProblem(rt, db, slug, s.proof, aimOf(s, null)));
  if (lost || !rec) return failed(changed(lost ?? "the agent is gone"));
  const place = s.proof.open;
  if (!place?.environment) return failed("The run left no environment to open the thread in.");
  const env = await rt.sdk.environments
    .get({ environmentId: place.environment })
    .catch((err: unknown) => (httpStatus(err) === 404 ? null : undefined));
  if (env === undefined)
    return wait("BB did not show the run's environment.", SEND_LIMITS.retry, s.quota_looks);
  if (env?.status !== "ready") return failed("The run's environment is no longer there.");

  const { providerId, model, reasoningLevel } = workerModelOf(rt, rec.agent);
  const mode = await spawnModeFor(rt, providerId, model, rt.settings.workerPermissionMode);
  if ("error" in mode) return failed(mode.error);
  const stop = await quotaStop(rt, s, env.hostId, providerId, model);
  if (stop !== undefined) return stop;
  const sender = await senderNow(rt, s);
  if (sender === undefined) return wait(NO_ANSWER, SEND_LIMITS.retry, 0);

  const flight = commitAttempt(rt, s, {
    aim: aimOf(s, null),
    next: (db) => nextToOpen(db, at, true).send,
    intentSeq: 0,
    expect: {
      sender,
      environment: place.environment,
      provider: providerId,
      model,
      mode: mode.permissionMode,
    },
    input: plainInput,
    also: (db) => db.takeOpen(at.slug, at.key, s.id),
  });
  if (flight === "again") return flight;
  const o = look(rt.store.root, (db) => db.opening(at.slug, at.key));
  return {
    ...flight,
    spawn: {
      projectId: place.project,
      environment: { type: "reuse", environmentId: place.environment },
      sectionId: s.section,
      visibility: "visible",
      title: s.title,
      providerId,
      model,
      ...(reasoningLevel ? { reasoningLevel } : {}),
      permissionMode: mode.permissionMode,
      ...(mode.sessionOptions ? { sessionOptions: mode.sessionOptions } : {}),
      ...(sender ? { senderThreadId: sender } : {}),
      pluginMetadata: { role: OPEN_ROLE, agent: slug, ticket: o?.ticket ?? "" },
      input: flight.input,
    },
  };
}

/** The one call that sends. Outside the thread's line: it may take as long as it takes. */
async function transport(rt: Runtime, f: Flight): Promise<void> {
  const { id, open_key } = f.send;
  const to = { threadId: f.send.thread ?? "", sender: f.sender, input: f.input };
  let queueId: string | null = null;
  let refusal: unknown = null;
  try {
    if (f.spawn) {
      const { id: thread } = await rt.sdk.threads.spawn(f.spawn);
      change(rt.store, (db) => {
        const o = db.opening(f.send.slug, open_key ?? "");
        if (o) db.bindOpen(o, thread, Date.now());
      });
      rt.wakeSends();
    } else {
      const res = await (f.work ? sendToWorkThread(rt, f.work.task, to) : sendOnce(rt, to));
      if (res.delivery === "queued") queueId = res.queuedMessage.id;
    }
  } catch (err) {
    // Anything but a clear no may have gone out: only the thread's own events tell.
    if (!definiteRefusal(err)) {
      rt.bb.log.warn(`send ${id}: no acknowledgement: ${errMessage(err)}`);
      return;
    }
    refusal = err;
  }
  if (!f.work) return settleTransport(rt, f, queueId, refusal);
  const w = f.work;
  // In the owner's queue: what the refusal says about the send and about the work is one step.
  await rt.store.run(w.slug, async () => {
    settleTransport(rt, f, queueId, refusal);
    const task = rt.store.task(w.slug, w.ref);
    if (!task || !holdsRevision(task, id, w.before.revision + 1)) return;
    if (!refusal)
      await rt.taskEntry(w.slug, task, "started", `${task.ref}:${task.revision}:started`);
    else {
      // Nothing went in: the work is as it was, with its earlier permissions, unless something
      // else has touched it since.
      if (JSON.stringify(task) === w.after) restoreWork(task, w.before);
      else if (task.state === "running") closeUnbegun(task, task.sentUpdate.was);
      await rt.store.saveTasks(w.slug);
    }
    rt.signal(w.slug, "task");
  });
}

function settleTransport(rt: Runtime, f: Flight, queueId: string | null, refusal: unknown): void {
  const { id } = f.send;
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
async function prepare(rt: Runtime, line: string, released: Set<string>): Promise<Step | null> {
  const at = openingOf(line);
  const none = at ? await settleOpening(rt, at) : false;
  if (!at) await settle(rt, line);
  while (!rt.disposed) {
    const now = Date.now();
    const next = change(rt.store, (db): ReturnType<typeof nextUp> => {
      const waiting = () => (at ? db.waitingToOpen(at.slug, at.key) : db.waiting(line));
      for (const s of waiting())
        if (now - s.queued_at >= SEND_LIMITS.waiting)
          db.setState(s.id, "failed", now, { reason: `waited 24 h: ${s.reason}` });
      const up = at ? nextToOpen(db, at, none) : nextUp(rt, db, line);
      for (const s of waiting())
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
    const flight = await (at ? claimOpening(rt, s, at) : claim(rt, s, line));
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
      ...(s.thread ? { link: { threadId: s.thread, title } } : {}),
      eventKey: `send:${s.id}:${s.queued_at}:${s.state}`,
    });
  }
}

/**
 * A send that opened a revision of some work and then ended without a turn, or waits again:
 * the work goes back to how it had ended and its slot is free. A later revision, and one whose
 * thread works, is left alone.
 */
async function releaseWorks(rt: Runtime): Promise<void> {
  for (const s of look(rt.store.root, (db) => db.leftWork())) {
    const slug = s.work_slug;
    const left = () => {
      const task = workTask(rt, s);
      return holdsRevision(task, s.id, s.work_rev) && task.state === "running" ? task : null;
    };
    if (!slug || !left()) continue;
    await rt.store.run(slug, async () => {
      const id = left()?.threadId;
      const t = id ? await threadNow(rt, id) : undefined;
      // Read again: the send may have been taken up once more meanwhile.
      const state = look(rt.store.root, (db) => db.send(s.id))?.state;
      const task = left();
      if (!task || t === undefined || state !== s.state) return;
      if (t && !["idle", "error"].includes(t.status)) return;
      closeUnbegun(task, task.sentUpdate.was);
      await rt.store.saveTasks(slug);
      rt.signal(slug, "task");
      await rt.drain(slug);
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
          ...db.live(Date.now() - SEND_LIMITS.watch).map(lineOf),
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
    await logged(() => releaseWorks(rt));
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
  const first = hasSends(rt.store.root) ? look(rt.store.root, (db) => db.send(id)) : null;
  if (first?.slug !== slug) throw refuse(NOT_FOUND, "not_found");
  // The thread it opened may be there by now: then that thread is asked.
  const at = openingOf(lineOf(first));
  if (at) await inLine(rt, lineOf(first), () => settleOpening(rt, at));
  const known = at ? (look(rt.store.root, (db) => db.send(id)) ?? first) : first;
  const view = await inLine(rt, lineOf(known), async () => {
    const { was, o, of } = look(rt.store.root, (db) => ({
      was: at ? first.state : db.send(id)?.state,
      o: known.thread ? null : db.opening(slug, known.open_key ?? ""),
      of: db.attempts(id),
    }));
    const show = async (): Promise<Seen[]> => {
      if (known.thread) return whileMoving(rt, await evidence(rt, known.thread, of));
      const found = o ? await threadsOfTicket(rt, o.ticket) : undefined;
      const kind = found && !found.length ? "absent" : "unreadable";
      return of.map((a) => ({ a, e: { kind } }));
    };
    const seen = of.length ? await show() : [];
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
  // Given up, or about to go once more: the revision it had opened ends here.
  await releaseWorks(rt);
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
        if (!a) return false;
        // The work's own recovery carries the mark so that its start counts; it is no copy of
        // the send, and goes by the rules of any message to that work.
        if (
          row.sender === null &&
          row.origin === rt.bb.pluginId &&
          db.send(a.send_id)?.work_rev &&
          payloadOf(row.text) !== a.expect.payload
        )
          return false;
        return text.endsWith(m[0]) || a.expect.sender === row.sender;
      })
      .map((m) => m[1] as string),
  );
}

const LAST_MARK =
  /(?:^|\n)<send-attempt>([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})<\/send-attempt>$/;
/** The plugin's own message closes with a mark the store does not know: its row is lost. */
function lostMark(rt: Runtime, row: HookRow): boolean {
  const last = LAST_MARK.exec(row.text.trimEnd())?.[1];
  if (row.origin !== rt.bb.pluginId || last === undefined) return false;
  return !hasSends(rt.store.root) || !look(rt.store.root, (db) => db.attemptOfMark(last));
}

/** For a send into work: only the revision it opened, still under way, may take it. */
function revisionProblem(rt: Runtime, s: SendRow): string | null {
  if (s.work_rev === null) return null;
  const task = workTask(rt, s);
  return holdsRevision(task, s.id, s.work_rev) && ["running", "starting"].includes(task.state)
    ? null
    : "the work has moved on";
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
    const intent = ctx.environmentIntent?.kind === "environment" ? ctx.environmentIntent : null;
    const environment =
      ctx.environment?.id ?? ctx.thread.environmentId ?? intent?.environmentId ?? null;
    const differs = (want: string | null, got: string | null) => want !== null && want !== got;
    if (
      !at ||
      !x ||
      ctx.attempt !== "start-turn" ||
      (at.s.thread !== null && ctx.thread.id !== at.s.thread) ||
      row.origin !== rt.bb.pluginId ||
      row.sender !== x.sender ||
      payloadOf(row.text) !== x.payload ||
      differs(x.environment, environment) ||
      differs(x.provider, run.providerId) ||
      differs(x.model, run.model) ||
      differs(x.mode, run.permissionMode)
    )
      return stale;
    const { s } = at;
    if (rt.store.get(s.slug)) await loadProbes(rt, s.slug);
    // The thread is new and nobody told us its id yet: BB's own note on it says whose it is.
    // A read that fails throws, and the message waits.
    const note = s.thread
      ? null
      : await rt.sdk.threads.getPluginMetadata({ threadId: ctx.thread.id });
    const lost =
      look(rt.store.root, (db) => rightsProblem(rt, db, s.slug, s.proof, aimOf(s, ctx.thread))) ??
      revisionProblem(rt, s);
    if (note) {
      const mine = change(rt.store, (db) => {
        const o = db.opening(s.slug, s.open_key ?? "");
        const now = db.send(s.id);
        if (!o || !now || !db.holds(now, at.a.n) || now.thread)
          return now?.thread === ctx.thread.id;
        if (note.role !== OPEN_ROLE || note.ticket !== o.ticket) return false;
        // Bound here, before the turn: no other thread can take the place any more.
        if (!lost) db.bindOpen(o, ctx.thread.id, Date.now());
        return true;
      });
      if (!mine) return stale;
    }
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
