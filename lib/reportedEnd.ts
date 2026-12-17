// AGT-576: a provider may end a turn as failed after the whole answer was written
// (its error then repeats that answer as the detail). Such a turn is a finished
// one: the words of the worker or the agent decide, not the late error.

import { takeBlocked } from "./blocked.ts";
import { type EventRowLike, parseEnvelope, type TurnOutcome } from "./turns.ts";
import type { Task } from "./types.ts";

const STRUCTURED = new Set(["authentication", "insufficient-credits", "rate-limit"]);
/** Only when the events could not be read: a text longer than this is no provider's notice. */
const NOTICE_CHARS = 300;

/**
 * Marks the failed turns whose last message the model wrote itself. A provider puts
 * its own notice («Prompt is too long», «There's an issue with the selected model»)
 * there as a message that only completes; one the model writes has a start too.
 */
export async function markWritten(
  outcomes: readonly TurnOutcome[],
  starts: () => Promise<EventRowLike[] | null>,
): Promise<void> {
  const open = outcomes.filter((o) => o.status === "failed" && o.endedOnText && o.lastItem);
  if (!open.length) return;
  const rows = await starts();
  if (!rows) return;
  const ids = new Set(rows.map((r) => (r.data as { item?: { id?: unknown } } | null)?.item?.id));
  for (const o of open) o.written = ids.has(o.lastItem);
}

/** The last message of a failed turn, when nothing ran after it. */
function lastWords(o: TurnOutcome): string | null {
  const text = o.lastText?.trim();
  if (o.status !== "failed" || !text || !o.endedOnText) return null;
  // A limit or an expired sign-in keeps its own recovery.
  return o.blocked || STRUCTURED.has(o.errorCategory ?? "") ? null : text;
}

/** Those last words when they are the writer's own, not the provider's notice. */
export function writtenEnd(o: TurnOutcome): string | null {
  const text = lastWords(o);
  return text && (o.written ?? text.length > NOTICE_CHARS) ? text : null;
}

const finished = (o: TurnOutcome, text: string): TurnOutcome => ({
  ...o,
  status: "completed",
  text,
  error: null,
  errorCategory: null,
});

/** A worker's turn: finished when its report is whole and marked. */
export function reportedEnd(
  task: Pick<Task, "cliEnvelope" | "revision">,
  o: TurnOutcome,
): TurnOutcome {
  const text = lastWords(o);
  if (!text) return o;
  if (parseEnvelope(takeBlocked(text).text).status !== null) return finished(o, text);
  return task.cliEnvelope?.rev === task.revision && writtenEnd(o) ? finished(o, text) : o;
}

/**
 * The agent's own turn in the chat: finished when its last message carries the
 * answer's prefix, or when the error only repeats that message. Another error may
 * have cut the turn after an interim line: that stays a failure.
 */
export function answeredEnd(o: TurnOutcome): TurnOutcome {
  const text = lastWords(o);
  if (!text) return o;
  if (/^\[\[(answer|reply|silent)\]\]/.test(text)) return finished(o, text);
  return o.error?.trim() === text && writtenEnd(o) ? finished(o, text) : o;
}
