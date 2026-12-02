// The user's words of a front-desk turn. Messages that arrive within the wait
// go to the front desk as one turn (Runtime.heldRun); the turn is recorded
// under its first message, which lists the others in `turnWith`. Whatever
// passes on "what the user said in this turn" (a message routed to a thread,
// the source quoted in a request to another agent, the send check) reads the
// whole run here, never the first message alone.

import type { Runtime } from "./runtime.ts";
import type { AttachmentRecord, UserEntry } from "./types.ts";

/**
 * `first` and the messages sent with it as one turn, in order. Only messages
 * from the same kind of sender as `first` join (Security 02.12): an agent's or
 * a thread's text never becomes part of the user's words.
 */
export function runOf(rt: Pick<Runtime, "store">, slug: string, first: UserEntry): UserEntry[] {
  const rest = (first.turnWith ?? [])
    .map((id) => rt.store.entry(slug, id))
    .filter((e): e is UserEntry => e?.kind === "user" && e.sender.kind === first.sender.kind);
  return [first, ...rest];
}

/** Their texts as the front desk got them: joined by a blank line. */
export function runText(rt: Pick<Runtime, "store">, slug: string, first: UserEntry): string {
  return runOf(rt, slug, first)
    .map((e) => e.text.trim())
    .filter(Boolean)
    .join("\n\n");
}

/** Their files, in order. */
export function runAttachments(
  rt: Pick<Runtime, "store">,
  slug: string,
  first: UserEntry,
): AttachmentRecord[] {
  return runOf(rt, slug, first).flatMap((e) => e.attachments);
}
