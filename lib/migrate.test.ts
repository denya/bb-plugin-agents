import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrateAll } from "./migrate.ts";
import { notesFromMemory } from "./notes.ts";
import { newAgentJson, Store } from "./store.ts";

test("MEMORY.md becomes dated notes; files unchanged; a second start changes nothing; sandbox stays off", async () => {
  const root = await mkdtemp(join(tmpdir(), "agents-mig-"));
  const store = new Store(root);
  await store.loadAll();
  for (const slug of ["budget-copy", "sandbox-test"]) {
    const legacy = { ...newAgentJson({ slug, name: slug }), schema: 1 } as Record<string, unknown>;
    for (const k of [
      "sectionId",
      "order",
      "avatar",
      "model",
      "hindsightTags",
      "hindsightSync",
      "seedDirty",
    ])
      delete legacy[k];
    legacy.board = "EX";
    await store.create(legacy as never, "Rules.");
    await writeFile(
      join(store.dir(slug), "MEMORY.md"),
      "- 2026-11-20: Перед изменениями в бюджете показывать таблицу.\n- 2026-11-27: Ответы короткие.\n",
    );
  }
  for (const slug of ["budget-copy", "sandbox-test"]) {
    const r = store.require(slug);
    r.notes = { schema: 1, notes: [], retractions: [] };
  }
  // The store created notes.json; remove it so the migration step runs.
  for (const slug of ["budget-copy", "sandbox-test"]) await rm(join(store.dir(slug), "notes.json"));
  const memBefore = await readFile(join(store.dir("budget-copy"), "MEMORY.md"));
  await migrateAll(store, { hindsightConfigured: true });
  const config = JSON.parse(await readFile(join(store.dir("budget-copy"), "agent.json"), "utf8"));
  expect(config).not.toHaveProperty("board");
  expect(await store.readFileText("budget-copy", "identity")).toBe("Rules.");
  const notes = store.require("budget-copy").notes.notes;
  expect(notes.map((n) => [n.createdAt.slice(0, 10), n.text])).toEqual([
    ["2026-11-20", "Перед изменениями в бюджете показывать таблицу."],
    ["2026-11-27", "Ответы короткие."],
  ]);
  expect(await readFile(join(store.dir("budget-copy"), "MEMORY.md"))).toEqual(memBefore);
  expect(store.require("sandbox-test").agent.hindsightSync).toBe(false);
  expect(store.require("sandbox-test").notes.notes.every((n) => n.sync.state === "off")).toBe(true);
  expect(await migrateAll(store, { hindsightConfigured: true })).toEqual([]);
});

test("lines of an old MEMORY.md that look like an address or a health fact come in local-only", () => {
  const notes = notesFromMemory(
    [
      "- 2026-11-01: Короткие ответы, без вступлений.",
      "- 2026-11-02: Адрес: ул. Ленина, д. 5, кв. 12",
      "- 2026-11-03: Takes 20 mg of sertraline for depression",
    ].join("\n"),
    true,
    "2026-11-30T00:00:00.000Z",
  );
  expect(notes.map((n) => n.sync.state)).toEqual(["pending", "local-only", "local-only"]);
});
