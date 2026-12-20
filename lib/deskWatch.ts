// AGT-260 (P0, 02.12): a front-desk turn the user waits on that never starts,
// or starts and goes quiet, must not look like silence. A new user wrote to
// Floquet, saw no reply, no work and no error for 30 minutes, and every later
// message only said "queued". Pure: the runtime reads the thread and its
// newest event, this decides; the notice text is built here too.

import type { ThreadRead } from "./watchdog.ts";

/** A message handed to the front desk with no turn started for this long. */
export const DESK_START_MS = 2 * 60_000;
/** A running desk turn with no new event row for this long. */
export const DESK_STALL_MS = 15 * 60_000;

export type DeskProblemKind = "not-started" | "stalled" | "error" | "missing";

export interface DeskProblem {
  kind: DeskProblemKind;
  /** Whole minutes since the message was sent (not-started, error, missing) or since the last event (stalled). */
  minutes: number;
  /** BB's status of the front-desk thread, when known. */
  status: string | null;
}

export interface DeskTurnFacts {
  /** The user's message whose turn runs (frontDesk.turnEntryId); null: no user turn. */
  entry: { delivery: string; ts: string } | null;
  /** The front-desk thread; null when it was never created. */
  threadId: string | null;
  thread: ThreadRead;
  /** Epoch ms of the thread's newest event row, if known. */
  newestRowAt: number | null;
  now: number;
  /** The desk waits on the user's approval card: quiet is expected then. */
  awaitingApproval?: boolean;
}

const mins = (ms: number) => Math.max(1, Math.floor(ms / 60_000));

export function diagnoseDesk(f: DeskTurnFacts): DeskProblem | null {
  if (!f.entry) return null;
  const sentAt = Date.parse(f.entry.ts);
  if (!Number.isFinite(sentAt)) return null;
  const age = f.now - sentAt;
  if (age < DESK_START_MS) return null;
  const notStarted = f.entry.delivery === "pending" || f.entry.delivery === "uncertain";
  if (!f.threadId) {
    // A spawn still in doubt is settled by checkSpawn; a message stuck pending
    // with no thread after the start window is the problem itself.
    return notStarted ? { kind: "missing", minutes: mins(age), status: null } : null;
  }
  if (f.thread === "unknown") return null;
  if (f.thread === "missing" || f.thread.deletedAt || f.thread.archivedAt)
    return { kind: "missing", minutes: mins(age), status: null };
  const status = f.thread.status;
  if (status === "error") return { kind: "error", minutes: mins(age), status };
  if (
    notStarted ||
    (f.entry.delivery === "sent" &&
      !f.awaitingApproval &&
      status === "idle" &&
      f.newestRowAt !== null &&
      f.newestRowAt < sentAt)
  )
    return { kind: "not-started", minutes: mins(age), status };
  if (f.entry.delivery !== "sent" || status === "idle" || f.awaitingApproval) return null;
  const quiet = f.newestRowAt === null ? null : f.now - f.newestRowAt;
  if (quiet !== null && quiet >= DESK_STALL_MS)
    return { kind: "stalled", minutes: mins(quiet), status };
  return null;
}

/** What the chat shows: what happened, then what to do. English, as all notices. */
export function deskProblemText(p: DeskProblem): string {
  const doctor =
    "If it happens again, run `bb agents doctor` in a terminal and send the report to the plugin's author.";
  const st = p.status ? ` (its session is ${p.status})` : "";
  switch (p.kind) {
    case "not-started":
      return `The agent has not started on your message in ${p.minutes} min${st}. Retry stops that session and sends the message again. ${doctor}`;
    case "stalled":
      return `The agent has shown no progress on your message for ${p.minutes} min${st}. Retry stops it and sends the message again. ${doctor}`;
    case "error":
      return `The agent's session failed before it answered. Retry sends the message again. ${doctor}`;
    case "missing":
      return `The agent's session could not be started. Retry starts a new one. ${doctor}`;
  }
}

/**
 * AGT-260 / AGT-589: a desk turn that failed because its session cannot go on.
 * "login": the provider is not signed in (the session never started, so a retry
 * of it fails as "gone" after the user signs in). "gone": the provider has no
 * such session any more. "bad-request": the provider rejected the session state
 * with 400 / INVALID_ARGUMENT (e.g. after switching models on an existing
 * session). All three need a fresh session, not a retry of the old one.
 */
export function deadSession(
  error: string | null | undefined,
  errorCategory?: string | null,
): "login" | "gone" | "bad-request" | null {
  const e = error ?? "";
  if (/no conversation found with session id/i.test(e)) return "gone";
  if (
    /not logged in|please run \/login|auth(entication)?[ _]required|not signed in|invalid api key|failed to authenticate|authentication failed|\b401\s+unauthori[sz]ed/i.test(
      e,
    )
  )
    return "login";
  if (
    (errorCategory ?? "").toLowerCase() === "bad-request" ||
    /\bINVALID_ARGUMENT\b.*\b400\b|\b400\b.*\bINVALID_ARGUMENT\b/i.test(e)
  )
    return "bad-request";
  return null;
}
