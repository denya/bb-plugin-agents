// AGT-272: two plugin copies on one agents folder no longer number chat records twice.
// AGT-604: nor does the older copy write any of its other files over the newer copy's.
import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { duplicateIds } from "./doctor.ts";
import { newAgentJson, Store, StoreClosedError, testHooks } from "./store.ts";

const line = (n: number) =>
  ({ kind: "notice", level: "info", text: `x${n}`, eventKey: null }) as never;
const task = (ref: string) => ({ ref, state: "done" }) as never;
const refs = async (root: string) =>
  (
    JSON.parse(await readFile(join(root, "s", "tasks.json"), "utf8")).tasks as { ref: string }[]
  ).map((t) => t.ref);

/** A plugin start, in the order server.ts uses: claim the folder, then read it. */
async function start(root: string): Promise<Store> {
  const store = new Store(root);
  await store.claimWriter();
  await store.loadAll();
  return store;
}

/** A folder with one agent, open in its first copy. */
async function first(): Promise<{ root: string; a: Store }> {
  const root = join(await mkdtemp(join(tmpdir(), "writer-")), "agents");
  const a = await start(root);
  await a.create(newAgentJson({ slug: "s", name: "S" }), "");
  return { root, a };
}

afterEach(() => {
  testHooks.beforeCommit = undefined;
});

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

test("AGT-604: a first start without a mark or a folder works, and an ordinary write lands", async () => {
  const { root, a } = await first();
  a.require("s").tasks.tasks.push(task("t_1"));
  await a.saveTasks("s");
  expect(await refs(root)).toEqual(["t_1"]);
  expect((await readdir(join(root, "s"))).filter((n) => n.includes(".tmp-"))).toEqual([]);
});

test("AGT-604: an older copy saves none of its files once a newer copy claims the folder", async () => {
  const saves: Record<string, (s: Store) => Promise<unknown>> = {
    tasks: (s) => s.saveTasks("s"),
    agent: (s) => s.saveAgent("s"),
    routines: (s) => s.saveRoutines("s"),
    exchanges: (s) => s.saveExchanges("s"),
    routes: (s) => s.saveRoutes("s"),
    probes: (s) => s.saveProbesFile("s", { schema: 1 }),
    bindings: (s) => s.saveBindings(),
    probeReader: (s) => s.saveProbeReader("x", {}),
    chatRepair: (s) => s.repairDuplicateIds("s"),
  };
  for (const [name, save] of Object.entries(saves)) {
    const { root, a } = await first();
    await a.append("s", line(1));
    // The repair writes only when a number is used twice.
    const chat = a.require("s").chat;
    if (name === "chatRepair") chat.push({ ...chat[0] } as never);
    const b = await start(root);
    b.require("s").tasks.tasks.push(task("t_new"));
    await b.saveTasks("s");
    const before = await readFile(join(root, "s", "chat.jsonl"), "utf8");
    const saved = await save(a).then(
      () => "written",
      (err: Error) => err.name,
    );
    expect([name, saved]).toEqual([name, "StoreClosedError"]);
    expect(await refs(root)).toEqual(["t_new"]);
    expect(await readFile(join(root, "s", "chat.jsonl"), "utf8")).toBe(before);
    // The refusal closed the copy: it stays closed even without a mark to read.
    await rm(join(root, ".writer"));
    await expect(a.saveAgent("s")).rejects.toBeInstanceOf(StoreClosedError);
  }
});

test("AGT-604: a write that began before close() or before a newer copy's claim does not land", async () => {
  for (const reload of [
    async (a: Store) => a.close(),
    async (_a: Store, root: string) => void (await start(root)),
  ]) {
    const { root, a } = await first();
    a.require("s").tasks.tasks.push(task("t_late"));
    testHooks.beforeCommit = async () => {
      testHooks.beforeCommit = undefined;
      await reload(a, root);
    };
    await expect(a.saveTasks("s")).rejects.toBeInstanceOf(StoreClosedError);
    expect(await refs(root)).toEqual([]);
    expect((await readdir(join(root, "s"))).filter((n) => n.includes(".tmp-"))).toEqual([]);
  }
});

test("AGT-604: two reloads in a row leave only the newest copy writing", async () => {
  // The order every test here starts in is the plugin's own.
  const server = await readFile(join(import.meta.dir, "..", "server.ts"), "utf8");
  expect(server).toMatch(/await store\.claimWriter\(\);\s+await store\.loadAll\(\);/);
  const { root, a } = await first();
  const b = await start(root);
  const c = await start(root);
  c.require("s").tasks.tasks.push(task("t_c"));
  await c.saveTasks("s");
  for (const old of [a, b])
    await expect(old.saveTasks("s")).rejects.toBeInstanceOf(StoreClosedError);
  await c.append("s", line(1));
  expect(await refs(root)).toEqual(["t_c"]);
});

test("AGT-604: 100 reloads at random points of a save lose no acknowledged write and land no stale one", async () => {
  // Fixed seed: the pauses repeat (the order of file operations is the system's).
  let seed = 604;
  const random = () => {
    seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
  const { root, a } = await first();
  // Counted in file operations, so a pause keeps its length next to a save or a load.
  const pause = async (most: number) => {
    const steps = Math.floor(random() * most);
    for (let i = 0; i < steps; i++) await readdir(root);
  };
  let current = a;
  let acknowledged: string[] = [];
  let chat: string[] = [];
  let landed = 0;
  // Mostly short, now and then long enough to outlast a whole start.
  testHooks.beforeCommit = () => pause(random() < 0.2 ? 40 : 4);
  for (let n = 0; n < 100; n++) {
    const old = current;
    // The old copy saves on and on through the reload, until a save is refused.
    const saves = (async () => {
      for (let k = 0; ; k++) {
        old.require("s").tasks.tasks.push(task(`t_old${n}_${k}`));
        const snapshot = old.require("s").tasks.tasks.map((t) => t.ref);
        if (
          !(await old.saveTasks("s").then(
            () => true,
            () => false,
          ))
        )
          return;
        acknowledged = snapshot;
        landed += 1;
      }
    })();
    const said = old.append("s", line(n)).then(
      (e) => (e as { id: string }).id,
      () => null,
    );
    await pause(30);
    if (random() < 0.3) old.close();
    current = await start(root);
    const loaded = current.require("s").tasks.tasks.map((t) => t.ref);
    await saves;
    const id = await said;
    // Every acknowledged save was read by the new copy; the refused one was not.
    if (id) chat = [...chat, id];
    expect([n, loaded]).toEqual([n, acknowledged]);
    expect(current.require("s").chat.map((c) => c.id)).toEqual(chat);
    // What the new copy saves stays, whatever the old one still tries.
    current.require("s").tasks.tasks.push(task(`t_new${n}`));
    await Promise.all([current.saveTasks("s"), old.saveTasks("s").catch(() => {})]);
    acknowledged = [...acknowledged, `t_new${n}`];
    expect([n, await refs(root)]).toEqual([n, acknowledged]);
  }
  // Each round ended in one refused save; saves landed before it too.
  expect(landed).toBeGreaterThan(10);
});
