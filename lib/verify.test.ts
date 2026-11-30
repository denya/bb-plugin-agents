// The send check's pure parts and the checker thread, on a fake SDK.

import { expect, test } from "bun:test";
import { fakeRuntime } from "./fakes.ts";
import type { Task } from "./types.ts";
import {
  clientAgents,
  duplicateProblem,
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
  expect(p).toContain("DATA>>>");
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
    model: "codex/gpt-6.2-astra",
  });
  expect(spawned[0]).toMatchObject({
    providerId: "codex",
    model: "gpt-6.2-astra",
    visibility: "hidden",
    pluginMetadata: { role: "verifier" },
  });
  await new Promise((r) => setTimeout(r, 10));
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
