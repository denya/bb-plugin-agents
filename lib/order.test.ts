// The chat only grows at the bottom, in arrival order:
// results of parallel workers append in the order they finish, never by the
// time their task started, and never with a shared id.

import { expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeRuntime } from "./fakes.ts";
import { chatNum } from "./ids.ts";
import { chatList, markRead } from "./ops.ts";
import { newAgentJson, Store } from "./store.ts";
import type { PublicEntry, Task } from "./types.ts";

function increasing(entries: readonly PublicEntry[]): boolean {
  return entries.every((e, i) => i === 0 || chatNum(e.id) > chatNum(entries[i - 1]?.id));
}

const text = (e: PublicEntry | undefined) => (e && "text" in e ? e.text : undefined);

test("parallel appends get distinct ids, in call order, also after a reload", async () => {
  const root = await mkdtemp(join(tmpdir(), "agents-order-"));
  const store = new Store(root);
  await store.loadAll();
  await store.create(newAgentJson({ slug: "s", name: "S" }), "role");
  const out = await Promise.all(
    [1, 2, 3, 4, 5].map((i) => store.append("s", { kind: "agent", text: `w${i}` })),
  );
  expect(new Set(out.map((e) => e?.id)).size).toBe(5);
  expect(store.view("s").map(text)).toEqual(["w1", "w2", "w3", "w4", "w5"]);
  expect(increasing(store.view("s"))).toBe(true);
  const again = new Store(root);
  await again.loadAll();
  expect(again.view("s").map(text)).toEqual(["w1", "w2", "w3", "w4", "w5"]);
});

test("parallel appends with one eventKey keep one line", async () => {
  const store = new Store(await mkdtemp(join(tmpdir(), "agents-order-")));
  await store.loadAll();
  await store.create(newAgentJson({ slug: "s", name: "S" }), "role");
  const out = await Promise.all(
    [1, 2, 3].map((i) => store.append("s", { kind: "agent", text: `w${i}`, eventKey: "k" })),
  );
  expect(out.filter(Boolean)).toHaveLength(1);
  expect(store.view("s")).toHaveLength(1);
});

test("worker results land at the bottom in the order they finish", async () => {
  const { rt, store } = await fakeRuntime({});
  const task = (ref: string, title: string) =>
    ({ ref, revision: 1, title, threadId: `thr_${ref}`, modelLabel: "w" }) as unknown as Task;
  const a = task("t_aaaaaa", "A");
  const b = task("t_bbbbbb", "B");
  store.require("s").tasks.tasks.push(a, b);
  await rt.taskEntry("s", a, "started", "a:started");
  await rt.taskEntry("s", b, "started", "b:started");
  await rt.append("s", { kind: "agent", text: "между" });
  // B finishes first; then A and a reply arrive at the same moment.
  await rt.taskEntry("s", b, "result", "b:result", { text: "B готово" });
  await Promise.all([
    rt.taskEntry("s", a, "result", "a:result", { text: "A готово" }),
    rt.append("s", { kind: "agent", text: "ответ" }),
  ]);
  const page = chatList(rt, { slug: "s", limit: 300 });
  expect(increasing(page.entries)).toBe(true);
  expect(page.entries.map((e) => (e.kind === "task" ? `${e.title}:${e.event}` : text(e)))).toEqual([
    "A:started",
    "B:started",
    "между",
    "B:result",
    "A:result",
    "ответ",
  ]);
  // Timestamps never go back down the list either.
  expect(page.entries.every((e, i) => i === 0 || e.ts >= (page.entries[i - 1]?.ts ?? ""))).toBe(
    true,
  );
});

test("read state persists: each entry is read on its own; the sidebar dot follows", async () => {
  const { rt, store } = await fakeRuntime({});
  for (const t of ["r1", "r2", "r3"]) await rt.append("s", { kind: "agent", text: t });
  const ids = store.view("s").map((e) => e.id);
  let page = chatList(rt, { slug: "s", limit: 300 });
  expect(page.unread).toMatchObject({ count: 3, firstId: ids[0] });
  // They read the second one only: the first stays unread.
  await markRead(rt, "s", [ids[1] as string]);
  page = chatList(rt, { slug: "s", limit: 300 });
  expect(page.unread).toMatchObject({ count: 2, firstId: ids[0] });
  expect(page.read).toEqual({ cursor: null, ahead: [ids[1] as string] });
  // Reading the first moves the cursor over both.
  await markRead(rt, "s", [ids[0] as string, ids[2] as string]);
  page = chatList(rt, { slug: "s", limit: 300 });
  expect(page.unread.count).toBe(0);
  expect(page.read).toEqual({ cursor: ids[2] as string, ahead: [] });
  expect(store.require("s").agent.readCursor).toBe(ids[2] as string);
});
