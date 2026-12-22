// Worker watchdog (B-146): a model-free check of running work, run by the
// 10-minute reconcile after the events were read (a late result wins). Pure:
// the runtime reads the thread and the newest event, this decides.

import type { EventRowLike } from "./turns.ts";
import type { Attempt, RecoveryCause, Task } from "./types.ts";

/** An active turn with no new event row for this long is stalled (E1: 4 of 277,072 gaps ≥ 30 min). */
export const STALL_MS = 30 * 60_000;
/** Browser work waits on pages and people: twice as long. */
export const STALL_COMPUTER_MS = 60 * 60_000;
/** An idle thread with no result, nothing queued, quiet for this long. */
export const IDLE_MS = 2 * 60_000;

/** provider-retry decides within a minute of a failure: nothing is done before this. */
export const RETRY_GRACE_MS = 90_000;
/** A limit waits this long for provider-retry's decision before the chain is walked. */
export const LIMIT_DECIDE_MS = 75_000;

/** Corrective actions per revision of a task (limit fallbacks included). */
export const PER_REVISION = 3;
/** Corrective actions per agent per hour, from saved attempts (survives a reload). */
export const PER_AGENT_HOUR = 6;

export interface ThreadFacts {
  status: string;
  archivedAt: unknown;
  deletedAt: unknown;
  queuedMessageCount?: number;
  activeBackgroundAgentCount?: number;
}

/** missing: a 404. unknown: the read failed otherwise (a 5xx is no proof, B-156). */
export type ThreadRead = ThreadFacts | "missing" | "unknown";

export type Diagnosis =
  | { w: "W1"; why: "archived" | "deleted" | "missing" }
  | { w: "W2" }
  | { w: "W3"; quietMs: number }
  | { w: "W4"; quietMs: number }
  | null;

export function diagnose(input: {
  task: Pick<Task, "state" | "computer" | "recovery" | "unread">;
  thread: ThreadRead;
  /** Epoch ms of the thread's newest event row, if known. */
  newestRowAt: number | null;
  now: number;
}): Diagnosis {
  const { task, thread, newestRowAt, now } = input;
  if (task.state !== "running") return null;
  if (thread === "unknown") return null;
  if (thread === "missing") return { w: "W1", why: "missing" };
  if (thread.deletedAt) return { w: "W1", why: "deleted" };
  if (thread.archivedAt) return { w: "W1", why: "archived" };
  // AGT-605: its events could not be read: unknown, never «no result».
  if (task.unread) return null;
  // A limit waits for provider-retry's decision (the runtime settles it), and
  // a fresh provider error is provider-retry's for its first minute and a half.
  if (task.recovery?.phase === "deciding") return null;
  // B-165: parked until a limit resets; the runtime goes on at `until`.
  if (task.recovery?.step === "park") return null;
  if (task.recovery?.phase === "waiting" && now - Date.parse(task.recovery.since) < RETRY_GRACE_MS)
    return null;
  // Something waits in the thread's queue (provider-retry's own retry, a
  // follow-up, the plugin's continue): it runs when the thread can.
  if (thread.status !== "active" && (thread.queuedMessageCount ?? 0) > 0) return null;
  if (thread.status === "error") return { w: "W2" };
  if (newestRowAt === null) return null;
  const quietMs = now - newestRowAt;
  if (thread.status === "idle") {
    if ((thread.activeBackgroundAgentCount ?? 0) > 0) return null;
    return quietMs >= IDLE_MS ? { w: "W3", quietMs } : null;
  }
  if (thread.status === "active") {
    const limit = task.computer ? STALL_COMPUTER_MS : STALL_MS;
    return quietMs >= limit ? { w: "W4", quietMs } : null;
  }
  return null;
}

/** How many steps of this cause's ladder were taken in this revision. */
export function stepsTaken(
  task: Pick<Task, "attempts" | "revision">,
  cause: RecoveryCause,
): number {
  return (task.attempts ?? []).filter((a) => a.revision === task.revision && a.cause === cause)
    .length;
}

/** Whether one more corrective action is allowed; else why not. */
export function capsAllow(
  task: Pick<Task, "attempts" | "revision">,
  agentTasks: readonly Pick<Task, "attempts">[],
  now: number,
): { ok: true } | { ok: false; why: string } {
  const thisRevision = (task.attempts ?? []).filter((a) => a.revision === task.revision).length;
  if (thisRevision >= PER_REVISION) return { ok: false, why: `after ${thisRevision} recoveries` };
  const hour = agentTasks
    .flatMap((t) => t.attempts ?? [])
    .filter((a: Attempt) => now - Date.parse(a.at) < 3_600_000).length;
  if (hour >= PER_AGENT_HOUR)
    return { ok: false, why: `${hour} recoveries of this agent in the last hour` };
  return { ok: true };
}

/** «30 min» for a quiet spell. */
export function minutes(ms: number): string {
  return `${Math.max(1, Math.round(ms / 60_000))} min`;
}

/**
 * The hint for a workspace that could not be made because its base branch is
 * missing (B-140), or null for any other cause.
 */
export function provisioningHint(detail: string, branch: string | null): string | null {
  if (
    !/invalid reference|not a valid (?:object name|ref)|unknown revision|couldn't find remote ref/i.test(
      detail,
    )
  )
    return null;
  const name = branch ?? /invalid reference:\s*(\S+)/i.exec(detail)?.[1] ?? null;
  return name
    ? `Base branch «${name}» does not exist; use main or create it first.`
    : "The base branch does not exist; use main or create it first.";
}

/** A provisioning error that a retry does not fix (B-140). */
export function permanentProvisioning(detail: string): boolean {
  return /invalid reference|does not exist|not found|no such|not a git repository|already exists|permission denied/i.test(
    detail,
  );
}

/** B-165 W7: denials in a row that stop a turn. */
export const DENIAL_STREAK = 5;
/** Rows W7 reads. */
export const DENIAL_EVENT_TYPES = ["turn/started", "item/completed", "provider/warning"] as const;

const recOf = (v: unknown): Record<string, unknown> =>
  v !== null && typeof v === "object" ? (v as Record<string, unknown>) : {};

/** A provider warning that a tool call was denied automatically. */
export function isDenial(row: EventRowLike): boolean {
  if (row.type !== "provider/warning") return false;
  const d = recOf(row.data);
  return /denied automatically/i.test(String(d.summary ?? d.message ?? ""));
}

/**
 * B-165 W7: the newest turn's run of automatic denials with no completed tool
 * step between them (an agent message or reasoning does not break it).
 */
export function denialStreak(
  rows: readonly EventRowLike[],
  from: { turnId: string | null; count: number } = { turnId: null, count: 0 },
): { turnId: string | null; count: number } {
  let { turnId, count } = from;
  for (const r of rows) {
    const t =
      r.scope?.kind === "turn" && typeof r.scope.turnId === "string" ? r.scope.turnId : null;
    if (r.type === "turn/started") {
      turnId = t;
      count = 0;
    } else if (isDenial(r)) {
      if (t && t !== turnId) {
        turnId = t;
        count = 0;
      }
      count += 1;
    } else if (r.type === "item/completed") {
      const kind = String(recOf(recOf(r.data).item).type ?? "");
      if (kind !== "agentMessage" && kind !== "reasoning" && kind !== "userMessage") count = 0;
    }
  }
  return { turnId, count };
}

/** B-165 parking: the reset is waited for when it is this close. */
export const PARK_MAX_MS = 24 * 3_600_000;
/** After the reset, a margin before the work goes on. */
export const PARK_MARGIN_MS = 2 * 60_000;
/** Unknown reset: tries at 30 min, then 2 h, then the work fails. */
export const PARK_UNKNOWN_MS = [30 * 60_000, 2 * 3_600_000] as const;

/**
 * B-165: when parked work goes on, or null when it fails now (a reset more
 * than 24 h away, or an unknown reset tried twice). `parks`: parks so far.
 */
export function parkUntil(resetsAtMs: number | null, parks: number, now: number): number | null {
  if (resetsAtMs !== null) {
    if (resetsAtMs - now > PARK_MAX_MS) return null;
    return Math.max(resetsAtMs, now) + PARK_MARGIN_MS;
  }
  const wait = PARK_UNKNOWN_MS[parks];
  return wait === undefined ? null : now + wait;
}

// ----- AGT-295 §3.11: the stall nudge (owner 03.12 01:35) --------------------------

/** A thread with a pending digest and no new event row for this long gets one status steer. */
export const DIGEST_QUIET_MS = 15 * 60_000;
/** …or whose turn has run this long. */
export const DIGEST_TURN_MS = 45 * 60_000;
export const NUDGE_TEXT = (n: number) =>
  `Status in 2 lines, then finish the current step; ${n} message${n === 1 ? " is" : "s are"} waiting in a digest for your next turn.`;

const PUSH_STEP =
  /\b(git\s+push|scripts\/release\.sh|release-notify|gh\s+release|(npm|bun)\s+publish|bb\s+plugin\s+publish)\b/;

/** A running command no nudge may interrupt (a push or a release step). */
export function pushStep(command: string | null | undefined): boolean {
  return !!command && PUSH_STEP.test(command);
}

export interface DigestFacts {
  pending: boolean;
  /** Newest event row of the thread (ms), if any. */
  newestAt: number | null;
  /** The running turn's start (ms) and id, if known. */
  turnStartedAt: number | null;
  turnId: string | null;
  /** The newest command that started and has not completed, if any. */
  runningCommand: string | null;
  /** The turn already got its nudge (`nudge:<thread>:<turn>`). */
  nudged: boolean;
}

/** Pure: one nudge per turn, never during a push or release step. */
export function digestNudgeDue(f: DigestFacts, now: number): boolean {
  if (!f.pending || f.nudged || !f.turnId) return false;
  if (pushStep(f.runningCommand)) return false;
  const quiet = f.newestAt !== null && now - f.newestAt >= DIGEST_QUIET_MS;
  const long = f.turnStartedAt !== null && now - f.turnStartedAt >= DIGEST_TURN_MS;
  return quiet || long;
}

const at = (v: unknown): number | null => {
  if (typeof v === "number") return v;
  if (typeof v === "string") {
    const t = Date.parse(v);
    return Number.isFinite(t) ? t : null;
  }
  return null;
};

/**
 * Facts of the running turn from the newest rows (newest first). Pure. A long
 * turn's `turn/started` may lie outside the window: the turn id then comes from
 * the newest row and the start is unknown (the caller uses its first sight).
 */
export function turnFacts(
  rowsDesc: EventRowLike[],
): Pick<DigestFacts, "newestAt" | "turnStartedAt" | "turnId" | "runningCommand"> {
  const newestAt = at(rowsDesc[0]?.createdAt);
  const si = rowsDesc.findIndex((r) => r.type === "turn/started");
  const ei = rowsDesc.findIndex((r) => r.type === "turn/completed");
  const open = rowsDesc.length > 0 && (ei === -1 || (si !== -1 && si < ei));
  if (!open) return { newestAt, turnStartedAt: null, turnId: null, runningCommand: null };
  const started = si === -1 ? undefined : rowsDesc[si];
  const turnId = started?.scope?.turnId ?? rowsDesc[0]?.scope?.turnId ?? null;
  const done = new Set<string>();
  let runningCommand: string | null = null;
  for (const r of si === -1 ? rowsDesc : rowsDesc.slice(0, si)) {
    if (turnId && r.scope?.turnId && r.scope.turnId !== turnId) continue;
    const item = (r.data as { item?: { id?: string; type?: string; command?: string } } | undefined)
      ?.item;
    if (!item?.id) continue;
    if (r.type === "item/completed") done.add(item.id);
    else if (
      r.type === "item/started" &&
      !done.has(item.id) &&
      item.type === "commandExecution" &&
      runningCommand === null
    )
      runningCommand = item.command ?? "";
  }
  return {
    newestAt,
    turnStartedAt: started ? at(started.createdAt) : null,
    turnId,
    runningCommand,
  };
}
