// The user's words of a front-desk turn. Messages that arrive within the wait
// go to the front desk as one turn (Runtime.heldRun); the turn is recorded
// under its first message, which lists the others in `turnWith`. Whatever
// passes on "what the user said in this turn" (a message routed to a thread,
// the source quoted in a request to another agent, the ban check) reads the
// whole run here, never the first message alone.

import { tappedText } from "./choiceText.ts";
import type { Runtime } from "./runtime.ts";
import type { AttachmentRecord, UserEntry } from "./types.ts";

/** The same sender: the same kind, and the same agent or thread (Security 0.4.1, low). */
function sameSender(a: UserEntry["sender"], b: UserEntry["sender"]): boolean {
  if (a.kind !== b.kind) return false;
  // Security 0.4.2 re-check (low): and the same kind of request (origin, taint),
  // so an agent's clean request and its tainted result never join one run.
  if (a.kind === "agent" && b.kind === "agent")
    return (
      a.slug === b.slug &&
      (a.exchange?.origin ?? null) === (b.exchange?.origin ?? null) &&
      !!a.exchange?.tainted === !!b.exchange?.tainted &&
      (a.exchange?.depth ?? 0) === (b.exchange?.depth ?? 0) &&
      // Security 0.4.2 (low): a reply and a result never join one run.
      (a.returnOf?.kind ?? null) === (b.returnOf?.kind ?? null) &&
      // Security 0.4.2 (low): the user's quote of one message never covers another's text.
      JSON.stringify(a.userSource ?? null) === JSON.stringify(b.userSource ?? null)
    );
  if (a.kind === "agent-thread" && b.kind === "agent-thread") return a.threadId === b.threadId;
  return true;
}

/**
 * `first` and the messages sent with it as one turn, in order. Only messages
 * from the same sender as `first` join (Security 02.12, 0.4.1): another
 * agent's or another thread's text never becomes part of these words.
 */
export function runOf(rt: Pick<Runtime, "store">, slug: string, first: UserEntry): UserEntry[] {
  const rest = (first.turnWith ?? [])
    .map((id) => rt.store.entry(slug, id))
    .filter((e): e is UserEntry => e?.kind === "user" && sameSender(e.sender, first.sender));
  return [first, ...rest];
}

/**
 * AGT-629: every message of the turn was typed by the user on the Agents page:
 * no tap (whose text holds the card's own words), no other program's call.
 */
export const runTyped = (rt: Pick<Runtime, "store">, slug: string, first: UserEntry): boolean =>
  runOf(rt, slug, first).every((e) => e.typed === true && !e.choice && !e.workPick);

/** Their texts as the front desk got them: joined by a blank line. */
export function runText(
  rt: Pick<Runtime, "store">,
  slug: string,
  first: UserEntry,
  verbatim = false,
): string {
  return runOf(rt, slug, first)
    .map((e) => {
      // AGT-496: a tap reads as its label, its question and the action it approves.
      const said = tappedText(rt, slug, e) ?? e.text;
      // AGT-600: a tap that chose a work comes after the message it is about.
      const text = e.workPick?.text ? `${e.workPick.text}\n\n${said}` : said;
      return verbatim ? text : text.trim();
    })
    .filter(Boolean)
    .join("\n\n");
}

/**
 * AGT-600: the user's button only chose which work their message is about. Nothing
 * reads such a turn, or the message it carries, as the user's yes.
 */
export const isWorkPick = (rt: Pick<Runtime, "store">, slug: string, first: UserEntry): boolean =>
  runOf(rt, slug, first).some((e) => !!e.workPick);

/** Their files, in order. */
export function runAttachments(
  rt: Pick<Runtime, "store">,
  slug: string,
  first: UserEntry,
): AttachmentRecord[] {
  return runOf(rt, slug, first).flatMap((e) => e.attachments);
}
