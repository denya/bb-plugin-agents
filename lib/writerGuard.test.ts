// AGT-272: two plugin copies on one agents folder no longer number chat records twice.
import { expect, test } from "bun:test";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { duplicateIds } from "./doctor.ts";
import { newAgentJson, Store, StoreClosedError } from "./store.ts";

const line = (n: number) =>
  ({ kind: "notice", level: "info", text: `x${n}`, eventKey: null }) as never;

test("AGT-272: the older copy stops writing the chat once a newer copy claims the folder", async () => {
  const root = await mkdtemp(join(tmpdir(), "writer-"));
  const a = new Store(root);
  await a.loadAll();
  await a.create(newAgentJson({ slug: "s", name: "S" }), "");
  await a.claimWriter();
  await a.append("s", line(1));
  const b = new Store(root);
  await b.loadAll();
  await b.claimWriter();
  await expect(a.append("s", line(2))).rejects.toBeInstanceOf(StoreClosedError);
  await b.append("s", line(3));
  expect(await duplicateIds(join(root, "s", "chat.jsonl"))).toBe(0);
});

test("AGT-272: doctor's repair gives later duplicates new numbers and rewrites the chat", async () => {
  const root = await mkdtemp(join(tmpdir(), "writer-"));
  const a = new Store(root);
  await a.loadAll();
  await a.create(newAgentJson({ slug: "s", name: "S" }), "");
  await a.append("s", line(1));
  await a.append("s", line(2));
  const file = join(root, "s", "chat.jsonl");
  const text = await readFile(file, "utf8");
  // A second copy appended a record with an id already used.
  const dup = JSON.parse(text.trim().split("\n").at(-1) as string);
  await writeFile(file, `${text}${JSON.stringify({ ...dup, text: "from the other copy" })}\n`);
  const b = new Store(root);
  await b.loadAll();
  expect(await duplicateIds(file)).toBe(1);
  expect(await b.repairDuplicateIds("s")).toBe(1);
  expect(await duplicateIds(file)).toBe(0);
  expect((await readFile(file, "utf8")).includes("from the other copy")).toBe(true);
});
