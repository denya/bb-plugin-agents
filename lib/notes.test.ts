import { expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineCli } from "@get-bb/plugin-sdk";
import { scanText } from "../scripts/privacy-guard.ts";
import { moreCommands } from "./cliMore.ts";
import { fakeRuntime } from "./fakes.ts";
import { noteItem } from "./hindsight.ts";
import { addNote, alignSync, renderNotes, replaceNote } from "./notes.ts";
import { refusedKind, sensitiveKind } from "./sensitive.ts";
import { newAgentJson, Store } from "./store.ts";
import type { Note, NotesJson } from "./types.ts";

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

test("sensitive patterns; links, UUIDs and long file names are fine", () => {
  for (const bad of [
    "IBAN ES9121000418450200051332",
    "карта 4111 1111 1111 1111",
    "4111111111111111",
    "NIE X1234567L",
    "паспорт AB1234567",
    "пароль: hunter2",
    "sk-abcdefghijklmnopqrstuvwxyz0123",
    "ghp_abcdefghijklmnopqrstuvwxyz0123456789",
    "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc",
    "key Ab3dEf6hIj9kLm2nOp5qRs8tUv1wXy4zA7bC0dE",
  ]) {
    expect(sensitiveKind(bad), bad).not.toBeNull();
    expect(refusedKind(bad), bad).not.toBeNull();
  }
  for (const ok of [
    "id 123e4567-e89b-12d3-a456-426614174000",
    "см. https://www.notion.so/Clients-Ab3dEf6hIj9kLm2nOp5qRs8tUv1wXy4z?pvs=4",
    "файл weekly-report-for-the-accountant-november-2026-final.md",
    "Показывать таблицу «было → станет» перед правками в бюджете.",
  ]) {
    expect(sensitiveKind(ok), ok).toBeNull();
    expect(refusedKind(ok), ok).toBeNull();
  }
});

test("bb agents set --health-notes is an unknown option now", async () => {
  const { rt } = await fakeRuntime({});
  const cli = defineCli({ name: "agents", summary: "t", commands: moreCommands(rt, (s) => s) });
  const out = await cli.run(["set", "s", "--health-notes", "on"], {
    signal: new AbortController().signal,
  });
  expect(out.exitCode).not.toBe(0);
  expect(`${out.stdout ?? ""}${out.stderr ?? ""}`).toMatch(/health-notes/);
});

test("an agent.json that still carries healthNotes: true loads", async () => {
  const root = await mkdtemp(join(tmpdir(), "agents-hn-"));
  const first = new Store(root);
  await first.loadAll();
  await first.create({ ...newAgentJson({ slug: "h", name: "H" }), healthNotes: true }, "");
  const again = new Store(root);
  await again.loadAll();
  expect(again.get("h")?.agent.name).toBe("H");
});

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

test("P0 kept 2: a private value or a secret in a public file is caught by the privacy guard", () => {
  expect(scanText("a.md", "call Jane Q. Example", ["Jane Q. Example"], [])).toEqual([
    "a.md: a private value (15 chars)",
  ]);
  expect(scanText("c.md", "nothing private here", ["Jane Q. Example"], [])).toEqual([]);
});
