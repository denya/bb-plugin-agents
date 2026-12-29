import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { StepRecord } from "./caseSteps.ts";
import { keyFor, type State, transaction as stateTransaction, useStateFile } from "./stateDb.ts";

export { keyFor };
export const caseFile = (root: string) => join(root, "case-delivery.sqlite");
useStateFile(caseFile);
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
  /** The source event, to know one fact saved in two records of a case. */
  event?: string;
  /** AGT-563: the fact itself, kept when `text` became a resume request. */
  original?: string;
  /** A turn on it ended early: "elsewhere" once the case moved, so the new thread learns of it. */
  begun?: "here" | "elsewhere";
  /** When it was saved. */
  at?: number;
  /** AGT-598: turns in a row that ended with these same records still owed. */
  stalled?: { records: string; turns: number };
};
/** AGT-572: an update taken out of the queue with its reason. Never counted as delivered. */
export type Released = {
  fact: Fact;
  reason: ReleaseReason;
  at: number;
  /** Put back into the queue of this other case: the entry only remembers the event. */
  movedTo?: string;
};
export const RELEASE = {
  "no-case": "they belong to no case yet",
  handled: "already handled",
  duplicate: "duplicates",
} as const;
export type ReleaseReason = keyof typeof RELEASE;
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
  /** A send to Agents' work: the revision opened for it. No model choice, no account claim. */
  revision?: number;
  /** AGT-598: what the update owed when this send began; a send of an earlier version has none. */
  owed?: string;
};
/** AGT-563 (D-130): a case bound to a piece of Agents' work; its thread is read at every send. */
export type CaseWork = { slug: string; ref: string };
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
  /** The stable case key of the handover; the journal key stays what it was. */
  caseKey?: string;
  /** Journal keys of the records joined into this one: their fact ids were made from them. */
  aka?: string[];
  /** The client's @usernames and the threads named by the last handover. */
  handles?: string[];
  candidates?: string[];
  work?: CaseWork;
  /** AGT-572: the thread the plugin opened for this case; the ticket is written before the thread. */
  opened?: { ticket: string; at: number; thread?: string };
  released?: Released[];
  /** No fitting thread: why, and the how-manieth time (one notice each). Clears by itself. */
  stop?: { code: StopCode; n: number };
  stops?: number;
  /** When a held case was last looked at again. */
  checked?: number;
  /** Why the next update waits, for `routine cases`. */
  wait?: string;
  /** Whose routine hands the updates over. */
  from?: { slug: string; routine: string; probe: boolean };
};
/** Why a thread cannot take a case's updates. */
export type StopCode = keyof typeof STOP;
export const STOP = {
  archived: "the thread is archived",
  deleted: "the thread is deleted",
  hidden: "the thread is hidden",
  section: "the thread is outside the routine's section",
  project: "the thread moved to another project",
  username: "the thread's title does not name the client's @username",
  title: "the thread was renamed",
  desk: "it is an agent's own chat",
  routine: "it is a routine run",
  attempt: "it is an earlier thread of a work",
  orphan: "no current work of an agent owns it",
  child: "it is a subthread",
  closed: "its work is stopped or closed",
  circle: "it is outside the agent's circle",
  target: "it is not among the routine's approved destinations",
  taken: "it belongs to another case",
  settings: "its environment or execution settings are unknown",
} as const;
export type Journal = State & {
  deliveries?: Record<string, { key: string; id: string }[]>;
  paths?: Record<string, "local" | "thread">;
  steps?: Record<string, StepRecord>;
  runs?: Record<string, Record<string, string[]>>;
  cases: Record<string, CaseState>;
  roots: Record<string, string>;
};
export const retryMs = 300000;
export const NO_BINDING = "Missing binding or execution settings";
export const AMBIGUOUS = "ambiguous binding";
export const UNCONFIRMED = "Unconfirmed outcome. Check the case before retrying.";
/** AGT-598: each return costs a full model turn; one refusal may clear by itself. */
const MAX_STALLED_TURNS = 2;
export const STALLED = `Updates are on hold after ${MAX_STALLED_TURNS} turns without step progress.`;
const RESUME_HEAD = "[Case update] Resume only the missing registered steps.";
export const RESUME_TEXT = `${RESUME_HEAD} Use the previous fact in this thread. Never repeat filing or an earlier write. A step that answers insufficient or unavailable is final: report it as not checked with its findings and do not send the same material again.`;
/** A resume request, also one saved by an earlier version with a shorter text. */
export const isResume = (f: Fact) => f.text.startsWith(RESUME_HEAD);
/** AGT-552: no single permanent thread: saved for review, never the sending run's failure. */
export const unbound = (c: CaseState) =>
  !!c.hold && (!c.root || !!c.stop || c.hold === NO_BINDING || c.hold === AMBIGUOUS);
/** AGT-563: a case without a fitting thread is looked at again every 5 minutes. */
export const recheckable = (c: CaseState, now: number) =>
  unbound(c) &&
  !c.flight &&
  (!!c.root || !!c.candidates?.length || !!c.opened?.thread) &&
  (c.checked ?? 0) + retryMs <= now;
/** Ready for the next look: a send, its outcome, or a held case's recheck. */
export const caseDue = (c: CaseState, now: number) =>
  c.pending.length > 0 && (c.hold && !c.flight ? recheckable(c, now) : c.due <= now);
const sameCase = (j: Journal, caseKey: string) =>
  Object.entries(j.cases).filter(
    ([k, c]) => c.caseKey === caseKey || k === keyFor(c.project, caseKey),
  );
/** The case of a handover: by its own key, or an older record by project and key. */
export function findCase(j: Journal, caseKey: string, project?: string) {
  const hits = sameCase(j, caseKey);
  return (
    (hits.find(([, c]) => c.project === project) ??
      hits.find(([, c]) => c.root && !c.hold) ??
      hits[0])?.[0] ?? null
  );
}
/**
 * AGT-563: a case that moved to another project got a second record, and each held the thread
 * from the other. Records of one case key and one agent become one: the record with a live
 * thread stays, the updates keep their order, oldest record first. Never while one is being
 * sent, or when the outcome of a send is unknown.
 */
export function joinCase(j: Journal, caseKey: string, slug: string, now = Date.now()) {
  const hits = sameCase(j, caseKey);
  const busy = ([, c]: [string, CaseState]) =>
    !!c.flight || (c.lease?.until ?? 0) > now || (!!c.hold && !unbound(c));
  const other = ([, c]: [string, CaseState]) => {
    const owner = c.from?.slug ?? c.pending[0]?.slug;
    return !!owner && owner !== slug;
  };
  if (hits.length < 2 || hits.some(busy) || hits.some(other)) return;
  const [key, keep] = [...hits].reverse().find(([, c]) => c.root && !c.hold) ?? hits.at(-1)!;
  const gone = hits.filter(([k]) => k !== key);
  for (const [, c] of gone)
    for (const f of c.pending) {
      // The thread that stays never saw what a resume request refers to.
      f.text = f.original ?? f.text;
      delete f.original;
      if (f.begun) f.begun = "elsewhere";
    }
  keep.caseKey = caseKey;
  keep.pending = hits.flatMap(([, c]) => c.pending);
  keep.released = hits.flatMap(([, c]) => c.released ?? []);
  if (!keep.released.length) delete keep.released;
  const opened = keep.opened ?? gone.find(([, c]) => c.opened)?.[1].opened;
  if (opened) keep.opened = opened;
  keep.done = [...new Set(hits.flatMap(([, c]) => c.done))];
  keep.history = [...new Set(hits.flatMap(([, c]) => c.history))];
  keep.aka = [
    ...new Set([...(keep.aka ?? []), ...gone.flatMap(([k, c]) => [k, ...(c.aka ?? [])])]),
  ];
  for (const [k] of gone) {
    delete j.cases[k];
    for (const [anchor, owner] of Object.entries(j.roots)) if (owner === k) delete j.roots[anchor];
    for (const list of Object.values(j.deliveries ?? {}))
      for (const d of list) if (d.key === k) d.key = key;
  }
  // An event saved before the move and again after it waits once.
  mergeTwins(j, key, keep);
}
/** The source event of an update; one saved by an earlier version names it only in its steps. */
export const eventOf = (j: Journal, f: Fact) =>
  f.event ?? f.steps?.map((id) => j.steps?.[id]?.event).find(Boolean);
export const factId = (key: string, e: { source: string; event: string; version: string }) =>
  keyFor(key, e.source, e.event, e.version);
export type Known = {
  id: string;
  as: "pending" | "sent" | "done" | "released";
  /** The waiting update itself. */
  fact?: Fact;
};
/**
 * AGT-572 (B): what this case already holds of an event. One update is its source, event and
 * version; its words and its steps do not make another. An id of an earlier version holds the
 * steps too, so a delivered one is known only when it comes with the same steps.
 */
export function knownUpdate(
  j: Journal,
  key: string,
  c: CaseState,
  e: { source: string; event: string; version: string },
  steps: string[] = [],
): Known | null {
  const ids = new Set(
    [key, ...(c.aka ?? [])].flatMap((k) => [
      factId(k, e),
      keyFor(k, e.source, e.event, e.version, ...steps),
    ]),
  );
  const same = (f: Fact) =>
    ids.has(f.id) ||
    (f.source === e.source && f.version === e.version && eventOf(j, f) === e.event);
  const at = c.pending.findIndex(same);
  if (at >= 0) {
    const fact = c.pending[at]!;
    const sent =
      fact.id === c.flight?.fact ||
      isResume(fact) ||
      !!fact.begun ||
      (at === 0 && !!c.hold && !unbound(c));
    return { id: fact.id, as: sent ? "sent" : "pending", fact };
  }
  const released = c.released?.find((r) => same(r.fact));
  if (released) return { id: released.fact.id, as: "released" };
  const done = c.done.find((id) => ids.has(id));
  return done ? { id: done, as: "done" } : null;
}
/** The update reached its end for the run that saved it: delivered, or taken out with a reason. */
export const settledIn = (c: CaseState | undefined, id: string) =>
  !!c && (c.done.includes(id) || !!c.released?.some((r) => r.fact.id === id));
/** A step nobody has begun: no run, no write, no receipt. */
export const untouched = (s: StepRecord | undefined) =>
  !!s && !s.receipt && !s.expected && !s.ticket && !s.busy;
/** A step with saved evidence takes the place of one of its kind that has none. */
export function mayReplace(j: Journal, old: string, evidence: string | undefined) {
  const s = j.steps?.[old];
  return !!evidence && untouched(s) && !s!.evidence;
}
/** `gone` is the same step as `next`: whoever waited for it waits for `next`. */
export function replaceStep(j: Journal, gone: string, next: string) {
  if (gone === next) return;
  const swap = (ids: string[]) => [...new Set(ids.map((id) => (id === gone ? next : id)))];
  for (const events of Object.values(j.runs ?? {}))
    for (const [event, ids] of Object.entries(events))
      if (ids.includes(gone)) events[event] = swap(ids);
  for (const s of Object.values(j.steps ?? {}))
    if (s.validators?.includes(gone)) s.validators = swap(s.validators);
  delete j.steps?.[gone];
}
/**
 * AGT-572 (B4): updates of one event that wait twice become one. The first keeps its words and
 * its place; a kind of step it lacks, or holds without evidence, comes from the second.
 */
export function mergeTwins(j: Journal, key: string, c: CaseState) {
  if (c.flight || (c.hold && !unbound(c))) return 0;
  const seen = new Map<string, Fact>();
  const twins = new Map<string, string>();
  const kind = (id: string) => j.steps?.[id]?.step;
  c.pending = c.pending.filter((f) => {
    const event = eventOf(j, f);
    const words = keyFor(f.source, f.version, "text", f.original ?? f.text);
    const named = event ? keyFor(f.source, f.version, "event", event) : words;
    // The words decide only where one of the two does not name its event.
    const alike = seen.get(words);
    const first = seen.get(named) ?? (alike && !(event && eventOf(j, alike)) ? alike : undefined);
    for (const x of [words, named]) if (!seen.has(x)) seen.set(x, first ?? f);
    if (!first) return true;
    for (const id of f.steps ?? []) {
      const held = first.steps ?? [];
      if (held.includes(id)) continue;
      const own = held.find((x) => kind(x) === kind(id));
      if (own === undefined) first.steps = [...held, id];
      else if (mayReplace(j, own, j.steps?.[id]?.evidence)) {
        first.steps = held.map((x) => (x === own ? id : x));
        replaceStep(j, own, id);
      } else if (untouched(j.steps?.[id])) replaceStep(j, id, own);
      else first.steps = [...held, id];
    }
    if (f.begun) first.begun ??= f.begun;
    twins.set(f.id, first.id);
    return false;
  });
  for (const list of Object.values(j.deliveries ?? {}))
    for (const d of list) if (d.key === key) d.id = twins.get(d.id) ?? d.id;
  return twins.size;
}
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

export function transaction<T>(root: string, fn: (j: Journal) => T) {
  return stateTransaction(root, (j: Journal) => {
    // A record of an earlier version names its agent only by its waiting updates: kept
    // before the last one leaves, or the case is nobody's once its queue is empty (AGT-563).
    for (const c of Object.values(j.cases)) {
      const f = c.pending[0];
      if (!c.from && f) c.from = { slug: f.slug, routine: f.routine, probe: f.probe };
    }
    return fn(j);
  });
}
/** The run that saved an update waits for it under the id the case knows it by. */
export function noteDelivery(j: Journal, run: string, key: string, id: string) {
  j.deliveries ??= {};
  j.deliveries[run] ??= [];
  if (!j.deliveries[run].some((x) => x.id === id)) j.deliveries[run].push({ key, id });
}
/** The old handover form names the thread itself: an unfit or another one is held for a choice. */
export function placeNamed(j: Journal, key: string, initial: CaseState) {
  const c = j.cases[key] ?? initial;
  j.cases[key] = c;
  c.caseKey ??= initial.caseKey;
  // AGT-622: another hold would let the update in doubt go out a second time.
  if (c.hold === UNCONFIRMED || c.hold === STALLED) return c;
  const anchor = keyFor(initial.project, initial.root);
  if (
    !initial.root ||
    (j.roots[anchor] && j.roots[anchor] !== key) ||
    c.root !== initial.root ||
    c.env !== initial.env ||
    c.host !== initial.host ||
    (!c.handles && c.anchorTitle !== initial.anchorTitle) ||
    c.section !== initial.section ||
    c.mode !== initial.mode
  )
    c.hold = AMBIGUOUS;
  else j.roots[anchor] = key;
  if (initial.hold) c.hold = initial.hold;
  return c;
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
    if (!c || !caseDue(c, now) || (c.lease?.until ?? 0) > now) return null;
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
/**
 * AGT-585: one run may tell several events in the same words. The thread has read `told`, so
 * the run's other updates with these words are delivered too: one with nothing owed is done,
 * one with steps still owed asks for those alone.
 */
function settleSameText(c: CaseState, j: Journal, told: Fact) {
  const words = told.original ?? told.text;
  c.pending = c.pending.filter((f) => {
    if (
      f === told ||
      isResume(f) ||
      f.text !== words ||
      f.slug !== told.slug ||
      f.sender !== told.sender ||
      f.source !== told.source
    )
      return true;
    const missing = f.steps?.filter((id) => owed(j, id)) ?? [];
    if (!missing.length) {
      c.done.push(f.id);
      return false;
    }
    askForSteps(f, missing);
    return true;
  });
}
function askForSteps(f: Fact, missing: string[]) {
  f.steps = missing;
  f.original ??= f.text;
  f.text = RESUME_TEXT;
}
/** AGT-598: the steps an update still owes and how far each has got; words and times do not count. */
export const owedRecords = (j: Journal, f: Fact) =>
  keyFor(
    f.id,
    ...[...new Set(f.steps)]
      .filter((id) => owed(j, id))
      .sort()
      .map((id) => {
        const s = j.steps?.[id];
        return JSON.stringify([id, s?.attempts ?? 0, !!s?.preparedBy, !!s?.expected]);
      }),
  );
/** Counts a finished turn that moved none of the owed steps; at the limit the queue is held. */
function countStalled(c: CaseState, j: Journal, fact: Fact) {
  const records = owedRecords(j, fact);
  if (c.flight?.owed !== records) {
    delete fact.stalled;
    return;
  }
  // A check still in doubt that this turn started or asked for: neither progress nor a stall.
  // Its due time is set anew by each of these, so one that nobody asks for any more does count.
  const at = c.flight.at;
  const unknown = (s?: StepRecord) => !!(s?.ticket || s?.busy) && (s.due ?? 0) > at;
  if (fact.steps?.some((id) => owed(j, id) && unknown(j.steps?.[id]))) return;
  const turns = (fact.stalled?.records === records ? fact.stalled.turns : 0) + 1;
  fact.stalled = { records, turns };
  // Another hold already stops the queue and keeps its own rules.
  if (turns >= MAX_STALLED_TURNS && (!c.hold || unbound(c))) c.hold = STALLED;
}
/** A turn ended with steps still owed: the next send asks for them alone. */
export function resumeLater(c: CaseState, j: Journal, now: number) {
  const fact = c.pending[0];
  if (!fact) return;
  const missing = fact.steps?.filter((id) => owed(j, id)) ?? [];
  countStalled(c, j, fact);
  if (c.flight && j.claims[c.flight.dest.account] === c.flight.key)
    delete j.claims[c.flight.dest.account];
  delete c.flight;
  askForSteps(fact, missing);
  settleSameText(c, j, fact);
  c.due = Math.max(
    now + 20000,
    Math.min(...missing.map((id) => j.steps?.[id]?.due ?? now + retryMs)),
  );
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
    settleSameText(c, j, c.pending.shift()!);
    c.delay = 0;
    c.tried = [];
  } else c.hold = UNCONFIRMED;
  if (j.claims[a] === flight.key) delete j.claims[a];
  delete c.flight;
  c.due = 0;
  return true;
}
