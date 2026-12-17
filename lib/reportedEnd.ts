// AGT-576: a provider may end a turn as failed after the worker wrote its whole
// report (its error then even repeats the report as the detail). Such a turn is
// a finished one: the worker's own mark and report decide, not the late error.

import { takeBlocked } from "./blocked.ts";
import { parseEnvelope, type TurnOutcome } from "./turns.ts";
import type { Task } from "./types.ts";

const STRUCTURED = new Set(["authentication", "insufficient-credits", "rate-limit"]);
/**
 * A provider writes its own notice («Prompt is too long», «API Error: 529») as the
 * last message too. Without a STATUS: line a text this short could be one: it stays
 * a failure, shown whole, since a false «done» is worse.
 */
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
    if (task.cliEnvelope?.rev !== task.revision || text.length <= NOTICE_CHARS) return o;
  }
  return { ...o, status: "completed", text, error: null, errorCategory: null };
}
