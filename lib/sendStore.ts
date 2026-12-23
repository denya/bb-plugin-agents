// AGT-606 (D-170): what routines' runs send into the user's threads, in one SQLite file
// shared by all agents: several of them can write to one thread, and the per-agent queue
// cannot order those. SQLite owns a send; no work is made for it.
//
// This module holds no SDK call and imports nothing that sends: lib/send.ts drives it and
// lib/route.ts asks it who holds a thread.

import { chmodSync, closeSync, existsSync, openSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { Store } from "./store.ts";

export type SendState = "queued" | "sending" | "delivered" | "failed" | "uncertain" | "dropped";

/** Taken when the send is admitted; later steps compare with it and never ask for the batch. */
export interface SendProof {
  routine: string;
  rev: number;
  run: string;
  task: string;
  /** The run's own thread. */
  sender: string;
  scope: string;
  probe?: { scope: string; triggerRev: number; approvalKey: string; events: string[] };
  /** The thread the run named; the work's own may be another one by now. */
  to?: string;
  /** Where a thread is opened: the run's own project and environment. */
  open?: { project: string; environment: string };
}

export interface SendRow {
  id: string;
  slug: string;
  key: string;
  text_hash: string;
  text: string;
  /** Null until the thread this send opens is known. */
  thread: string | null;
  open_key: string | null;
  section: string | null;
  title: string;
  events: string[];
  proof: SendProof;
  /** Every run that handed in this send: the first, and later ones with the same key. */
  runs: string[];
  state: SendState;
  reason: string | null;
  next_try: number | null;
  quota_looks: number;
  created_at: number;
  /** When it last joined the line of its thread: at admission, or when the owner resent it. */
  queued_at: number;
  updated_at: number;
  /** The agent's work whose thread this is, and the revision the last attempt opened in it. */
  work_slug: string | null;
  work_ref: string | null;
  work_rev: number | null;
}

/** One thread to open per agent and key: its first send opens it, later ones go into it. */
export interface OpenRow {
  slug: string;
  open_key: string;
  section: string;
  first_send: string;
  ticket: string;
  thread: string | null;
}

export const markLine = (mark: string) => `<send-attempt>${mark}</send-attempt>`;

/** What the dispatch hook must see again; null values were unknown when it was sent. */
export interface Expected {
  sender: string | null;
  payload: string;
  environment: string | null;
  provider: string | null;
  model: string | null;
  mode: string | null;
}

/** How an attempt ended; null while it is open. */
export type AttemptResult =
  | "started"
  | "arrived"
  | "refused"
  | "busy"
  | "uncertain"
  | "dropped"
  | "superseded";

export interface AttemptRow {
  send_id: string;
  n: number;
  mark: string;
  intent_seq: number;
  started_at: number;
  queue_id: string | null;
  request_id: string | null;
  turn_id: string | null;
  result: AttemptResult | null;
  ended_at: number | null;
  expect: Expected;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS sends (
  id TEXT PRIMARY KEY, slug TEXT NOT NULL, key TEXT NOT NULL, text_hash TEXT NOT NULL,
  text TEXT NOT NULL, target_kind TEXT NOT NULL, thread TEXT, open_key TEXT, section TEXT,
  title TEXT, events TEXT NOT NULL, proof TEXT NOT NULL, runs TEXT NOT NULL, state TEXT NOT NULL,
  reason TEXT, next_try INTEGER, quota_looks INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL, queued_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  work_slug TEXT, work_ref TEXT, work_rev INTEGER, UNIQUE (slug, key)
);
CREATE INDEX IF NOT EXISTS sends_thread ON sends (thread, state);
CREATE TABLE IF NOT EXISTS attempts (
  send_id TEXT NOT NULL, n INTEGER NOT NULL, mark TEXT NOT NULL UNIQUE, kind TEXT NOT NULL,
  intent_seq INTEGER NOT NULL, started_at INTEGER NOT NULL, queue_id TEXT, request_id TEXT,
  turn_id TEXT, result TEXT, ended_at INTEGER, expect TEXT NOT NULL, PRIMARY KEY (send_id, n)
);
CREATE TABLE IF NOT EXISTS dest (
  thread TEXT PRIMARY KEY, send_id TEXT NOT NULL, attempt INTEGER NOT NULL, at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS opens (
  slug TEXT NOT NULL, open_key TEXT NOT NULL, section TEXT NOT NULL, first_send TEXT NOT NULL,
  ticket TEXT NOT NULL, thread TEXT, created_at INTEGER NOT NULL, PRIMARY KEY (slug, open_key)
);
CREATE TABLE IF NOT EXISTS outcomes (
  slug TEXT NOT NULL, routine TEXT NOT NULL, event TEXT NOT NULL, kind TEXT NOT NULL,
  send_id TEXT, reason TEXT, run TEXT NOT NULL, at INTEGER NOT NULL,
  PRIMARY KEY (slug, routine, event)
);
CREATE TABLE IF NOT EXISTS checks (
  slug TEXT NOT NULL, input_hash TEXT NOT NULL, executor TEXT NOT NULL, state TEXT NOT NULL,
  result TEXT, missing TEXT, at INTEGER NOT NULL, PRIMARY KEY (slug, input_hash, executor)
);`;

const sendFile = (root: string) => join(root, "delivery.sqlite");

/** Nothing was ever sent this way: the file is not made by asking. */
export const hasSends = (root: string) => existsSync(sendFile(root));

/** One synchronous transaction on a connection of its own: no SDK call fits inside. */
function transact<T>(root: string, begin: string, fn: (db: DeliveryDb) => T): T {
  const path = sendFile(root);
  // Made private before SQLite writes the first page.
  if (!existsSync(path)) closeSync(openSync(path, "a", 0o600));
  chmodSync(path, 0o600);
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA busy_timeout=2000;");
    db.exec(SCHEMA);
    db.exec(begin);
    const result = fn(new DeliveryDb(db));
    db.exec("COMMIT");
    return result;
  } finally {
    // Closing rolls back what was not committed.
    db.close();
  }
}

/** Reads only; also for a copy that no longer owns the folder. */
export const look = <T>(root: string, fn: (db: DeliveryDb) => T): T => transact(root, "BEGIN", fn);

/** Every change: the write lock first, then the check that this copy still owns the folder. */
export const change = <T>(store: Store, fn: (db: DeliveryDb) => T): T =>
  transact(store.root, "BEGIN IMMEDIATE", (db) => {
    store.assertWriter();
    return fn(db);
  });

type Row = Record<string, unknown>;
const sendOf = (r: Row): SendRow => ({
  ...(r as unknown as SendRow),
  events: JSON.parse(String(r.events)),
  proof: JSON.parse(String(r.proof)),
  runs: JSON.parse(String(r.runs)),
});
const attemptOf = (r: Row): AttemptRow => ({
  ...(r as unknown as AttemptRow),
  expect: JSON.parse(String(r.expect)),
});

/** The queries of one transaction. */
export class DeliveryDb {
  constructor(private readonly db: DatabaseSync) {}

  private all(sql: string, ...args: SQLInputValue[]): Row[] {
    return this.db.prepare(sql).all(...args) as Row[];
  }
  private sends(where: string, ...args: SQLInputValue[]): SendRow[] {
    return this.all(`SELECT * FROM sends WHERE ${where}`, ...args).map(sendOf);
  }
  private run(sql: string, ...args: SQLInputValue[]): void {
    this.db.prepare(sql).run(...args);
  }

  send(id: string): SendRow | null {
    return this.sends("id=?", id)[0] ?? null;
  }
  byKey(slug: string, key: string): SendRow | null {
    return this.sends("slug=? AND key=?", slug, key)[0] ?? null;
  }
  /** Sends that something may still happen to, in the order they joined their line. */
  live(watchedSince: number): SendRow[] {
    return this.sends(
      `state IN ('queued','sending') OR (state='uncertain' AND updated_at>?)
       ORDER BY queued_at, rowid`,
      watchedSince,
    );
  }
  /** The line of one thread, first come first served, across agents. */
  waiting(thread: string): SendRow[] {
    return this.sends("thread=? AND state='queued' ORDER BY queued_at, rowid", thread);
  }
  /** Ended without a delivery, for the one notice each gets. */
  ended(since: number): SendRow[] {
    return this.sends("state IN ('failed','uncertain') AND updated_at>?", since);
  }
  to(thread: string): SendRow[] {
    return this.sends("thread=?", thread);
  }
  /** Whether this run handed in any send. */
  sentBy(slug: string, run: string): boolean {
    return this.sends("slug=? AND instr(runs, ?)>0", slug, JSON.stringify(run)).length > 0;
  }
  threads(): string[] {
    return this.all("SELECT DISTINCT thread FROM sends WHERE thread IS NOT NULL").map((r) =>
      String(r.thread),
    );
  }

  attempts(sendId: string): AttemptRow[] {
    return this.all("SELECT * FROM attempts WHERE send_id=? ORDER BY n", sendId).map(attemptOf);
  }
  attemptOfMark(mark: string): AttemptRow | null {
    return this.all("SELECT * FROM attempts WHERE mark=?", mark).map(attemptOf)[0] ?? null;
  }
  holder(thread: string): { send_id: string; attempt: number } | null {
    const r = this.all("SELECT send_id, attempt FROM dest WHERE thread=?", thread)[0];
    return r ? (r as unknown as { send_id: string; attempt: number }) : null;
  }
  /** The attempt is open, and its thread is held for it. */
  holds(send: SendRow, n: number): boolean {
    if (send.state !== "sending") return false;
    // Not known yet: the reservation of its opening is what it holds.
    if (!send.thread) return this.opening(send.slug, send.open_key ?? "")?.first_send === send.id;
    const at = this.holder(send.thread);
    return at?.send_id === send.id && at.attempt === n;
  }

  // ----- threads that sends open -----

  opening(slug: string, key: string): OpenRow | null {
    const r = this.all("SELECT * FROM opens WHERE slug=? AND open_key=?", slug, key)[0];
    return r ? (r as unknown as OpenRow) : null;
  }
  isOpened(thread: string): boolean {
    return this.all("SELECT 1 FROM opens WHERE thread=?", thread).length > 0;
  }
  addOpen(o: Omit<OpenRow, "thread">, now: number): void {
    this.run(
      `INSERT INTO opens (slug, open_key, section, first_send, ticket, thread, created_at)
       VALUES (?, ?, ?, ?, ?, NULL, ?)`,
      o.slug,
      o.open_key,
      o.section,
      o.first_send,
      o.ticket,
      now,
    );
  }
  /** Another send opens the thread: the one before it ended and left none. */
  takeOpen(slug: string, key: string, send: string): void {
    this.run("UPDATE opens SET first_send=? WHERE slug=? AND open_key=?", send, slug, key);
  }
  waitingToOpen(slug: string, key: string): SendRow[] {
    return this.sends(
      "slug=? AND open_key=? AND thread IS NULL AND state='queued' ORDER BY queued_at, rowid",
      slug,
      key,
    );
  }
  /** Every try to open this thread, whichever send made it. */
  openTries(slug: string, key: string): AttemptRow[] {
    return this.all(
      `SELECT a.* FROM attempts a JOIN sends s ON s.id=a.send_id
       WHERE s.slug=? AND s.open_key=? AND a.kind='spawn' ORDER BY a.started_at, a.n`,
      slug,
      key,
    ).map(attemptOf);
  }
  /** The thread is known: once, for good. Its first send, if it is still open, holds it. */
  bindOpen(o: OpenRow, thread: string, now: number): void {
    if (this.opening(o.slug, o.open_key)?.thread !== null) return;
    this.run("UPDATE opens SET thread=? WHERE slug=? AND open_key=?", thread, o.slug, o.open_key);
    this.run(
      "UPDATE sends SET thread=? WHERE slug=? AND open_key=? AND thread IS NULL",
      thread,
      o.slug,
      o.open_key,
    );
    this.run(
      `INSERT OR IGNORE INTO dest (thread, send_id, attempt, at)
       SELECT ?, a.send_id, a.n, ? FROM attempts a JOIN sends s ON s.id=a.send_id
       WHERE s.slug=? AND s.open_key=? AND a.result IS NULL`,
      thread,
      now,
      o.slug,
      o.open_key,
    );
  }

  // ----- threads of agents' work -----

  /** The attempt that is about to go opens this revision. */
  setWork(id: string, w: { slug: string; ref: string }, rev: number): void {
    this.run(
      "UPDATE sends SET work_slug=?, work_ref=?, work_rev=? WHERE id=?",
      w.slug,
      w.ref,
      rev,
      id,
    );
  }
  /** Sends that opened a revision and then ended, or wait again, without an open attempt. */
  leftWork(): SendRow[] {
    return this.sends("work_rev IS NOT NULL AND state IN ('queued','failed','dropped')");
  }
  openMark(send: string): string | null {
    const r = this.all("SELECT mark FROM attempts WHERE send_id=? AND result IS NULL", send)[0];
    return r ? String(r.mark) : null;
  }
  /** The work's thread was replaced: waiting sends, and the one that opened `rev`, go along. */
  moveWork(slug: string, ref: string, rev: number, thread: string): void {
    const rows = this.sends(
      `work_slug=? AND work_ref=? AND thread<>?
       AND (state='queued' OR (state IN ('sending','uncertain') AND work_rev=?))`,
      slug,
      ref,
      thread,
      rev,
    );
    for (const s of rows) {
      this.run("UPDATE sends SET thread=? WHERE id=?", thread, s.id);
      this.run("UPDATE OR IGNORE dest SET thread=? WHERE send_id=?", thread, s.id);
      // The new thread's events are counted from its own start.
      this.run(
        "UPDATE attempts SET intent_seq=0 WHERE send_id=? AND n=(SELECT max(n) FROM attempts WHERE send_id=?)",
        s.id,
        s.id,
      );
    }
  }

  /** A new send, first in state `queued`; `target` is the thread as BB showed it. */
  add(s: {
    id: string;
    slug: string;
    key: string;
    hash: string;
    text: string;
    target: { id: string | null; title?: string | null; sectionId?: string | null };
    openKey: string | null;
    work: { slug: string; ref: string } | null;
    events: string[];
    proof: SendProof;
    now: number;
  }): void {
    this.run(
      `INSERT INTO sends (id, slug, key, text_hash, text, target_kind, thread, open_key,
         work_slug, work_ref, section, title,
         events, proof, runs, state, reason, next_try, created_at, queued_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?)`,
      s.id,
      s.slug,
      s.key,
      s.hash,
      s.text,
      s.openKey ? "open" : "thread",
      s.target.id,
      s.openKey,
      s.work?.slug ?? null,
      s.work?.ref ?? null,
      s.target.sectionId ?? null,
      s.target.title ?? "",
      JSON.stringify(s.events),
      JSON.stringify(s.proof),
      JSON.stringify([s.proof.run]),
      "Waits for its first try.",
      s.now,
      s.now,
      s.now,
      s.now,
    );
  }
  addRun(s: SendRow, run: string): void {
    this.run("UPDATE sends SET runs=? WHERE id=?", JSON.stringify([...s.runs, run]), s.id);
  }
  /** Written once per event: a later run with the same send leaves the first record. */
  claimEvent(o: {
    slug: string;
    routine: string;
    event: string;
    send: string;
    run: string;
    now: number;
  }): void {
    this.run(
      `INSERT OR IGNORE INTO outcomes (slug, routine, event, kind, send_id, run, at)
       VALUES (?, ?, ?, 'send', ?, ?, ?)`,
      o.slug,
      o.routine,
      o.event,
      o.send,
      o.run,
      o.now,
    );
  }
  /** The intent of one attempt, and its hold on the thread; null when it opens one. */
  addAttempt(a: {
    send: string;
    thread: string | null;
    n: number;
    mark: string;
    intentSeq: number;
    expect: Expected;
    now: number;
  }): void {
    this.run(
      `INSERT INTO attempts (send_id, n, mark, kind, intent_seq, started_at, expect)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      a.send,
      a.n,
      a.mark,
      a.thread ? "thread" : "spawn",
      a.intentSeq,
      a.now,
      JSON.stringify(a.expect),
    );
    if (!a.thread) return;
    this.run(
      "INSERT INTO dest (thread, send_id, attempt, at) VALUES (?, ?, ?, ?)",
      a.thread,
      a.send,
      a.n,
      a.now,
    );
  }
  setQueueId(a: AttemptRow, id: string): void {
    this.run("UPDATE attempts SET queue_id=? WHERE send_id=? AND n=?", id, a.send_id, a.n);
  }
  receipt(a: AttemptRow, requestId: string | null, turnId: string | null): void {
    this.run(
      "UPDATE attempts SET request_id=?, turn_id=? WHERE send_id=? AND n=?",
      requestId,
      turnId,
      a.send_id,
      a.n,
    );
  }
  setLooks(id: string, n: number): void {
    this.run("UPDATE sends SET quota_looks=? WHERE id=?", n, id);
  }
  /** The owner sends it again: it joins the end of its thread's line. */
  requeue(id: string, reason: string, now: number): void {
    this.setState(id, "queued", now, { reason, nextTry: now });
    this.run("UPDATE sends SET queued_at=?, quota_looks=0 WHERE id=?", now, id);
  }

  setState(
    id: string,
    state: SendState,
    now: number,
    more: { reason?: string | null; nextTry?: number | null } = {},
  ): void {
    this.run(
      "UPDATE sends SET state=?, reason=?, next_try=?, updated_at=? WHERE id=?",
      state,
      more.reason ?? null,
      more.nextTry ?? null,
      now,
      id,
    );
  }
  endAttempt(a: AttemptRow, result: AttemptResult, now: number): void {
    this.run(
      "UPDATE attempts SET result=?, ended_at=? WHERE send_id=? AND n=?",
      result,
      now,
      a.send_id,
      a.n,
    );
    this.run("DELETE FROM dest WHERE send_id=? AND attempt=?", a.send_id, a.n);
  }

  /** The send that recorded this event for the routine, or an empty id for another outcome. */
  outcome(slug: string, routine: string, event: string): { send_id: string } | null {
    const r = this.all(
      "SELECT send_id FROM outcomes WHERE slug=? AND routine=? AND event=?",
      slug,
      routine,
      event,
    )[0];
    return r ? { send_id: String(r.send_id ?? "") } : null;
  }

  /** The first record of an event for the routine, whatever its kind and run. */
  disposition(
    slug: string,
    routine: string,
    event: string,
  ): { kind: "send" | "none"; reason: string | null } | null {
    const r = this.all(
      "SELECT kind, reason FROM outcomes WHERE slug=? AND routine=? AND event=?",
      slug,
      routine,
      event,
    )[0];
    return r ? (r as unknown as { kind: "send" | "none"; reason: string | null }) : null;
  }
  /** Nothing is sent about this event. A plain insert: a second record is an error. */
  addNone(o: {
    slug: string;
    routine: string;
    event: string;
    reason: string;
    run: string;
    now: number;
  }): void {
    this.run(
      `INSERT INTO outcomes (slug, routine, event, kind, reason, run, at)
       VALUES (?, ?, ?, 'none', ?, ?, ?)`,
      o.slug,
      o.routine,
      o.event,
      o.reason,
      o.run,
      o.now,
    );
  }

  /**
   * Earlier messages to this thread that ended without a delivery and that no delivered
   * message has named yet.
   */
  missing(thread: string, except: string): string[] {
    return this.all(
      `SELECT id FROM sends x WHERE x.thread=?1 AND x.id<>?2 AND x.state IN ('failed','uncertain')
       AND NOT EXISTS (SELECT 1 FROM attempts a JOIN sends s ON s.id=a.send_id
         WHERE s.thread=?1 AND s.id<>x.id AND a.result IN ('started','arrived')
         AND a.started_at>=x.updated_at)
       ORDER BY x.updated_at DESC LIMIT 5`,
      thread,
      except,
    ).map((r) => String(r.id));
  }
}

/**
 * Whether a message that joined the line of this thread at `at` (default: now, behind
 * everything) goes after one of a routine's run: one in flight, or one that waits longer.
 */
export function behindSend(root: string, thread: string, at = Number.POSITIVE_INFINITY): boolean {
  if (!hasSends(root)) return false;
  return look(
    root,
    (db) => db.holder(thread) !== null || db.waiting(thread).some((s) => s.queued_at <= at),
  );
}

/** A send that found no way out in this time is given up. */
export const SEND_WAIT_MAX = 24 * 60 * 60_000;

/** What a message that joins the line of this thread now waits for, or null. */
export function lineAhead(
  root: string,
  thread: string,
): { flying: boolean; reason: string | null; until: number | null } | null {
  if (!hasSends(root)) return null;
  return look(root, (db) => {
    const flying = db.holder(thread) !== null;
    const waiting = db.waiting(thread);
    const last = waiting.at(-1);
    if (!flying && !last) return null;
    return {
      flying,
      reason: waiting[0]?.reason ?? null,
      until: last ? last.queued_at + SEND_WAIT_MAX : null,
    };
  });
}
