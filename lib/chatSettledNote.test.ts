import { expect, test } from "bun:test";
import { settledNote } from "./settledNote.ts";
import type { AgentEntry } from "./types.ts";

test("AGT-637: a message about an approval card reads as settled once the card is", () => {
  const note: AgentEntry = {
    id: "c_000005",
    ts: "2026-12-16T14:23:56.000Z",
    kind: "agent",
    text: "The work waits for your approval.",
    aboutCard: ["card-1"],
  };
  expect(settledNote(note)).toBeNull();
  const cardSettledAt = "2026-12-16T14:32:20.000Z";
  const settled = (cardOutcome: AgentEntry["cardOutcome"]) =>
    settledNote({ ...note, cardOutcome, cardSettledAt });
  expect(settled("done")).toEqual({ label: "Card answered", at: cardSettledAt, answered: true });
  expect(settled("declined")).toMatchObject({ label: "Card denied", answered: false });
  expect(settled("expired")).toMatchObject({ label: "Card expired", answered: false });
  expect(settledNote({ ...note, cardOutcome: "done" })?.at).toBe(note.ts);
});
