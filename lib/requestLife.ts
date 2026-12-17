// B-220 (AGT-199): the life of one request between agents, decided in one
// place (spec agent-request-fsm, written like lib/taskLife.ts). A request is
// `sent`, then `accepted` when work starts for it, then `resolved`. The asker
// owns it from the start: every unhappy end comes back to the asker as
// `resolved/returned`, fired by the plugin, never by a model. `step` is pure:
// it returns the new item and the effects; lib/exchange.ts runs them.
//
// No other file names a request state: they ask the predicates below.

/** A request leg with no answer and no work comes back after this. */
export const LEG_TTL = 30 * 60_000;
/** One reminder to the receiver half way through the leg. */
export const NUDGE_AT = LEG_TTL / 2;
/** Backstop for work done for a request; the work itself keeps running. */
export const WORK_TTL = 24 * 3_600_000;
/** Distinct agents one matter (root) may try. */
export const MAX_TARGETS = 3;
/** Requests in one root: three targets plus one retry. */
export const MAX_ROOT_REQUESTS = 4;
/** Results one request takes; the last one resolves it. */
export const MAX_RESULTS = 3;

export type RequestState = "sent" | "accepted" | "resolved";
export type Resolution = "answered" | "done" | "returned" | "withdrawn";
export type ReturnReason =
  | "blocked"
  | "cap"
  | "redirect"
  | "redirect-spent"
  | "no-reply"
  | "work-failed"
  | "work-expired"
  | "undeliverable"
  | "after-ended";

/** Reasons after which the asker may ask the same agent once more. */
export const RETRY_REASONS: readonly ReturnReason[] = [
  "work-failed",
  "no-reply",
  "undeliverable",
  "after-ended",
];

/** The fields of a request this module reads and writes (ExchangeItem has them all). */
export interface RequestCore {
  id: string;
  to: string;
  state: RequestState;
  askedAt: string;
  /** Deadline of the current state (ms). */
  due: number;
  wake: boolean;
  results: number;
  root: string;
  visited: string[];
  nudged?: boolean;
  acceptedAt?: number;
  pointer?: string;
  resolution?: Resolution;
  reason?: ReturnReason;
  resolvedAt?: number;
  /** AGT-295: the BB Tasks card this request is about; results are card comments, no MAX_RESULTS. */
  boardCard?: string;
}

export type RequestEvent =
  /** Row 3: work started for it (a receipt, or the receiver's linked task seen). */
  | { type: "accept" }
  /** Row 4: the receiver's answer. */
  | { type: "answer" }
  /** Row 5 / 13: the receiver returned the request, optionally suggesting another agent. */
  | { type: "redirect"; to?: string }
  /** Row 6: the timer's reminder. */
  | { type: "nudge" }
  /** Rows 7 and 12: `due` passed. */
  | { type: "expire"; workFinished?: true }
  /** Row 8: the request could not be delivered. */
  | { type: "undeliverable" }
  /** What this unsent request waited for ended without a result. */
  | { type: "after-ended" }
  /** Rows 9–11: a result of the work; `final` when the work ended, `failed` when it ended with none. */
  | { type: "result"; final: boolean; failed: boolean; others?: boolean }
  /** Row 14: the asker is archived or gone. */
  | { type: "withdraw" };

export type RequestMetric =
  | { ev: "open" }
  | { ev: "redirect" }
  | { ev: "nudge" }
  | { ev: "resolve"; resolution: Resolution; reason?: ReturnReason; targets: number; ms: number }
  | { ev: "late" };

export type Effect =
  /** Hand the answer or result to the asker; `wake` says whether it starts a turn. */
  | { kind: "deliver"; key: string; wake: boolean; late?: boolean }
  /** returnToOwner: one notice or wake at the asker. */
  | { kind: "return"; key: string; reason: ReturnReason; pointer?: string }
  /** One reminder to the receiver. */
  | { kind: "nudge"; key: string }
  /** Row 13: the receiver took the work on; nothing changes. */
  | { kind: "keep"; key: string }
  /** Row 14: the asker is gone; one outcome line to the sink. */
  | { kind: "withdrawn"; key: string }
  /** A red notice: a real fault. */
  | { kind: "fault"; key: string }
  | { kind: "metric"; key: string; metric: RequestMetric }
  /** An event the state does not take: changes nothing, counted. */
  | { kind: "illegal"; key: string; event: RequestEvent["type"]; state: RequestState };

export const isLive = (i: Pick<RequestCore, "state">): boolean => i.state !== "resolved";
export const isAccepted = (i: Pick<RequestCore, "state">): boolean => i.state === "accepted";
export const isResolved = (i: Pick<RequestCore, "state">): boolean => i.state === "resolved";
export const SENT: RequestState = "sent";

/** A new request's own fields, at open (row 1). */
export function opened(
  id: string,
  now: number,
  inherit: { root: string; visited: string[] } | null,
  asker: string,
  to: string,
): Pick<RequestCore, "state" | "due" | "root" | "visited"> {
  const visited = [...new Set([...(inherit?.visited ?? [asker]), to])];
  return { state: "sent", due: now + LEG_TTL, root: inherit?.root ?? id, visited };
}

/** B-141: a request whose leg never arrived or whose work failed does not count toward the pair cap. */
export const countsForPair = (i: Pick<RequestCore, "resolution" | "reason">): boolean =>
  !(
    i.resolution === "returned" &&
    ["undeliverable", "work-failed", "after-ended"].includes(i.reason ?? "")
  );

function resolve(
  item: RequestCore,
  resolution: Resolution,
  reason: ReturnReason | undefined,
  now: number,
  key: string,
  extra: Effect[],
): { item: RequestCore; effects: Effect[] } {
  const next: RequestCore = { ...item, state: "resolved", resolution, resolvedAt: now };
  if (reason) next.reason = reason;
  const metric: RequestMetric = {
    ev: "resolve",
    resolution,
    ...(reason ? { reason } : {}),
    targets: Math.max(0, item.visited.length - 1),
    ms: Math.max(0, now - Date.parse(item.askedAt)),
  };
  return { item: next, effects: [...extra, { kind: "metric", key: `${key}:metric`, metric }] };
}

/**
 * One transition (spec §1, the transition table). Every effect carries the
 * key of its cause, so a replay gives the same lines, wakes and metrics.
 */
export function step(
  item: RequestCore,
  event: RequestEvent,
  now: number,
): { item: RequestCore; effects: Effect[] } {
  const key = `${item.id}:${event.type === "result" ? `result:${item.results + 1}` : event.type}`;
  const illegal = () => ({
    item,
    effects: [{ kind: "illegal", key, event: event.type, state: item.state } as Effect],
  });
  switch (item.state) {
    case "sent":
    case "accepted": {
      const sent = item.state === "sent";
      switch (event.type) {
        case "accept":
          // Idempotent: a second receipt changes nothing.
          if (!sent) return { item, effects: [] };
          return {
            item: { ...item, state: "accepted", acceptedAt: now, due: now + WORK_TTL },
            effects: [],
          };
        case "answer":
          if (sent)
            return resolve(item, "answered", undefined, now, key, [
              { kind: "deliver", key, wake: item.wake },
            ]);
          // An answer while the work runs is a line; the result will wake.
          return { item, effects: [{ kind: "deliver", key, wake: false }] };
        case "redirect": {
          if (!sent) return { item, effects: [{ kind: "keep", key }] };
          const spent = event.to !== undefined && item.visited.includes(event.to);
          const reason: ReturnReason = spent ? "redirect-spent" : "redirect";
          const r = resolve(item, "returned", reason, now, key, [
            { kind: "metric", key: `${key}:redirect`, metric: { ev: "redirect" } },
            { kind: "return", key, reason, ...(!spent && event.to ? { pointer: event.to } : {}) },
          ]);
          if (!spent && event.to) r.item.pointer = event.to;
          return r;
        }
        case "nudge":
          if (!sent || item.nudged) return illegal();
          return {
            item: { ...item, nudged: true },
            effects: [
              { kind: "nudge", key },
              { kind: "metric", key: `${key}:metric`, metric: { ev: "nudge" } },
            ],
          };
        case "expire": {
          if (now < item.due) return illegal();
          if (item.boardCard && item.results > 0 && event.workFinished)
            return resolve(item, "done", undefined, now, key, []);
          const reason: ReturnReason = sent ? "no-reply" : "work-expired";
          return resolve(item, "returned", reason, now, key, [{ kind: "return", key, reason }]);
        }
        case "undeliverable":
          if (!sent) return illegal();
          return resolve(item, "returned", "undeliverable", now, key, [
            { kind: "fault", key },
            { kind: "return", key, reason: "undeliverable" },
          ]);
        case "after-ended":
          if (!sent) return illegal();
          return resolve(item, "returned", "after-ended", now, key, [
            { kind: "return", key, reason: "after-ended" },
          ]);
        case "result": {
          // A result with no receipt before it: the work started all the same.
          const base: RequestCore = sent
            ? { ...item, state: "accepted", acceptedAt: now, due: now + WORK_TTL }
            : item;
          const counted = { ...base, results: base.results + 1 };
          // AGT-208: other work for this request still runs. The request stays
          // open until the last of it ends, whatever this one did; the cap on
          // results counts only once no other work answers.
          // AGT-214: past the cap a result still arrives, but wakes no more.
          if (event.others)
            return {
              item: counted,
              effects: [
                {
                  kind: "deliver",
                  key,
                  wake: item.wake && (!!item.boardCard || counted.results <= MAX_RESULTS),
                },
              ],
            };
          if (event.failed)
            return resolve(counted, "returned", "work-failed", now, key, [
              { kind: "return", key, reason: "work-failed" },
            ]);
          if (event.final || (!item.boardCard && counted.results >= MAX_RESULTS))
            return resolve(counted, "done", undefined, now, key, [
              { kind: "deliver", key, wake: item.wake },
            ]);
          return { item: counted, effects: [{ kind: "deliver", key, wake: item.wake }] };
        }
        case "withdraw":
          return resolve(item, "withdrawn", undefined, now, key, [{ kind: "withdrawn", key }]);
        default: {
          const never: never = event;
          return never;
        }
      }
    }
    case "resolved":
      // Row 15: resolved is absorbing. A late answer is a line; a late result
      // still reaches the asker, with a wake, marked late. Nothing is dropped.
      if (event.type === "answer")
        return {
          item,
          effects: [{ kind: "deliver", key: `${key}:late`, wake: false, late: true }],
        };
      if (event.type === "result")
        return {
          item,
          effects: [
            { kind: "deliver", key: `${key}:late`, wake: true, late: true },
            { kind: "metric", key: `${key}:late:metric`, metric: { ev: "late" } },
          ],
        };
      return illegal();
    default: {
      const never: never = item.state;
      return never;
    }
  }
}

/** The timer events due now for live requests (rows 6, 7, 12). */
export function dueEvents(items: readonly RequestCore[], now: number): [string, RequestEvent][] {
  const out: [string, RequestEvent][] = [];
  for (const i of items) {
    if (!isLive(i)) continue;
    if (now >= i.due) out.push([i.id, { type: "expire" }]);
    else if (i.state === "sent" && !i.nudged && now >= Date.parse(i.askedAt) + NUDGE_AT)
      out.push([i.id, { type: "nudge" }]);
  }
  return out;
}

/**
 * A re-ask from a turn woken by a return (spec §1 "Re-ask"): the new request
 * joins the returned one's root. Null when it may go; otherwise why not.
 */
export function reaskRefusal(
  returned: Pick<RequestCore, "to" | "root" | "visited" | "reason">,
  rootItems: readonly Pick<RequestCore, "to" | "root" | "reason">[],
  to: string,
): string | null {
  // One that never went out (what it waited for had no result) is no try.
  const inRoot = rootItems.filter((i) => i.root === returned.root && i.reason !== "after-ended");
  if (inRoot.length >= MAX_ROOT_REQUESTS)
    return `this matter already went out ${inRoot.length} times`;
  if (returned.visited.includes(to)) {
    const retry =
      to === returned.to &&
      !!returned.reason &&
      RETRY_REASONS.includes(returned.reason) &&
      inRoot.filter((i) => i.to === to).length < 2;
    if (!retry) return "that agent was already asked about this matter";
    return null;
  }
  if (returned.visited.length - 1 >= MAX_TARGETS)
    return `this matter already tried ${MAX_TARGETS} agents`;
  return null;
}

/**
 * Load-time shape of an item written before B-220. `live` says whether the
 * receiver still runs work for it. Old requests that are past their leg end
 * quietly: no line, no wake (a migration must not wake every desk).
 */
export function migrate(
  old: Record<string, unknown> & {
    id: string;
    to: string;
    askedAt: string;
    chain?: string[];
    results?: number;
  },
  live: boolean,
  now: number,
): RequestCore & { migrated?: true } {
  const state = old.state as string;
  const results = typeof old.results === "number" ? old.results : 0;
  const chain = Array.isArray(old.chain) ? old.chain : [];
  const base = {
    ...(old as unknown as RequestCore),
    results,
    root: typeof old.root === "string" ? old.root : old.id,
    visited: Array.isArray(old.visited) ? (old.visited as string[]) : [...new Set(chain)],
  };
  if (state === "sent" || state === "accepted" || state === "resolved") {
    if (typeof old.due === "number") return base;
  }
  const done = (resolution: Resolution, reason?: ReturnReason) => ({
    ...base,
    state: "resolved" as const,
    due: now,
    resolution,
    ...(reason ? { reason } : {}),
    resolvedAt: now,
    migrated: true as const,
  });
  if (state === "closed") return done("done");
  if (state === "failed") return done("returned", "undeliverable");
  if (old.workFailed) return done("returned", "work-failed");
  if (live) return { ...base, state: "accepted", acceptedAt: now, due: now + WORK_TTL };
  if (results > 0) return done("done");
  if (state === "answered" || old.answered) return done("answered");
  // Still `sent`, nothing came back, no work.
  const asked = Date.parse(old.askedAt);
  if (Number.isFinite(asked) && now - asked < LEG_TTL)
    return { ...base, state: "sent", due: asked + LEG_TTL };
  return done("returned", "no-reply");
}
