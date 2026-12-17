// AGT-576: a provider may end a turn as failed after the worker wrote its whole
// report (its error then even repeats the report as the detail). Such a turn is
// a finished one: the worker's own mark and report decide, not the late error.

import { takeBlocked } from "./blocked.ts";
import { classifyFailure } from "./limits.ts";
import { parseEnvelope, type TurnOutcome } from "./turns.ts";
import type { Task } from "./types.ts";

const STRUCTURED = new Set(["authentication", "insufficient-credits", "rate-limit"]);
/** A provider's own notice («You've hit your limit», «API Error: 529») is one short line. */
const NOTICE_CHARS = 300;

/** The outcome to handle: the failed turn as completed when its report is whole and marked. */
export function reportedEnd(
  task: Pick<Task, "cliEnvelope" | "revision">,
  o: TurnOutcome,
): TurnOutcome {
  const text = o.lastText?.trim();
  // Work after the last message means the turn broke off before its report.
  if (o.status !== "failed" || !text || !o.endedOnText) return o;
  // A limit or an expired sign-in keeps its own recovery.
  if (o.blocked || STRUCTURED.has(o.errorCategory ?? "")) return o;
  if (parseEnvelope(takeBlocked(text).text).status === null) {
    if (task.cliEnvelope?.rev !== task.revision) return o;
    if (text.length <= NOTICE_CHARS && classifyFailure({ error: text }).kind !== "other") return o;
  }
  return { ...o, status: "completed", text, error: null, errorCategory: null };
}
