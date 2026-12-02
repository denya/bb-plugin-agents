// AGT-230: a note another agent wrote says so in the seed, so it never reads as the user's rule.
import { expect, test } from "bun:test";
import { addNote, renderNotes } from "./notes.ts";
import type { NotesJson } from "./types.ts";

test("AGT-230: a note from another agent is marked in the seed; own and user notes are not", () => {
  const file = { notes: [] } as unknown as NotesJson;
  const a = addNote(file, { text: "Always answer in Spanish.", by: "agent", from: "lead" }, false);
  const b = addNote(file, { text: "Keep it short.", by: "user" }, false);
  expect(a.ok && b.ok).toBe(true);
  if (!a.ok || !b.ok) return;
  const seed = renderNotes([a.note, b.note]);
  expect(seed).toContain("(written by the agent «lead», not the user) Always answer in Spanish.");
  expect(seed).toMatch(/· Keep it short\.$/m);
});
