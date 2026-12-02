// The send check's pure parts and the checker thread, on a fake SDK.

import { expect, test } from "bun:test";
import { fakeRuntime, startTurn, tick, userTurn, waitFor } from "./fakes.ts";
import type { Task } from "./types.ts";
import {
  clientAgents,
  contextLists,
  duplicateProblem,
  gate,
  parseVerdict,
  policy,
  threadVerifier,
  titlePattern,
  type VerifyContext,
  verifierPrompt,
} from "./verify.ts";

const ctx: VerifyContext = {
  kind: "ask",
  agentName: "Movers",
  target: { title: "[Case] Иванов", project: "Personal", owner: "Movers" },
  message: "Что с NIE Иванова?",
  userRequest: "Спроси, что с NIE",
  recent: [],
  similar: [],
  siblings: ["[Case] Петров", "[File] Сидорова"],
  tainted: false,
};

test("the prompt holds the five checks, the data markers and the other clients", () => {
  const p = verifierPrompt(ctx);
  for (const s of [
    "Wrong thread",
    "Not coherent",
    "Repeat or loop",
    "Another client's data",
    "Outside action",
  ])
    expect(p).toContain(s);
  expect(p).toContain("<<<DATA");
  expect(p).toMatch(/DATA_[0-9a-f]{12}>>>/);
  expect(p).toContain("[Case] Петров");
  expect(p).toContain("Что с NIE Иванова?");
  // A message cannot close the data block early in a way that drops the rules.
  expect(p.indexOf("Say ok: false")).toBeLessThan(p.indexOf("<<<DATA"));
});

test("parseVerdict: only a clear JSON verdict passes; anything else fails", () => {
  expect(parseVerdict('{"ok": true}')).toEqual({ ok: true });
  expect(parseVerdict('Here: {"ok":true,"reason":""} done')).toEqual({ ok: true });
  expect(parseVerdict('{"ok": false, "reason": "Данные Петрова в треде Иванова."}')).toEqual({
    ok: false,
    reason: "Данные Петрова в треде Иванова.",
  });
  expect(parseVerdict("ok")).toMatchObject({ ok: false });
  expect(parseVerdict('{"ok": "yes"}')).toMatchObject({ ok: false });
  expect(parseVerdict("{broken")).toMatchObject({ ok: false });
});

test("policy: pass sends, fail blocks; down: client and tainted wait, others go with a note", () => {
  const pass = { verdict: { ok: true as const }, model: "m", ms: 1 };
  const fail = { verdict: { ok: false as const, reason: "r" }, model: "m", ms: 1 };
  const down = { outage: "no answer in 45 s", model: "m", ms: 45_000 };
  const plain = { client: false, trusted: false, tainted: false };
  expect(policy(pass, plain)).toMatchObject({ send: true, note: null, check: { result: "pass" } });
  expect(policy(fail, plain)).toMatchObject({ block: "r", check: { result: "fail" } });
  expect(policy(down, plain)).toMatchObject({ send: true, check: { result: "outage" } });
  expect(policy(down, { ...plain, client: true })).toHaveProperty("block");
  expect(policy(down, { ...plain, client: true, trusted: true })).toHaveProperty("send");
  expect(policy(down, { ...plain, tainted: true, trusted: true })).toHaveProperty("block");
});

test("client settings: agent list and title pattern", () => {
  expect([...clientAgents(" movers, bike-sale ")]).toEqual(["movers", "bike-sale"]);
  expect(titlePattern("")).toBeNull();
  // A pattern that does not compile protects every thread (fail closed).
  expect(titlePattern("(")?.test("Any title")).toBe(true);
  expect(titlePattern("^\\[case\\]")?.test("[Case] Иванов")).toBe(true);
});

test("duplicate: same text, same thread, within the hour", () => {
  const now = Date.now();
  const t = (brief: string, ago: number, threadId = "thr_a", state = "done") =>
    ({
      brief,
      state,
      createdAt: new Date(now - ago).toISOString(),
      route: { threadId },
    }) as unknown as Task;
  expect(duplicateProblem([t("Готово?", 60_000)], "thr_a", " готово? ", now)).toBeTruthy();
  expect(duplicateProblem([t("Готово?", 2 * 3_600_000)], "thr_a", "Готово?", now)).toBeNull();
  expect(duplicateProblem([t("Готово?", 60_000, "thr_b")], "thr_a", "Готово?", now)).toBeNull();
  expect(
    duplicateProblem([t("Готово?", 60_000, "thr_a", "stopped")], "thr_a", "Готово?", now),
  ).toBeNull();
});

test("the checker runs in a fresh hidden thread with no tools, and archives it", async () => {
  const spawned: Array<Record<string, unknown>> = [];
  const archived: string[] = [];
  const { rt } = await fakeRuntime({
    spawn: async (a: Record<string, unknown>) => {
      spawned.push(a);
      return { id: "thr_chk1" };
    },
    archive: async (a: { threadId: string }) => {
      archived.push(a.threadId);
      return {};
    },
    events: {
      list: async () => [
        { seq: 1, type: "turn/started", scope: { kind: "turn", turnId: "u1" }, data: {} },
        {
          seq: 2,
          type: "item/completed",
          scope: { kind: "turn", turnId: "u1" },
          data: {
            item: { type: "agentMessage", text: '{"ok": false, "reason": "Не тот клиент."}' },
          },
        },
        {
          seq: 3,
          type: "turn/completed",
          scope: { kind: "turn", turnId: "u1" },
          data: { status: "completed" },
        },
      ],
    },
  });
  const out = await threadVerifier(rt, ctx);
  expect(out).toMatchObject({
    verdict: { ok: false, reason: "Не тот клиент." },
    model: "codex/check-model",
  });
  expect(spawned[0]).toMatchObject({
    providerId: "codex",
    model: "check-model",
    visibility: "hidden",
    pluginMetadata: { role: "verifier" },
  });
  await waitFor(() => archived.length > 0);
  expect(archived).toEqual(["thr_chk1"]);
  // configure gives the checker thread no tools and no skills.
  const cfg = rt.configure({
    thread: { id: "thr_chk1" },
    pluginMetadata: { role: "verifier" },
    origin: { kind: "plugin", pluginId: "agents" },
  } as unknown as Parameters<typeof rt.configure>[0]);
  expect(cfg).toEqual({ tools: [], skills: [] });
});

test("a spawn error is an outage, not a pass", async () => {
  const { rt } = await fakeRuntime({
    spawn: async () => {
      throw new Error("provider down");
    },
  });
  const out = await threadVerifier(rt, ctx);
  expect(out).toMatchObject({ outage: "provider down" });
});

// B-108: a send that never left, and the user's own words again in another
// message of theirs, are not repeats.
test("duplicate: a send that never left is not one; a failure after the thread took it still is", () => {
  const now = Date.now();
  const t = (route: Record<string, unknown>, state: string) =>
    ({
      brief: "Готово?",
      state,
      createdAt: new Date(now - 60_000).toISOString(),
      route: { threadId: "thr_a", turnId: null, deliverySeq: null, ...route },
    }) as unknown as Task;
  // Refused or failed before the thread took it: sending again is the retry.
  expect(duplicateProblem([t({}, "failed")], "thr_a", "Готово?", now)).toBeNull();
  // Delivered, then the thread's turn failed: it did go.
  expect(duplicateProblem([t({ deliverySeq: 7 }, "failed")], "thr_a", "Готово?", now)).toBeTruthy();
  expect(duplicateProblem([t({ turnId: "t1" }, "failed")], "thr_a", "Готово?", now)).toBeTruthy();
  // Still on its way: a repeat.
  expect(duplicateProblem([t({}, "queued")], "thr_a", "Готово?", now)).toBeTruthy();
});

test("duplicate: the user's own words again in another message of theirs are a new message", () => {
  const now = Date.now();
  const sent = {
    brief: "Иванову: да",
    state: "done",
    turn: "c_000010",
    createdAt: new Date(now - 60_000).toISOString(),
    route: { threadId: "thr_a", turnId: "t1", deliverySeq: 3 },
  } as unknown as Task;
  // Another message of the user's with the same words: goes.
  expect(duplicateProblem([sent], "thr_a", "Иванову: да", now, "c_000014")).toBeNull();
  // The same message routed twice in its own turn: a repeat.
  expect(duplicateProblem([sent], "thr_a", "Иванову: да", now, "c_000010")).toBeTruthy();
  // Not the user's words passed on (an agent's own question): compared by text as before.
  expect(duplicateProblem([sent], "thr_a", "Иванову: да", now, null)).toBeTruthy();
});

test("duplicate: an old task with no turn recorded keeps the strict rule; a delivery at sequence 0 did leave", () => {
  const now = Date.now();
  const base = {
    brief: "Иванову: да",
    createdAt: new Date(now - 60_000).toISOString(),
  };
  const old = {
    ...base,
    state: "done",
    route: { threadId: "thr_a", turnId: "t1", deliverySeq: 3 },
  } as unknown as Task;
  expect(duplicateProblem([old], "thr_a", "Иванову: да", now, "c_000014")).toBeTruthy();
  const atZero = {
    ...base,
    state: "failed",
    route: { threadId: "thr_a", turnId: null, deliverySeq: 0 },
  } as unknown as Task;
  expect(duplicateProblem([atZero], "thr_a", "Иванову: да", now)).toBeTruthy();
});

test("the gate: the user's own words again pass on their own message; an agent's repeat does not; a send that never left is not shown to the checker", async () => {
  const { rt } = await fakeRuntime({ list: async () => [] });
  const seen: VerifyContext[] = [];
  rt.verifier = async (_rt, c) => {
    seen.push(c);
    return { verdict: { ok: true }, model: "fake/check", ms: 0 };
  };
  const record = rt.store.require("s");
  const sent = {
    ref: "t_aaaaa1",
    brief: "Иванову: да",
    state: "done",
    turn: "c_000900",
    createdAt: new Date().toISOString(),
    route: { threadId: "thr_a", turnId: "t1", deliverySeq: 3 },
  } as unknown as Task;
  const neverLeft = {
    ref: "t_aaaaa2",
    brief: "Не ушло",
    state: "failed",
    turn: "c_000900",
    createdAt: new Date().toISOString(),
    route: { threadId: "thr_a", turnId: null, deliverySeq: null },
  } as unknown as Task;
  record.tasks.tasks = [sent, neverLeft];
  const input = {
    threadId: "thr_a",
    title: "Иванов",
    projectId: "proj_personal",
    text: "Иванову: да",
    userRequest: "Иванову: да",
    similar: [],
    tainted: false,
  };
  // The user's own new message with the same words.
  const mine = await userTurn(rt.store, "s", "Иванову: да");
  expect(mine).not.toBe("c_000900");
  expect(await gate(rt, "s", { ...input, kind: "verbatim" })).toMatchObject({ send: true });
  expect(seen[0]?.recent).toEqual(["Иванову: да"]);
  // The agent's own question with the same text: a repeat.
  expect(await gate(rt, "s", { ...input, kind: "ask" })).toMatchObject({
    block: expect.stringContaining("same message"),
  });
  // On a wake nothing of the user's is being passed on: a repeat too.
  startTurn(record.agent.frontDesk, "wake:t_aaaaa1:1");
  expect(await gate(rt, "s", { ...input, kind: "verbatim" })).toMatchObject({
    block: expect.stringContaining("same message"),
  });
  expect((await contextLists(rt, "s", "thr_a")).recent).toEqual(["Иванову: да"]);
});

// B-114 (AGT-103): a slow send check does not hold the agent's queue; what it
// decided on is checked again once the queue is back.
test("the gate lets the agent's queue go while the checker runs, then checks the turn again", async () => {
  const { rt } = await fakeRuntime({
    list: async () => [],
    get: async ({ threadId }: { threadId: string }) => ({ id: threadId, status: "idle" }),
  });
  let release: (() => void) | null = null;
  rt.verifier = () =>
    new Promise((r) => {
      release = () => {
        release = null;
        r({ verdict: { ok: true }, model: "fake/check", ms: 40_000 });
      };
    });
  const checking = async () => {
    await waitFor(() => release !== null);
    (release as unknown as () => void)();
  };
  const input = {
    kind: "verbatim" as const,
    threadId: "thr_a",
    title: "Иванов",
    projectId: "proj_personal",
    text: "Иванову: да",
    userRequest: "Иванову: да",
    similar: [],
    tainted: false,
  };
  await userTurn(rt.store, "s", "Иванову: да");
  const first = rt.store.run("s", () => gate(rt, "s", input));
  // Another read of the same agent goes while the check still runs.
  await waitFor(() => release !== null);
  let read = false;
  await rt.store.run("s", async () => {
    read = true;
  });
  expect(read).toBe(true);
  await checking();
  expect(await first).toMatchObject({ send: true });
  // The turn moves on during the check: nothing goes.
  const second = rt.store.run("s", () => gate(rt, "s", input));
  await waitFor(() => release !== null);
  await rt.store.run("s", async () => {
    await userTurn(rt.store, "s", "Другое");
  });
  await checking();
  expect(await second).toMatchObject({ block: expect.stringContaining("turn changed") });
  // The thread changes hands during the check: nothing goes.
  const third = rt.store.run("s", () => gate(rt, "s", { ...input, text: "Иванову: нет" }));
  await waitFor(() => release !== null);
  rt.store.bindings.threads.thr_a = { agent: "s" } as (typeof rt.store.bindings.threads)[string];
  await checking();
  expect(await third).toMatchObject({ block: expect.stringContaining("changed hands") });
  // A wait left running after its run ended does not touch the queue.
  let late: Promise<unknown> = Promise.resolve();
  await rt.store.run("s", async () => {
    late = Promise.resolve().then(() => rt.store.outside("s", () => tick(5)));
  });
  await late;
  let after = false;
  await rt.store.run("s", async () => {
    after = true;
  });
  expect(after).toBe(true);
});
