import { randomUUID } from "node:crypto";
import { chmodSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Quota } from "./caseQuota.ts";
import type { StepRecord } from "./caseSteps.ts";
import { sha256 } from "./ids.ts";
export type Fact = {
  steps?: string[];
  id: string;
  slug: string;
  routine: string;
  scope: string;
  probe: boolean;
  probeScope?: string;
  triggerRev?: number;
  strict: boolean;
  sender: string;
  text: string;
  version: string;
  source: string;
};
export type Destination = {
  provider: string;
  model: string;
  account: string;
  thread: string;
  reasoning: string;
};
export type Flight = {
  key: string;
  generation: number;
  dest: Destination;
  fact: string;
  cursor: number;
  at: number;
  phase: "creating" | "sending" | "queued" | "processing";
  ticket?: string;
  queueId?: string;
};
export type CaseState = {
  project: string;
  root: string;
  section: string;
  sectionName: string;
  anchorTitle: string;
  env: string;
  host: string;
  mode: "auto" | "full" | "accept-edits";
  generation: number;
  active?: Destination;
  pending: Fact[];
  done: string[];
  flight?: Flight;
  tried: string[];
  history: string[];
  due: number;
  delay: number;
  hold?: string;
  lease?: { token: string; until: number };
};
export type Journal = {
  auth?: Record<string, number>;
  deliveries?: Record<string, { key: string; id: string }[]>;
  paths?: Record<string, "local" | "thread">;
  steps?: Record<string, StepRecord>;
  runs?: Record<string, Record<string, string[]>>;
  cases: Record<string, CaseState>;
  claims: Record<string, string>;
  book: Record<string, { until: number; observed: number; source: string }>;
  cache: Record<string, Quota>;
  refresh: Record<string, number>;
  roots: Record<string, string>;
};
export const keyFor = (...parts: string[]) => sha256(JSON.stringify(parts));
export const caseFile = (root: string) => join(root, "case-delivery.sqlite");
export const retryMs = 300000;
export const NO_BINDING = "Missing binding or execution settings";
export const AMBIGUOUS = "ambiguous binding";
const RESUME_HEAD = "[Case update] Resume only the missing registered steps.";
export const RESUME_TEXT = `${RESUME_HEAD} Use the previous fact in this thread. Never repeat filing or an earlier write. A step that answers insufficient or unavailable is final: report it as not checked with its findings and do not send the same material again.`;
/** A resume request, also one saved by an earlier version with a shorter text. */
export const isResume = (f: Fact) => f.text.startsWith(RESUME_HEAD);
/** AGT-552: no single permanent thread: saved for review, never the sending run's failure. */
export const unbound = (c: CaseState) =>
  !!c.hold && (!c.root || c.hold === NO_BINDING || c.hold === AMBIGUOUS);
/** A step that ended with no receipt: it could not run, or its material was not enough (AGT-561). */
export const ended = (j: Journal, id: string) => {
  const s = j.steps?.[id];
  return !!s && !s.receipt && !!(s.dropped || s.insufficient);
};
/** A step still owed: neither confirmed nor ended without a receipt. */
export const owed = (j: Journal, id: string) => !j.steps?.[id]?.receipt && !ended(j, id);
/**
 * AGT-561: a draft whose independent check ended without a receipt will never be open to
 * write, on either path. It leaves with that reason. A write or a run in doubt stays.
 */
export function dropDependents(j: Journal, now: number) {
  const dropped: string[] = [];
  for (const [id, s] of Object.entries(j.steps ?? {})) {
    if (!owed(j, id) || s.expected || s.ticket || s.busy) continue;
    if (!s.validators?.some((v) => ended(j, v))) continue;
    s.dropped = { reason: "Its independent check ended without a result.", at: now, by: "check" };
    dropped.push(id);
  }
  return dropped;
}

// No SDK call or model execution under a database transaction. A crashed
// process loses the lease, never the persisted creation/send intent.
export function transaction<T>(root: string, fn: (j: Journal) => T) {
  const path = caseFile(root);
  const db = new DatabaseSync(path);
  try {
    chmodSync(path, 0o600);
    db.exec(
      "PRAGMA busy_timeout=2000; CREATE TABLE IF NOT EXISTS journal (id INTEGER PRIMARY KEY, body TEXT NOT NULL); BEGIN IMMEDIATE",
    );
    const row = db.prepare("SELECT body FROM journal WHERE id=1").get();
    const j: Journal = row
      ? JSON.parse(String(row.body))
      : { cases: {}, claims: {}, book: {}, cache: {}, refresh: {}, roots: {} };
    const result = fn(j);
    const body = JSON.stringify(j);
    if (row?.body !== body) db.prepare("INSERT OR REPLACE INTO journal VALUES (1,?)").run(body);
    db.exec("COMMIT");
    return result;
  } finally {
    db.close();
  }
}
export function enqueue(root: string, key: string, initial: CaseState, fact: Fact, run?: string) {
  return transaction(root, (j) => {
    if (run) {
      j.deliveries ??= {};
      j.deliveries[run] ??= [];
      if (!j.deliveries[run].some((x) => x.id === fact.id))
        j.deliveries[run].push({ key, id: fact.id });
    }
    const c = j.cases[key] ?? initial;
    j.cases[key] = c;
    const anchor = keyFor(initial.project, initial.root);
    if (
      !initial.root ||
      (j.roots[anchor] && j.roots[anchor] !== key) ||
      c.root !== initial.root ||
      c.env !== initial.env ||
      c.host !== initial.host ||
      c.anchorTitle !== initial.anchorTitle ||
      c.section !== initial.section ||
      c.mode !== initial.mode
    )
      c.hold = AMBIGUOUS;
    else j.roots[anchor] = key;
    if (initial.hold) c.hold = initial.hold;
    // A dropped step registered again with its evidence is owed again.
    const open = (fact.steps ?? []).filter((id) => owed(j, id));
    if (c.done.includes(fact.id) && !open.length) return "confirmed";
    const queued = c.pending.find((x) => x.id === fact.id);
    if (!queued) c.pending.push(fact);
    else if (open.length) queued.steps = open;
    return c.hold ? "review" : "saved";
  });
}
/**
 * AGT-552: a check sent to a case thread runs only on its saved evidence. Without it
 * every attempt ends the same, so the check leaves the queue with its reason, never a
 * receipt. A draft that depends on it goes too: nothing is written unchecked. An update
 * already delivered, with nothing left to run, leaves the queue as well.
 */
export function dropImpossible(root: string, key: string, now: number) {
  return transaction(root, (j) => {
    const c = j.cases[key];
    if (!c || (c.lease?.until ?? 0) > now) return [];
    const ids = [...new Set(c.pending.flatMap((f) => f.steps ?? []))];
    const dropped: string[] = [];
    const drop = (id: string, reason: string) => {
      j.steps![id]!.dropped = { reason, at: now };
      dropped.push(id);
    };
    const idle = (id: string) => {
      const s = j.steps?.[id];
      // A write or an execution in doubt is reconciled, never dropped.
      return s && s.route === "thread" && owed(j, id) && !s.expected && !s.ticket && !s.busy
        ? s
        : null;
    };
    for (const id of ids) {
      const s = idle(id);
      if (s && !s.evidence) drop(id, "Its evidence was never saved.");
    }
    for (const id of dropDependents(j, now)) if (ids.includes(id)) dropped.push(id);
    // While a turn runs it may still ask for the outcome of a step that has ended.
    if (!c.flight)
      for (const f of c.pending)
        if (f.steps?.length) f.steps = f.steps.filter((id) => !ended(j, id));
    if (!c.flight && !c.hold)
      c.pending = c.pending.filter((f) => {
        if (!isResume(f) || f.steps?.some((id) => owed(j, id))) return true;
        c.done.push(f.id);
        return false;
      });
    return dropped;
  });
}
export function acquire(root: string, key: string, now: number) {
  const token = randomUUID();
  return transaction(root, (j) => {
    const c = j.cases[key];
    if (
      !c ||
      (c.hold && !c.flight) ||
      !c.pending.length ||
      c.due > now ||
      (c.lease?.until ?? 0) > now
    )
      return null;
    // A waiting draft cannot hold its own validator behind it in the case queue.
    if (!c.flight) {
      const needed = new Set(
        c.pending[0]?.steps
          ?.flatMap((id) => j.steps?.[id]?.validators ?? [])
          .filter((id) => owed(j, id)),
      );
      const at = c.pending.findIndex((f) => f.steps?.some((id) => needed.has(id)));
      if (at > 0) c.pending.unshift(...c.pending.splice(at, 1));
    }
    c.lease = { token, until: now + 60000 };
    return token;
  });
}
export function update<T>(
  root: string,
  key: string,
  token: string,
  fn: (c: CaseState, j: Journal) => T,
  now = Date.now(),
) {
  return transaction(root, (j) => {
    const c = j.cases[key];
    if (!c || c.lease?.token !== token || c.lease.until <= now)
      throw new Error("Case delivery lease expired");
    return fn(c, j);
  });
}
export function defer(c: CaseState, now: number, reset?: number) {
  c.delay = reset ? 0 : Math.min(1800000, Math.max(retryMs, c.delay * 2));
  c.due = reset ?? now + c.delay;
  c.tried = [];
}
export function settle(
  c: CaseState,
  j: Journal,
  flight: Flight,
  now: number,
  result: "done" | "blocked" | "uncertain",
  until?: number,
  modelOnly = false,
) {
  if (
    c.flight?.key !== flight.key ||
    c.generation !== flight.generation ||
    c.pending[0]?.id !== flight.fact
  )
    return false;
  const a = flight.dest.account;
  if (result === "blocked") {
    const scope = modelOnly ? keyFor(a, flight.dest.model) : a;
    j.book[scope] = {
      until: Math.max(until ?? now + retryMs, j.book[scope]?.until ?? 0),
      observed: now,
      source: "turn",
    };
    c.tried.push(keyFor(flight.dest.provider, flight.dest.model));
  } else if (result === "done") {
    c.done.push(flight.fact);
    c.pending.shift();
    c.delay = 0;
    c.tried = [];
  } else c.hold = "Unconfirmed outcome. Check the case before retrying.";
  if (j.claims[a] === flight.key) delete j.claims[a];
  delete c.flight;
  c.due = 0;
  return true;
}
