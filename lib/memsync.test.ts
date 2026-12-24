// Shared memory on a fake fetch: what is sent, when, and what is never sent.

import { expect, test } from "bun:test";
import { fakeRuntime } from "./fakes.ts";
import { Hindsight } from "./hindsight.ts";
import { MemorySync } from "./memsync.ts";
import { addNote, removeNote, replaceNote } from "./notes.ts";
import { newAgentJson } from "./store.ts";
import { startTask } from "./tasks.ts";

type Answer = { status: number; body?: unknown } | Error;

async function setup(
  url: string,
  answers: (body: { items?: Array<{ document_id: string }> }) => Answer,
) {
  const calls: Array<{
    url: string;
    init: RequestInit;
    body: { items?: Array<{ document_id: string; content: string }> };
  }> = [];
  const fetchImpl = async (u: string, init: RequestInit) => {
    const body = init.body ? JSON.parse(String(init.body)) : {};
    calls.push({ url: u, init, body });
    const a = answers(body);
    if (a instanceof Error) throw a;
    return new Response(JSON.stringify(a.body ?? {}), { status: a.status });
  };
  const hs = new Hindsight(
    () => ({
      url,
      bank: "bb-agents-test",
      headers: { Authorization: "Bearer x" },
      writer: "bb-agents",
    }),
    fetchImpl,
  );
  const { rt } = await fakeRuntime({});
  rt.memory = new MemorySync(rt, hs, () => "bb-agents");
  rt.store.require("s").agent.hindsightSync = true;
  return { rt, hs, calls, sync: rt.memory };
}

const TS = "https://hindsight.example.ts.net:8447";

test("a note is copied once as revision 1; an edit sends r2 that names the old text", async () => {
  const { rt, calls, sync } = await setup(TS, () => ({ status: 200 }));
  const file = rt.store.require("s").notes;
  const a = addNote(file, { text: "Показывать таблицу «было → станет».", by: "user" }, true);
  if (!a.ok) throw new Error("add");
  expect(await sync.flush()).toEqual({ sent: 1 });
  expect(calls[0]?.url).toBe(`${TS}/v1/default/banks/bb-agents-test/memories`);
  expect(calls[0]?.init.redirect).toBe("error");
  expect(calls[0]?.body.items?.[0]?.document_id).toBe(`bb-agents:s:${a.note.id}:r1`);
  expect(file.notes[0]?.sync).toMatchObject({ state: "synced", rev: 1 });
  replaceNote(file, { id: a.note.id, text: "Показывать таблицу до и после.", by: "user" }, true);
  await sync.flush();
  const r2 = calls[1]?.body.items?.[0];
  expect(r2?.document_id).toBe(`bb-agents:s:${a.note.id}:r2`);
  expect(r2?.content).toContain("It replaces the note of");
  expect(r2?.content).toContain("«Показывать таблицу «было → станет».»");
});

test("a refused note fails alone; the others are sent", async () => {
  const { rt, sync } = await setup(TS, (b) =>
    (b.items ?? []).some((i) => i.document_id.endsWith(":r1") && (b.items?.length ?? 0) > 1)
      ? { status: 422 }
      : (b.items?.[0]?.document_id ?? "").includes("bad")
        ? { status: 422 }
        : { status: 200 },
  );
  const file = rt.store.require("s").notes;
  addNote(file, { text: "Первая заметка.", by: "user" }, true);
  addNote(file, { text: "Вторая заметка.", by: "user" }, true);
  // Make the second one's document id recognisable as the refused one.
  const second = file.notes[1];
  if (second) second.id = "n_bad000";
  await sync.flush();
  expect(file.notes.map((n) => n.sync.state)).toEqual(["synced", "failed"]);
});

test("a server error, a redirect or a refused credential keeps notes pending; memory is down", async () => {
  for (const answer of [
    { status: 503 },
    { status: 302 },
    new TypeError("fetch failed: redirect mode is error"),
  ]) {
    const { rt, hs, sync } = await setup(TS, () => answer);
    const file = rt.store.require("s").notes;
    addNote(file, { text: "Заметка.", by: "user" }, true);
    await sync.flush();
    expect(file.notes[0]?.sync.state).toBe("pending");
    expect(hs.state).toBe("down");
    expect(sync.status()).toMatchObject({ state: "down", pending: 1 });
  }
});

test("off: no address, an address off the tailnet, or the switch off sends nothing", async () => {
  for (const url of [
    "",
    "https://hindsight.example.com",
    "http://100.100.100.100",
    "https://user:pw@x.ts.net",
  ]) {
    const { rt, calls, sync } = await setup(url, () => ({ status: 200 }));
    addNote(
      rt.store.require("s").notes,
      { text: "Заметка.", by: "user" },
      rt.hindsightSending("s"),
    );
    await sync.flush(true);
    expect(calls).toHaveLength(0);
    expect(rt.store.require("s").notes.notes[0]?.sync.state).toBe("off");
  }
  const { rt, calls, sync } = await setup(TS, () => ({ status: 200 }));
  rt.store.require("s").agent.hindsightSync = false;
  addNote(rt.store.require("s").notes, { text: "Заметка.", by: "user" }, rt.hindsightSending("s"));
  await sync.flush(true);
  expect(calls).toHaveLength(0);
});

test("recall wraps facts as data; off and errors give a reason", async () => {
  const { sync } = await setup(TS, () => ({
    status: 200,
    body: {
      results: [{ text: "Аня живёт в Валенсии.", occurred_start: "2026-11-03T00:00:00Z" }],
    },
  }));
  const r = await sync.recall("s", "где живёт", "all");
  expect(r).toMatchObject({ ok: true });
  if (r.ok) {
    expect(r.text).toContain("<agents-recall>");
    expect(r.text).toContain("- 2026-11-03 · Аня живёт в Валенсии.");
  }
  // A topic search with no topic tags is refused, never widened to the whole bank.
  const calls = await setup(TS, () => ({ status: 200, body: { results: [] } }));
  expect(await calls.sync.recall("s", "x", "topic")).toMatchObject({ ok: false });
  expect(calls.calls.filter((c) => JSON.stringify(c).includes("recall"))).toEqual([]);
  const off = await setup("", () => ({ status: 200 }));
  expect(await off.sync.recall("s", "x", "all")).toEqual({
    ok: false,
    reason: "Shared memory is not set up.",
  });
  const down = await setup(TS, () => ({ status: 500 }));
  expect(await down.sync.recall("s", "x", "all")).toEqual({
    ok: false,
    reason: "Shared memory answered HTTP 500.",
  });
});

test("a retraction leaves notes.json once it reached Hindsight", async () => {
  const { rt, sync } = await setup(TS, () => ({ status: 200 }));
  const file = rt.store.require("s").notes;
  const a = addNote(file, { text: "Заметка для удаления.", by: "user" }, true);
  if (!a.ok) throw new Error("add");
  await sync.flush();
  removeNote(file, a.note.id);
  expect(file.retractions).toHaveLength(1);
  await sync.flush();
  expect(file.retractions).toHaveLength(0);
});

test("a flush that finds nothing to send does not block the next one", async () => {
  let url = "";
  const calls: string[] = [];
  const hs = new Hindsight(
    () => ({ url, bank: "bb-agents-test", headers: {}, writer: "bb-agents" }),
    async (u) => {
      calls.push(u);
      return new Response("{}", { status: 200 });
    },
  );
  const { rt } = await fakeRuntime({});
  rt.memory = new MemorySync(rt, hs, () => "bb-agents");
  rt.store.require("s").agent.hindsightSync = true;
  // Off at start, then nothing pending: both finish without an await.
  expect(await rt.memory.flush()).toEqual({ sent: 0 });
  url = TS;
  expect(await rt.memory.flush()).toEqual({ sent: 0 });
  addNote(rt.store.require("s").notes, { text: "Заметка после включения.", by: "user" }, true);
  expect(await rt.memory.flush()).toEqual({ sent: 1 });
  expect(calls).toHaveLength(1);
});

test("off: the front desk gets no agents_recall and workers no memory line; on: recall, and the worker line comes from its setting", async () => {
  let enabled = false;
  const hs = new Hindsight(() => ({
    url: TS,
    bank: "bb-agents-test",
    headers: {},
    writer: "bb-agents",
    enabled,
  }));
  const models = async () => ({
    models: [{ id: "m-1", model: "m-1", displayName: "M", isDefault: true }],
    modelLoadError: null,
  });
  const { rt } = await fakeRuntime({}, { providers: { models, list: async () => [] } });
  rt.memory = new MemorySync(rt, hs, () => "bb-agents");
  rt.settings = { ...rt.settings, maxWorkers: 0 }; // keep tasks queued: no spawn in a unit test
  const frontDesk = () =>
    rt.configure({
      thread: { id: "thr_fd" },
      pluginMetadata: {},
      origin: { kind: "user", pluginId: null },
    } as unknown as Parameters<typeof rt.configure>[0]);
  const brief = {
    title: "Work",
    brief: "Do it.",
    kind: "text" as const,
    provider: "claude-code",
    model: "m-1",
    where: { mode: "scratch" as const },
  };
  await startTask(rt, "s", brief);
  expect(frontDesk().tools).not.toContain("agents_recall");
  expect(frontDesk().tools).toContain("agents_remember");
  expect(rt.store.require("s").tasks.tasks.at(-1)?.brief).not.toContain("my-memory");
  enabled = true;
  await startTask(rt, "s", brief);
  expect(frontDesk().tools).toContain("agents_recall");
  // Workers get a memory line only from the memory-skill setting (empty: none).
  expect(rt.store.require("s").tasks.tasks.at(-1)?.brief).not.toContain("my-memory");
  rt.settings = {
    ...rt.settings,
    workerMemoryHint: "Recall background with the my-memory skill.",
  };
  await startTask(rt, "s", { ...brief, brief: "Do it again." });
  expect(rt.store.require("s").tasks.tasks.at(-1)?.brief).toContain("my-memory");
  // A test agent's worker gets no memory line.
  await rt.store.create(newAgentJson({ slug: "sandbox-w", name: "W" }), "");
  await startTask(rt, "sandbox-w", brief);
  expect(rt.store.require("sandbox-w").tasks.tasks.at(-1)?.brief).not.toContain("my-memory");
});

test("shared memory stays off until it is enabled, even with an address", async () => {
  let enabled = false;
  const hs = new Hindsight(() => ({
    url: TS,
    bank: "bb-agents-test",
    headers: {},
    writer: "bb-agents",
    enabled,
  }));
  expect(hs.configured()).toBe(false);
  expect(hs.reason).toBeNull();
  enabled = true;
  expect(hs.configured()).toBe(true);
});

test("a retraction the bank refused counts as failed in the status", async () => {
  const { rt, sync } = await setup(TS, () => ({ status: 200 }));
  rt.store.require("s").notes.retractions.push({
    id: "n_aaaaaa",
    text: "Old rule.",
    removedAt: new Date().toISOString(),
    lastRev: 1,
    sync: { state: "failed", at: null, error: "refused" },
  });
  expect(sync.status()).toMatchObject({ failed: 1 });
});

test("a test agent neither recalls from nor sends to shared memory", async () => {
  const { rt, calls, sync } = await setup(TS, () => ({ status: 200 }));
  await rt.store.create(newAgentJson({ slug: "sandbox-t", name: "T" }), "");
  const record = rt.store.require("sandbox-t");
  record.agent.hindsightSync = true;
  addNote(record.notes, { text: "Тестовое правило.", by: "user" }, true);
  await sync.flush();
  expect(calls.filter((c) => JSON.stringify(c.body).includes("Тестовое"))).toEqual([]);
  expect(rt.memoryOn("sandbox-t")).toBe(false);
  expect(rt.memoryOn("s")).toBe(true);
});
