// Spec v3 8.2–8.6 on a fake fetch: what is sent, when, and what is never sent.

import { expect, test } from "bun:test";
import { fakeRuntime } from "./fakes.ts";
import { Hindsight } from "./hindsight.ts";
import { MemorySync } from "./memsync.ts";
import { addNote, removeNote, replaceNote } from "./notes.ts";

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
      results: [{ text: "пользователь живёт в Лиссабоне.", occurred_start: "2026-11-03T00:00:00Z" }],
    },
  }));
  const r = await sync.recall("s", "где живёт", "all");
  expect(r).toMatchObject({ ok: true });
  if (r.ok) {
    expect(r.text).toContain("<agents-recall>");
    expect(r.text).toContain("- 2026-11-03 · пользователь живёт в Лиссабоне.");
  }
  const off = await setup("", () => ({ status: 200 }));
  expect(await off.sync.recall("s", "x", "all")).toEqual({
    ok: false,
    reason: "Shared memory is not set up.",
  });
  const down = await setup(TS, () => ({ status: 500 }));
  expect(await down.sync.recall("s", "x", "all")).toEqual({
    ok: false,
    reason: "Shared memory can't be reached right now.",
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
