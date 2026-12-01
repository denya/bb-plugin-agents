// Worker watchdog (B-146): a model-free check of running work, run by the
// 10-minute reconcile after the events were read (a late result wins). Pure:
// the runtime reads the thread and the newest event, this decides.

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
  task: Pick<Task, "state" | "computer" | "recovery">;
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
  // A limit waits for provider-retry's decision (the runtime settles it), and
  // a fresh provider error is provider-retry's for its first minute and a half.
  if (task.recovery?.phase === "deciding") return null;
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

/** A provisioning error that a retry does not fix (B-140). */
export function permanentProvisioning(detail: string): boolean {
  return /invalid reference|does not exist|not found|no such|not a git repository|already exists|permission denied/i.test(
    detail,
  );
}
