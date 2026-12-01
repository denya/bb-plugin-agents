// B-207 (AGT-184): 15,000 characters of notes per agent by default, a limit per
// agent, a warning from 90 %, a refusal only past the limit.
import { expect, test } from "bun:test";
import { addNote, notesUsed, replaceNote } from "./notes.ts";
import { buildSeed } from "./seed.ts";
import { LIMITS, type NotesJson, notesLimitOf } from "./types.ts";

const note = (i: number, text: string) => ({
  id: `n_${String(i).padStart(8, "0")}`,
  text,
  kind: "preference",
  by: "user",
  createdAt: "2026-12-01T10:00:00.000Z",
  updatedAt: "2026-12-01T10:00:00.000Z",
  rev: 1,
  sync: { state: "local", rev: 0, at: null, error: null },
});

/** Notes whose used size (as the plugin counts it) is exactly `chars`. */
const filled = (chars: number): NotesJson => {
  const notes: ReturnType<typeof note>[] = [];
  while (notesUsed(notes as never) < chars - 600) notes.push(note(notes.length, "x".repeat(400)));
  const rest = chars - notesUsed(notes as never);
  const probe = note(notes.length, "x");
  const over = notesUsed([...notes, probe] as never) - notesUsed(notes as never) - 1;
  notes.push(note(notes.length, "x".repeat(rest - over)));
  return { schema: 1, notes } as unknown as NotesJson;
};

test("done test: a new note is accepted at 4,950 of 15,000, with no warning", () => {
  expect(LIMITS.notes).toBe(15_000);
  const file = filled(4_950);
  expect(notesUsed(file.notes)).toBe(4_950);
  const r = addNote(file, { text: "Answer in Russian.", by: "agent" }, false);
  expect(r.ok).toBe(true);
  expect(r.ok && r.warning).toBeFalsy();
});

test("from 90 % (13,500) the save goes with a warning; past the limit it is refused", () => {
  const near = filled(13_500);
  const w = addNote(near, { text: "One more rule.", by: "agent" }, false);
  expect(w.ok).toBe(true);
  expect(w.ok && w.warning).toContain("Merge related notes");
  const full = filled(14_900);
  const r = addNote(full, { text: "y".repeat(200), by: "agent" }, false);
  expect(r.ok).toBe(false);
  expect(!r.ok && r.reason).toContain("Memory is full");
  const id = full.notes[0]?.id as string;
  expect(replaceNote(full, { id, text: "short", by: "agent" }, false).ok).toBe(true);
});

test("a per-agent limit is respected, within range; out of range falls back to the default", () => {
  expect(notesLimitOf({ notesLimit: 20_000 })).toBe(20_000);
  expect(notesLimitOf({ notesLimit: 50 })).toBe(15_000);
  expect(notesLimitOf({})).toBe(15_000);
  const file = filled(15_000);
  expect(addNote(file, { text: "over the default", by: "user" }, false).ok).toBe(false);
  expect(addNote(file, { text: "fits in 20k", by: "user" }, false, undefined, 20_000).ok).toBe(
    true,
  );
  const small = filled(2_000);
  expect(addNote(small, { text: "z".repeat(100), by: "user" }, false, undefined, 2_000).ok).toBe(
    false,
  );
});

test("the seed keeps identity, state and bindings whole; notes get the room left", () => {
  const notes = filled(15_000).notes;
  const seed = buildSeed({
    name: "Big",
    identity: "I".repeat(12_000),
    notes,
    notesLimit: 15_000,
    state: "STATE-END",
    bindings: [],
    projectName: () => null,
  });
  expect(seed.length).toBeLessThanOrEqual(32_000);
  expect(seed).toContain("STATE-END");
  expect(seed).toContain("The prompt is full");
});
