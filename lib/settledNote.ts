// AGT-637: the agent's message about an approval card, once that card is
// settled (AGT-636 sets `cardOutcome` and `cardSettledAt` on the entry). It was
// true when it was written; now it reads as settled. Pure, no I/O.

import type { AgentEntry } from "./types.ts";

export interface SettledNote {
  /** «Card answered», «Card denied», «Card expired»… */
  label: string;
  /** When the card was settled; the message's own time when that is not known. */
  at: string;
  answered: boolean;
}

/** Null while the card waits, or for a message about no card. */
export function settledNote(
  e: Pick<AgentEntry, "ts" | "cardOutcome" | "cardSettledAt">,
): SettledNote | null {
  if (!e.cardOutcome) return null;
  const how = {
    done: "answered",
    declined: "denied",
    expired: "expired",
    cancelled: "cancelled",
    closed: "closed",
    dismissed: "dismissed",
  }[e.cardOutcome];
  return {
    label: `Card ${how ?? "closed"}`,
    at: e.cardSettledAt ?? e.ts,
    answered: e.cardOutcome === "done",
  };
}
