// AGT-272: two plugin copies on one agents folder no longer number chat records twice.
// AGT-604: nor does the older copy write any of its other files over the newer copy's.
import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import plugin from "../server.ts";
import { accessFilePath, bookPath } from "./access.ts";
import { grantAccess, revokeAccess } from "./accessGrant.ts";
import { duplicateIds } from "./doctor.ts";
import { fakeRuntime, testSettings } from "./fakes.ts";
import { housePause, setAgentPause, setHousePause } from "./pause.ts";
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
    // A mark that is gone does not give the place back.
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
  // Mostly short, now and then long enough to outlast a whole start.
  testHooks.beforeCommit = () => pause(random() < 0.2 ? 40 : 4);
  for (let n = 0; n < 100; n++) {
    const old = current;
    // The old copy saves on and on through the reload, until a save is refused.
    const saved = Promise.withResolvers<void>();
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
        saved.resolve();
      }
    })();
    const said = old.append("s", line(n)).then(
      (e) => (e as { id: string }).id,
      () => null,
    );
    // At least one save is acknowledged before the reload; the rest race it.
    await saved.promise;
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
});

/**
 * server.ts started as BB starts a replacement: in the same process, beside the previous
 * copy. When the start fails BB runs the dispose hooks registered so far, last first, and
 * keeps the previous copy. `afterLoad` runs once the files are loaded (the second settings read).
 */
async function replacement(root: string, afterLoad?: () => Promise<void>) {
  const hooks: (() => unknown)[] = [];
  let reads = 0;
  const get = async () => {
    reads += 1;
    if (reads === 2) await afterLoad?.();
    if (reads > 1) throw new Error("synthetic settings failure");
    return { ...testSettings, agentsRoot: root };
  };
  const error = await (plugin as (bb: never) => Promise<void>)({
    server: { experimental_dataDir: root },
    settings: { define: () => ({ get }) },
    storage: { kv: { get: async () => true } },
    log: { warn() {}, info() {}, error() {} },
    onDispose: (hook: () => unknown) => hooks.push(hook),
  } as never).then(
    () => null,
    (err: Error) => err,
  );
  const mark = await readFile(join(root, ".writer"), "utf8");
  for (const hook of hooks.reverse()) await hook();
  return { error, mark };
}
const outcome = (work: Promise<unknown>) =>
  work.then(
    () => "saved",
    (err: Error) => err.name,
  );

test("AGT-604: a replacement that fails after its load gives the place back; the kept copy loses nothing", async () => {
  const { root, a } = await first();
  const own = await readFile(join(root, ".writer"), "utf8");
  const during: string[] = [];
  const { error, mark } = await replacement(root, async () => {
    a.require("s").tasks.tasks.push(task("t_during"));
    during.push(await outcome(a.saveTasks("s")), await outcome(a.append("s", line(1))));
  });
  expect(error?.message).toBe("synthetic settings failure");
  expect(mark).not.toBe(own);
  // Refused while the replacement had the place, and said so.
  expect(during).toEqual(["StoreClosedError", "StoreClosedError"]);
  a.require("s").tasks.tasks.push(task("t_after"));
  expect([await outcome(a.saveTasks("s")), await outcome(a.append("s", line(2)))]).toEqual([
    "saved",
    "saved",
  ]);
  expect(await refs(root)).toEqual(["t_during", "t_after"]);
});

test("AGT-604: a replacement takes the place before it loads, and gives it back when the load fails", async () => {
  const { root, a } = await first();
  const own = await readFile(join(root, ".writer"), "utf8");
  await mkdir(join(root, "sections.json"));
  const { error, mark } = await replacement(root);
  expect(error?.message).toMatch(/EISDIR|directory/i);
  expect(mark).not.toBe(own);
  a.require("s").tasks.tasks.push(task("t_after"));
  expect([await outcome(a.saveTasks("s")), await outcome(a.append("s", line(1)))]).toEqual([
    "saved",
    "saved",
  ]);
  expect(await refs(root)).toEqual(["t_after"]);
});

test("AGT-604: a copy given up before its claim never takes the place; an old copy's end leaves it alone", async () => {
  const { root, a } = await first();
  // BB gave the start up (its time limit) while the start itself was still going on.
  const late = new Store(root);
  const claim = late.claimWriter();
  late.releaseWriter();
  await expect(claim).rejects.toBeInstanceOf(StoreClosedError);
  await a.saveTasks("s");
  // An ordinary reload: the previous copy is disposed after the new one took the place.
  const b = await start(root);
  a.releaseWriter();
  b.require("s").tasks.tasks.push(task("t_b"));
  await b.saveTasks("s");
  await expect(a.saveTasks("s")).rejects.toBeInstanceOf(StoreClosedError);
  // A copy that gave the place back writes nothing more itself.
  const c = await start(root);
  c.releaseWriter();
  await expect(c.saveTasks("s")).rejects.toBeInstanceOf(StoreClosedError);
  await b.saveTasks("s");
  expect(await refs(root)).toEqual(["t_b"]);
});

test("AGT-604: chat records a failed replacement wrote are kept, and their numbers are not used again", async () => {
  const { root, a } = await first();
  await a.append("s", line(1));
  const b = await start(root);
  await b.append("s", { ...(line(2) as object), text: "ещё", eventKey: "k2" } as never);
  b.releaseWriter();
  expect(await a.append("s", { ...(line(2) as object), eventKey: "k2" } as never)).toBeNull();
  await a.append("s", line(3));
  await a.append("s", line(4));
  expect(await duplicateIds(join(root, "s", "chat.jsonl"))).toBe(0);
  const texts = (s: Store) => s.require("s").chat.map((e) => (e as { text: string }).text);
  expect(texts(a)).toEqual(["x1", "ещё", "x3", "x4"]);
  // The doctor's repair writes the file again from memory: not without such records either.
  const c = await start(root);
  await c.append("s", line(5));
  c.releaseWriter();
  const chat = a.require("s").chat;
  chat.push({ ...chat[0], text: "twice" } as never);
  expect(await a.repairDuplicateIds("s")).toBe(1);
  expect(texts(await start(root)).sort()).toEqual(["twice", "x1", "x3", "x4", "x5", "ещё"]);
});

test("AGT-604: a copy without the place grants no access and ends no pause", async () => {
  const { rt, store, root } = await fakeRuntime({});
  await store.claimWriter();
  const folder = await mkdtemp(join(tmpdir(), "writer-access-"));
  store.require("s").agent.accessFolder = { environmentId: "env_1", path: folder };
  await grantAccess(rt, "s", { hosts: ["one.example"], reason: "r" }, "cli");
  await setAgentPause(rt, "s", true);
  setHousePause(rt, true);
  const files = () =>
    Promise.all(
      [accessFilePath(folder), bookPath(root, "s"), join(root, "pause.json")].map((f) =>
        readFile(f, "utf8"),
      ),
    );
  const before = await files();
  const refused = async () => {
    const grant = grantAccess(rt, "s", { hosts: ["two.example"], reason: "r" }, "cli");
    await expect(grant).rejects.toBeInstanceOf(StoreClosedError);
    expect(() => revokeAccess(rt, "s", { hosts: ["one.example"] })).toThrow(StoreClosedError);
    expect(() => setHousePause(rt, false)).toThrow(StoreClosedError);
    await expect(setAgentPause(rt, "s", false)).rejects.toBeInstanceOf(StoreClosedError);
    expect(await files()).toEqual(before);
    expect(housePause(rt)).not.toBeNull();
    // Kept in memory it would be saved by the next save after the place came back.
    expect(store.require("s").agent.pausedAt).toBeTruthy();
  };
  const b = await start(root);
  await refused();
  b.releaseWriter();
  // A replacement that takes the place in the middle of the save.
  testHooks.beforeCommit = async () => {
    testHooks.beforeCommit = undefined;
    await new Store(root).claimWriter();
  };
  await expect(setAgentPause(rt, "s", false)).rejects.toBeInstanceOf(StoreClosedError);
  await refused();
  rt.dispose();
  await refused();
});

test("AGT-604: a mark that cannot be read refuses every write, says so once, and recovers", async () => {
  const { root, a } = await first();
  const said: string[] = [];
  a.warn = (text) => said.push(text);
  const mark = join(root, ".writer");
  const own = await readFile(mark, "utf8");
  await rm(mark);
  await mkdir(mark);
  a.require("s").tasks.tasks.push(task("t_1"));
  await expect(a.saveTasks("s")).rejects.toBeInstanceOf(StoreClosedError);
  await expect(a.append("s", line(1))).rejects.toBeInstanceOf(StoreClosedError);
  expect(() => setHousePause({ store: a }, false)).toThrow(StoreClosedError);
  expect(said).toHaveLength(1);
  expect(said[0]).toContain(".writer");
  expect(await refs(root)).toEqual([]);
  await rm(mark, { recursive: true });
  await writeFile(mark, own);
  await a.saveTasks("s");
  expect(await refs(root)).toEqual(["t_1"]);
});
