import { expect, test } from "bun:test";
import { noteItem } from "./hindsight.ts";
import { addNote, alignSync, replaceNote } from "./notes.ts";
import { refusedKind, sensitiveKind } from "./sensitive.ts";
import type { Note } from "./types.ts";

// Made-up examples, here and below.
const ADDRESS_AND_HEALTH = [
  "Lives at Calle Mallorca 245, 3º 2ª",
  "Адрес: ул. Ленина, д. 5, кв. 12",
  "Takes 20 mg of sertraline for depression",
  "Диагноз: диабет второго типа",
  "Alergia a la penicilina",
];

test("notes with a secret or a card, account or document number are refused, typed by hand too", () => {
  for (const by of ["agent", "user"] as const)
    for (const text of [
      "IBAN ES9121000418450200051332 для аренды",
      "карта 4111 1111 1111 1111",
      "NIE X1234567L",
      "паспорт AB1234567",
      "пароль: hunter2",
      "ghp_abcdefghijklmnopqrstuvwxyz0123456789",
      // An address or a health fact does not carry a secret through.
      "Адрес: ул. Ленина, д. 5, кв. 12, IBAN ES9121000418450200051332",
      "Диагноз: диабет; пароль: hunter2",
      // Nor a long token that matches no named pattern.
      "Lives at Calle Mallorca 245, key Ab3dEf6hIj9kLm2nOp5qRs8tUv1wXy4zA7bC0dE",
      "Takes 20 mg of sertraline; key Ab3dEf6hIj9kLm2nOp5qRs8tUv1wXy4zA7bC0dE",
    ]) {
      const file = { schema: 1 as const, notes: [] as Note[], retractions: [] };
      const r = addNote(file, { text, by }, true);
      expect(r.ok, `${by}: ${text}`).toBe(false);
      if (!r.ok)
        expect(r.reason).toMatch(/password, a token, or a card, account or document number/);
      expect(file.notes).toHaveLength(0);
    }
});

test("an address or a health fact is saved by any agent and by hand, and never queued for shared memory", () => {
  for (const by of ["agent", "user"] as const)
    for (const text of ADDRESS_AND_HEALTH) {
      // The filter still knows them: that is what keeps them on this machine.
      expect(sensitiveKind(text), text).toMatch(/^(address|health)$/);
      expect(refusedKind(text), text).toBeNull();
      // Shared memory on: saved, local-only, never pending.
      const sending = { schema: 1 as const, notes: [] as Note[], retractions: [] };
      const a = addNote(sending, { text, by }, true);
      expect(a.ok, `${by}: ${text}`).toBe(true);
      if (a.ok) expect(a.note.sync.state, text).toBe("local-only");
      // Shared memory off, then switched on for the agent: still not queued.
      const later = { schema: 1 as const, notes: [] as Note[], retractions: [] };
      const b = addNote(later, { text, by }, false);
      expect(b.ok, `${by}: ${text}`).toBe(true);
      if (b.ok) expect(b.note.sync.state).toBe("off");
      expect(alignSync(later, true)).toBe(true);
      expect(later.notes.map((n) => n.sync.state)).toEqual(["local-only"]);
    }
});

test("a local-only note edited to clean text sends one document without 'replaces'", () => {
  // A note saved before refusals covered hand-typed notes.
  const file = { schema: 1 as const, notes: [] as Note[], retractions: [] };
  const a = addNote(file, { text: "Аренду платить вовремя.", by: "user" }, true);
  if (!a.ok) throw new Error("add");
  a.note.text = "IBAN ES9121000418450200051332 для аренды";
  a.note.sync.state = "local-only";
  const b = replaceNote(
    file,
    { id: a.note.id, text: "Аренду платить до 5-го числа.", by: "user" },
    true,
  );
  if (!b.ok) throw new Error("replace");
  expect(b.note.sync.state).toBe("pending");
  const item = noteItem(b.note, { slug: "s", name: "S", tags: [] }, "bb-agents");
  expect(String(item.content)).not.toContain("replaces");
  expect(String(item.content)).not.toContain("ES91");
});

test("a health note edits freely and stays local-only; a secret added to it refuses the edit", () => {
  const file = { schema: 1 as const, notes: [] as Note[], retractions: [] };
  const ok = addNote(file, { text: "Takes 20 mg of sertraline for depression", by: "agent" }, true);
  expect(ok.ok).toBe(true);
  if (!ok.ok) throw new Error("add");
  expect(ok.note.sync.state).toBe("local-only");
  // An edit to another health fact, with an address: kept, still local-only.
  const edit = replaceNote(
    file,
    { id: ok.note.id, text: "Диагноз: диабет, адрес: ул. Ленина, д. 5, кв. 12", by: "user" },
    true,
  );
  expect(edit.ok).toBe(true);
  if (edit.ok) expect(edit.note.sync.state).toBe("local-only");
  // A number in the edit: refused, the note keeps its text.
  const refused = replaceNote(
    file,
    { id: ok.note.id, text: "Аллергия на пенициллин, NIE X1234567L", by: "user" },
    true,
  );
  expect(refused.ok).toBe(false);
  expect(file.notes).toHaveLength(1);
  expect(file.notes[0]?.text).toBe("Диагноз: диабет, адрес: ул. Ленина, д. 5, кв. 12");
  // Edited to plain text it goes to shared memory like any other note.
  const plain = replaceNote(file, { id: ok.note.id, text: "Короткие ответы.", by: "user" }, true);
  expect(plain.ok).toBe(true);
  if (plain.ok) expect(plain.note.sync.state).toBe("pending");
});

test("a note already in shared memory, edited to an address or a health fact, stops there", () => {
  for (const was of ["pending", "synced"] as const) {
    const file = { schema: 1 as const, notes: [] as Note[], retractions: [] };
    const a = addNote(file, { text: "Счета оплачивать до 5-го числа.", by: "user" }, true);
    if (!a.ok) throw new Error("add");
    a.note.sync.state = was;
    const b = replaceNote(
      file,
      { id: a.note.id, text: "Счета приходят на ул. Ленина, д. 5, кв. 12", by: "user" },
      true,
    );
    expect(b.ok, was).toBe(true);
    // Not pending: the sender takes only pending notes, so the new text never leaves.
    if (b.ok) expect(b.note.sync.state, was).toBe("local-only");
  }
});
