// The send rules (code only since AGT-270) and the shared check thread, on a fake SDK.

import { expect, test } from "bun:test";
import { fakeRuntime, startTurn, userTurn, waitFor } from "./fakes.ts";
import type { Task } from "./types.ts";
import { duplicateProblem, gate, parseVerdict, runCheck } from "./verify.ts";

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
  const out = await runCheck(rt, "Is it fine?", "Agents · check");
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
  const out = await runCheck(rt, "Is it fine?", "Agents · check");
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

test("the gate: the user's own words again pass on their own message; an agent's repeat does not; no model is asked", async () => {
  const spawned: unknown[] = [];
  const { rt } = await fakeRuntime({
    list: async () => [],
    spawn: async (a: unknown) => {
      spawned.push(a);
      return { id: "thr_chk1" };
    },
  });
  const record = rt.store.require("s");
  const sent = {
    ref: "t_aaaaa1",
    brief: "Иванову: да",
    state: "done",
    turn: "c_000900",
    createdAt: new Date().toISOString(),
    route: { threadId: "thr_a", turnId: "t1", deliverySeq: 3 },
  } as unknown as Task;
  record.tasks.tasks = [sent];
  const input = { threadId: "thr_a", text: "Иванову: да" };
  // The user's own new message with the same words.
  const mine = await userTurn(rt.store, "s", "Иванову: да");
  expect(mine).not.toBe("c_000900");
  expect(await gate(rt, "s", { ...input, kind: "verbatim" })).toMatchObject({
    send: true,
    check: { result: "pass", model: "code" },
  });
  // The agent's own question with the same text: a repeat, stopped in code.
  expect(await gate(rt, "s", { ...input, kind: "ask" })).toMatchObject({
    block: expect.stringContaining("same message"),
    check: { result: "fail", model: "code" },
  });
  // On a wake nothing of the user's is being passed on: a repeat too.
  startTurn(record.agent.frontDesk, "wake:t_aaaaa1:1");
  expect(await gate(rt, "s", { ...input, kind: "verbatim" })).toMatchObject({
    block: expect.stringContaining("same message"),
  });
  // A routine's result and a new question go at once (AGT-270, #21).
  expect(await gate(rt, "s", { kind: "routine", threadId: "thr_a", text: "Отчёт" })).toMatchObject({
    send: true,
  });
  expect(await gate(rt, "s", { kind: "ask", threadId: "thr_b", text: "Что с NIE?" })).toMatchObject(
    {
      send: true,
    },
  );
  // No check thread was started for any of them.
  expect(spawned).toEqual([]);
});
