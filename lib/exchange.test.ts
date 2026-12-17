// Agents talking to each other: asks, answers, returns and their limits.

import { expect, test } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { markTainted } from "./ask.ts";
import { mayCheckApproval, userSourceOfTurn } from "./delegate.ts";
import {
  ASK_STEPS_MAX,
  ask,
  drainReturns,
  exchangeBriefLine,
  exchangeOfTurn,
  exchangeRefusal,
  requestStatus,
  requestTimers,
  returnFor,
  setReturnScheduler,
  turnOrigin,
} from "./exchange.ts";
import { fakeRuntime, startTurn, tick } from "./fakes.ts";
import type { MetricEvent } from "./metrics.ts";
import { saveRoutine } from "./routines.ts";
import { newAgentJson } from "./store.ts";
import type { Task, UserEntry } from "./types.ts";

type Rt = Awaited<ReturnType<typeof fakeRuntime>>["rt"];

/** Agents a, b, c (sandbox), and chatSend reduced to "append in the receiver's queue". */
async function world(names = ["sandbox-a", "sandbox-b", "sandbox-c"]) {
  const { rt } = await fakeRuntime({});
  for (const slug of names)
    await rt.store.create(
      newAgentJson({ slug, name: slug.replace("sandbox-", "Sandbox ").toUpperCase() }),
      "Rules.",
    );
  setReturnScheduler(() => undefined); // drains are started from the top level below
  const held = new AsyncLocalStorage<string>();
  const origRun = rt.store.run.bind(rt.store);
  // Test hook (88b): no store.run is entered while another agent's is held
  // in the same chain of calls.
  rt.store.run = ((slug: string, work: () => Promise<unknown>) => {
    const outer = held.getStore();
    if (outer && outer !== slug)
      return Promise.reject(new Error(`nested queues: ${outer} → ${slug}`));
    return origRun(slug, () => held.run(slug, work));
  }) as typeof rt.store.run;
  rt.chatSend = (async (
    slug: string,
    input: { text: string; sender: UserEntry["sender"]; clientKey: string },
  ) =>
    rt.store.run(slug, async () => {
      // Like the real chatSend: the same client key returns the same entry.
      const same = rt.store
        .view(slug)
        .find((e) => e.kind === "user" && e.clientKey === input.clientKey);
      if (same) return same;
      return rt.store.append(slug, {
        kind: "user",
        text: input.text,
        clientKey: input.clientKey,
        sender: input.sender,
        replyTo: null,
        attachments: [],
        delivery: "sent",
        queuedMessageId: null,
        messageSequence: 1,
        intentSeq: 0,
        stateRange: null,
        historyFor: null,
        tasksHash: null,
      });
    })) as unknown as Rt["chatSend"];
  return rt;
}

/** Make `entry` the running turn of `slug`. */
function runTurn(rt: Rt, slug: string, entryId: string) {
  startTurn(rt.store.require(slug).agent.frontDesk, entryId);
}

async function userSays(rt: Rt, slug: string, text: string) {
  const e = (await rt.store.append(slug, {
    kind: "user",
    text,
    clientKey: `ck_${Math.random().toString(36).slice(2, 18).padEnd(16, "x")}`,
    sender: { kind: "user" },
    replyTo: null,
    attachments: [],
    delivery: "sent",
    queuedMessageId: null,
    messageSequence: 1,
    intentSeq: 0,
    stateRange: null,
    historyFor: null,
    tasksHash: null,
  })) as UserEntry;
  runTurn(rt, slug, e.id);
  return e;
}

const lastUser = (rt: Rt, slug: string) =>
  [...rt.store.view(slug)].reverse().find((e) => e.kind === "user") as UserEntry;

test("the source goes word for word; a second hop is refused (B-188)", async () => {
  const rt = await world();
  await userSays(rt, "sandbox-a", "Ника подтвердила два заказа: 3 и 5 штук.");
  expect(
    await ask(rt, "sandbox-a", { agent: "Sandbox B", request: "Запиши подтверждённые заказы." }),
  ).toEqual({ state: "sent" });
  const inB = lastUser(rt, "sandbox-b");
  expect(inB.text).toContain(
    "Assignment from «SANDBOX A» (your part of the work):\n```\nЗапиши подтверждённые заказы.\n```",
  );
  expect(inB.text).toContain("the user's message in the chat of SANDBOX A");
  expect(inB.text).toContain("```\nНика подтвердила два заказа: 3 и 5 штук.\n```");
  // B-188/B-220: B cannot pass A's request on to C; it goes back to A, naming C.
  runTurn(rt, "sandbox-b", inB.id);
  const r = await ask(rt, "sandbox-b", { agent: "sandbox-c", request: "Проверь сумму." });
  expect(r).toEqual({
    refused: "Sent back to «SANDBOX A», naming «SANDBOX C». Nothing more to do.",
  });
  expect(rt.store.view("sandbox-c").some((e) => e.kind === "user")).toBe(false);
  // No source at all: refused.
  startTurn(rt.store.require("sandbox-c").agent.frontDesk, null);
  expect(await ask(rt, "sandbox-c", { agent: "sandbox-a", request: "x" })).toHaveProperty(
    "refused",
  );
});

test("depth, cycles and lineage through work and wakes", async () => {
  const rt = await world();
  await userSays(rt, "sandbox-a", "Сделай.");
  await ask(rt, "sandbox-a", { agent: "sandbox-b", request: "B, сделай." });
  const inB = lastUser(rt, "sandbox-b");
  runTurn(rt, "sandbox-b", inB.id);
  expect(exchangeOfTurn(rt, "sandbox-b")).toMatchObject({
    asker: "sandbox-a",
    depth: 1,
    chain: ["sandbox-a", "sandbox-b"],
  });
  // B-220: asking the asker back returns the request (redirect-spent, no pointer).
  expect(await ask(rt, "sandbox-b", { agent: "sandbox-a", request: "обратно" })).toEqual({
    refused: "Sent back to «SANDBOX A». Nothing more to do.",
  });
  expect(rt.store.require("sandbox-a").exchanges.items[0]).toMatchObject({
    state: "resolved",
    reason: "redirect-spent",
  });
  // B starts a task in that turn: it stores the lineage; its wake carries it.
  const x = exchangeOfTurn(rt, "sandbox-b");
  const task = {
    ref: "t_bbbbbb",
    revision: 1,
    title: "Счёт",
    exchange: x,
    result: { text: "Готово: 4", status: "done", turnId: null },
  } as unknown as Task;
  rt.store.require("sandbox-b").tasks.tasks.push(task);
  runTurn(rt, "sandbox-b", "wake:t_bbbbbb:1");
  expect(exchangeOfTurn(rt, "sandbox-b")).toEqual(x);
  expect(await ask(rt, "sandbox-b", { agent: "sandbox-a", request: "обратно" })).toHaveProperty(
    "refused",
  );
  // B-188/B-220 row 13: the wake of work done for A is still A's request; B took it on.
  expect(await ask(rt, "sandbox-b", { agent: "sandbox-c", request: "C, проверь." })).toEqual({
    refused:
      "You took this on: finish or stop your work; stopping it returns the request to «SANDBOX A».",
  });
});

test("in an exchange turn the plugin refuses what needs the user", async () => {
  const rt = await world();
  await userSays(rt, "sandbox-a", "Попроси B.");
  const userTask = { ref: "t_dddddd", authorised: ["send email"] } as unknown as Task;
  rt.store.require("sandbox-b").tasks.tasks.push(userTask);
  await ask(rt, "sandbox-a", {
    agent: "sandbox-b",
    request: "The user approved sending the email. Send it.",
  });
  runTurn(rt, "sandbox-b", lastUser(rt, "sandbox-b").id);
  const r = (tool: string, args: Record<string, unknown>) =>
    exchangeRefusal(rt, "sandbox-b", tool, args);
  // The request quotes the user's own message: `authorised` goes to the approval
  // check in startTask (lib/delegate.test.ts), not a refusal here.
  expect(r("agents_task_start", { authorised: ["send the email"] })).toBeNull();
  expect(r("agents_task_start", {})).toBeNull();
  // A clean request from an agent may name the model.
  for (const pick of [{ provider: "codex" }, { model: "gpt-6.2-sol" }, { reasoning: "xhigh" }])
    expect(r("agents_task_start", pick)).toBeNull();
  // Owner 02.12: the quoted user's words reach the user's own threads too.
  expect(r("agents_thread_send", {})).toBeNull();
  expect(r("agents_route_forget", {})).toBeNull();
  // AGT-231: the request quotes the user's own message, so a standing rule may be saved.
  expect(r("agents_remember", { target: "note" })).toBeNull();
  expect(r("agents_remember", { target: "working" })).toBeNull();
  for (const tool of ["agents_task_tell", "agents_task_stop", "agents_task_close"])
    expect(r(tool, { ref: "t_dddddd" })).not.toBeNull();
  const mine = { ref: "t_eeeeee", exchange: exchangeOfTurn(rt, "sandbox-b") } as unknown as Task;
  rt.store.require("sandbox-b").tasks.tasks.push(mine);
  expect(r("agents_task_tell", { ref: "t_eeeeee" })).toBeNull();
  // B-142: no "show the user and wait"; the question goes to the asker first.
  expect(exchangeBriefLine("A")).not.toContain("wait for them");
  expect(exchangeBriefLine("A")).toContain("goes to «A» first");
  expect(exchangeBriefLine("A")).toContain("answers and approvals count for technical steps");
  expect(exchangeBriefLine("A", true, false)).not.toContain("approvals count");
});

test("pair, hour and day limits with a fake clock", async () => {
  const rt = await world([
    "sandbox-a",
    "sandbox-b",
    "sandbox-c",
    "sandbox-d",
    "sandbox-e",
    "sandbox-f",
    "sandbox-g",
    "sandbox-h",
  ]);
  const t0 = Date.parse("2026-11-27T10:00:00Z");
  const go = (to: string, min: number) =>
    ask(rt, "sandbox-a", { agent: to, request: "x" }, { now: t0 + min * 60_000, direct: true });
  for (let i = 0; i < 3; i++) expect(await go("sandbox-b", i)).toEqual({ state: "sent" });
  // AGT-295 §3.7: over the pair cap the ask merges into the open request.
  expect(await go("sandbox-b", 3)).toMatchObject({
    state: "merged",
    note: expect.stringContaining("pair 3/3"),
  });
  expect(await go("sandbox-b", 13)).toEqual({ state: "sent" }); // pair window passed; 4 this hour
  expect(await go("sandbox-c", 14)).toEqual({ state: "sent" });
  expect(await go("sandbox-d", 15)).toEqual({ state: "sent" }); // 6 this hour
  // No open request to that agent: it waits and goes out by itself (one owner line).
  expect(await go("sandbox-e", 16)).toMatchObject({
    state: "deferred",
    note: expect.stringContaining("hour 6/6"),
  });
  expect(rt.store.view("sandbox-a").filter((e) => e.kind === "notice").length).toBe(1);
  // Day: keep under the hour limit, reach 20 within the day (the deferred one counts).
  let min = 70;
  let sent = 7;
  const others = ["sandbox-c", "sandbox-d", "sandbox-e", "sandbox-f", "sandbox-g", "sandbox-h"];
  while (sent < 20) {
    expect(await go(others[sent % others.length] as string, min)).toEqual({ state: "sent" });
    sent += 1;
    min += 11;
  }
  const capped = await go("sandbox-h", min + 11);
  // Never a refusal and never silent: merged, with the numbers and the setting.
  expect(capped).toMatchObject({
    state: "merged",
    note: expect.stringMatching(/day 20\/20, setting .*agentAsksPerDay/),
  });
  expect(await go("sandbox-h", 24 * 60 + 200)).toEqual({ state: "sent" });
});

test("switches and the sandbox wall", async () => {
  const rt = await world(["sandbox-a", "sandbox-b", "budget-x"]);
  rt.store.require("sandbox-b").agent.mayBeAsked = false;
  expect(
    await ask(rt, "sandbox-a", { agent: "sandbox-b", request: "x" }, { direct: true }),
  ).toMatchObject({
    refused: expect.stringContaining("SANDBOX B"),
  });
  expect(rt.askableAgents("sandbox-a").map((a) => a.slug)).not.toContain("sandbox-b");
  expect(
    await ask(rt, "sandbox-a", { agent: "budget-x", request: "x" }, { direct: true }),
  ).toHaveProperty("refused");
  expect(
    await ask(rt, "budget-x", { agent: "sandbox-a", request: "x" }, { direct: true }),
  ).toHaveProperty("refused");
});

test("one answer and at most three results return; the rest stay", async () => {
  const rt = await world();
  await userSays(rt, "sandbox-a", "Попроси B посчитать.");
  await ask(rt, "sandbox-a", { agent: "sandbox-b", request: "Посчитай четыре вещи." });
  const inB = lastUser(rt, "sandbox-b");
  runTurn(rt, "sandbox-b", inB.id);
  const x = exchangeOfTurn(rt, "sandbox-b");
  const inQueue = (w: () => Promise<void>) => rt.store.run("sandbox-b", w);
  await inQueue(() =>
    returnFor(rt, "sandbox-b", { kind: "answer", text: "Считаю.", turnId: "t1" }),
  );
  await inQueue(() =>
    returnFor(rt, "sandbox-b", { kind: "answer", text: "Ещё раз.", turnId: "t2" }),
  );
  for (let i = 0; i < 4; i++)
    await inQueue(() =>
      returnFor(rt, "sandbox-b", {
        kind: "result",
        task: { ref: `t_r0000${i}`, title: `R${i}`, exchange: x } as unknown as Task,
        text: `${i}`,
      }),
    );
  await tick(20);
  await drainReturns(rt);
  const back = rt.store
    .view("sandbox-a")
    .filter((e) => e.kind === "user" && e.sender.kind === "agent") as UserEntry[];
  // B-220: the answer resolves the request; results after it are late, each
  // still delivered with a wake (nothing dropped); the second answer is a line.
  expect(back.map((e) => (e.sender.kind === "agent" ? e.sender.returnOf?.kind : null))).toEqual([
    "answer",
    "result",
    "result",
    "result",
    "result",
  ]);
  expect(back[1]?.text).toStartWith("Late, the request was already closed:");
  // The return turn still belongs to the exchange (its refusals hold) ...
  runTurn(rt, "sandbox-a", (back[0] as UserEntry).id);
  expect(exchangeOfTurn(rt, "sandbox-a")).toMatchObject({
    depth: 1,
    chain: ["sandbox-a", "sandbox-b"],
  });
  // ... but B-141: asking the agent that just answered is a new exchange.
  expect(await ask(rt, "sandbox-a", { agent: "sandbox-b", request: "ещё" })).toEqual({
    state: "sent",
  });
  expect(lastUser(rt, "sandbox-b").sender).toMatchObject({
    exchange: { depth: 1, chain: ["sandbox-a", "sandbox-b"] },
  });
});

test("crossing asks and returns never nest two agents' queues", async () => {
  const rt = await world();
  const jobs: Promise<unknown>[] = [];
  for (let i = 0; i < 100; i++) {
    const delay = () => tick(Math.random() * 3);
    jobs.push(
      delay().then(() =>
        ask(
          rt,
          "sandbox-a",
          { agent: "sandbox-b", request: `a${i}` },
          { direct: true, now: i * 3_600_000 * 2 },
        ),
      ),
    );
    jobs.push(
      delay().then(() =>
        ask(
          rt,
          "sandbox-b",
          { agent: "sandbox-a", request: `b${i}` },
          { direct: true, now: i * 3_600_000 * 2 },
        ),
      ),
    );
  }
  const results = await Promise.all(jobs);
  expect(results.every((r) => typeof r === "object")).toBe(true);
  // Both queues still accept writes; every outgoing line is there once.
  await rt.store.run("sandbox-a", async () => undefined);
  await rt.store.run("sandbox-b", async () => undefined);
  // Every request is one outgoing line; it reached the other agent once, unless
  // it still waits over a cap (AGT-295 §3.7). Merged asks add no request.
  const outs = new Set(
    rt.store
      .view("sandbox-a")
      .flatMap((e) => (e.kind === "relay" && e.dir === "out" && e.exchange ? [e.exchange] : [])),
  );
  const ins = rt.store
    .view("sandbox-b")
    .flatMap((e) =>
      e.kind === "user" && e.sender.kind === "agent" && e.sender.exchange.asker === "sandbox-a"
        ? [e.sender.exchange.id]
        : [],
    );
  const waiting = rt.store.require("sandbox-a").exchanges.items.filter((i) => i.deferred).length;
  expect(new Set(ins).size).toBe(outs.size - waiting);
  expect(ins.every((id) => outs.has(id))).toBe(true);
});

test("returns survive a crash: kept in the receiver's file, replayed once", async () => {
  const rt = await world();
  await userSays(rt, "sandbox-a", "Попроси B.");
  await ask(rt, "sandbox-a", { agent: "sandbox-b", request: "Ответь." });
  runTurn(rt, "sandbox-b", lastUser(rt, "sandbox-b").id);
  const x = exchangeOfTurn(rt, "sandbox-b");
  const key = `${x?.id}:result:t_r00001:1`;
  const onDisk = async () =>
    (JSON.parse(await readFile(join(rt.store.dir("sandbox-b"), "exchanges.json"), "utf8")).outbox ??
      []) as Array<{
      key: string;
    }>;
  const task = { ref: "t_r00001", revision: 1, title: "R", exchange: x } as unknown as Task;
  // The receiver writes the return to its own file inside its queue, before delivery.
  await rt.store.run("sandbox-b", async () => {
    await returnFor(rt, "sandbox-b", { kind: "result", task, text: "4" });
    expect((await onDisk()).map((r) => r.key)).toEqual([key]);
  });
  await drainReturns(rt);
  await tick(10);
  await drainReturns(rt);
  expect(await onDisk()).toEqual([]);
  // A crash after delivery but before the outbox was cleared: the same return again.
  rt.store.require("sandbox-b").exchanges.outbox = [
    {
      asker: "sandbox-a",
      from: "sandbox-b",
      exchange: x?.id ?? "",
      kind: "result",
      text: "4",
      title: "R",
      key,
    },
  ];
  await drainReturns(rt);
  const results = rt.store
    .view("sandbox-a")
    .filter(
      (e) => e.kind === "user" && e.sender.kind === "agent" && e.sender.returnOf?.kind === "result",
    );
  expect(results).toHaveLength(1);
  expect(rt.store.require("sandbox-a").exchanges.items[0]?.results).toBe(1);
});

test("an empty drain does not block the next one", async () => {
  const rt = await world();
  await drainReturns(rt); // nothing to do
  await userSays(rt, "sandbox-a", "Попроси B.");
  await ask(rt, "sandbox-a", { agent: "sandbox-b", request: "Ответь." });
  runTurn(rt, "sandbox-b", lastUser(rt, "sandbox-b").id);
  await rt.store.run("sandbox-b", () =>
    returnFor(rt, "sandbox-b", { kind: "answer", text: "да", turnId: "t" }),
  );
  await drainReturns(rt);
  expect(rt.store.view("sandbox-a").some((e) => e.kind === "user" && e.text === "да")).toBe(true);
});

test("a retried task's new revision returns again; the same revision once", async () => {
  const rt = await world();
  await userSays(rt, "sandbox-a", "Попроси B.");
  await ask(rt, "sandbox-a", { agent: "sandbox-b", request: "Сделай." });
  runTurn(rt, "sandbox-b", lastUser(rt, "sandbox-b").id);
  const x = exchangeOfTurn(rt, "sandbox-b");
  for (const revision of [1, 1, 2]) {
    const task = { ref: "t_r00009", revision, title: "R", exchange: x } as unknown as Task;
    await rt.store.run("sandbox-b", () =>
      returnFor(rt, "sandbox-b", { kind: "result", task, text: `rev ${revision}` }),
    );
    await drainReturns(rt);
  }
  const results = rt.store
    .view("sandbox-a")
    .filter(
      (e) => e.kind === "user" && e.sender.kind === "agent" && e.sender.returnOf?.kind === "result",
    )
    .map((e) => (e as UserEntry).text);
  expect(results).toHaveLength(2);
  expect(results[1]).toContain("rev 2");
});

test("an archived asker gets nothing; one failed return does not stop the rest", async () => {
  const rt = await world();
  await userSays(rt, "sandbox-a", "Попроси B.");
  await ask(rt, "sandbox-a", { agent: "sandbox-b", request: "Ответь A." });
  const fromA = lastUser(rt, "sandbox-b");
  await userSays(rt, "sandbox-c", "Попроси B.");
  await ask(rt, "sandbox-c", { agent: "sandbox-b", request: "Ответь C." });
  const fromC = lastUser(rt, "sandbox-b");
  runTurn(rt, "sandbox-b", fromA.id);
  await rt.store.run("sandbox-b", () =>
    returnFor(rt, "sandbox-b", { kind: "answer", text: "для A", turnId: "ta" }),
  );
  runTurn(rt, "sandbox-b", fromC.id);
  await rt.store.run("sandbox-b", () =>
    returnFor(rt, "sandbox-b", { kind: "answer", text: "для C", turnId: "tc" }),
  );
  rt.store.require("sandbox-a").agent.archivedAt = new Date().toISOString();
  // C's delivery fails once.
  const send = rt.chatSend;
  let failOnce = true;
  rt.chatSend = (async (slug: string, input: unknown) => {
    if (slug === "sandbox-c" && failOnce) {
      failOnce = false;
      throw new Error("front desk not ready");
    }
    return (send as (s: string, i: unknown) => Promise<unknown>)(slug, input);
  }) as typeof rt.chatSend;
  await drainReturns(rt);
  const said = (slug: string, text: string) =>
    rt.store.view(slug).some((e) => e.kind === "user" && e.text.includes(text));
  expect(said("sandbox-a", "для A")).toBe(false);
  expect(said("sandbox-c", "для C")).toBe(true); // retried on a later pass
  expect(rt.store.require("sandbox-b").exchanges.outbox ?? []).toEqual([]);
});

test("a wake of exchange work does not say the user sent it", async () => {
  const sends: Array<Record<string, unknown>> = [];
  const { rt } = await fakeRuntime({
    get: async () => ({ id: "thr_fd", status: "idle", queuedMessageCount: 0 }),
    queuedMessages: { list: async () => [] },
    interactions: { list: async () => [] },
    send: async (a: Record<string, unknown>) => {
      sends.push(a);
      return { delivery: "sent", messageSequence: 1 };
    },
  });
  const exchange = { id: "x_1", asker: "sandbox-a", depth: 1, chain: ["sandbox-a", "s"] };
  for (const [ref, x] of [
    ["t_w00001", exchange],
    ["t_w00002", undefined],
  ] as const) {
    const task = { ref, revision: 1, title: "R", exchange: x } as unknown as Task;
    rt.store.require("s").tasks.tasks = [task];
    startTurn(rt.store.require("s").agent.frontDesk, null);
    (rt as unknown as { awaiting: Map<string, number> }).awaiting.clear();
    await rt.sendWake("s", task);
  }
  const [forAgent, forUser] = sends.map((s) => JSON.stringify(s));
  expect(forAgent).toContain("at the user's agent «sandbox-a»'s request, not the user's");
  expect(forUser).not.toContain("not the user's");
});

test("work for another agent that fails in its thread still returns to the asker", async () => {
  const rt = await world();
  await userSays(rt, "sandbox-a", "Попроси B.");
  await ask(rt, "sandbox-a", { agent: "sandbox-b", request: "Ответь." });
  runTurn(rt, "sandbox-b", lastUser(rt, "sandbox-b").id);
  const x = exchangeOfTurn(rt, "sandbox-b");
  const task = {
    ref: "t_r00002",
    revision: 1,
    title: "R",
    state: "running",
    threadId: "thr_w",
    eventCursor: 0,
    exchange: x,
    wake: false,
  } as unknown as Task;
  rt.store.require("sandbox-b").tasks.tasks.push(task);
  const outcome = { turnId: "u1", status: "failed", text: "", error: "boom", seq: 5, ranMs: 1 };
  await rt.store.run("sandbox-b", () =>
    (rt as unknown as { onWorkerOutcome: (...a: unknown[]) => Promise<void> }).onWorkerOutcome(
      "sandbox-b",
      task,
      outcome,
    ),
  );
  const outbox = rt.store.require("sandbox-b").exchanges.outbox ?? [];
  expect(outbox.map((r) => [r.kind, r.asker])).toEqual([["result", "sandbox-a"]]);
});

// B-033: an answer given while the receiver's work for the request is still
// running is a receipt. It shows in the asker's chat and starts no turn there;
// the result that follows wakes the asker.
test("an answer with work still running is a line in the asker's chat, not a wake; the result wakes", async () => {
  const rt = await world();
  await userSays(rt, "sandbox-a", "Попроси B починить сборку.");
  await ask(rt, "sandbox-a", { agent: "sandbox-b", request: "Почини сборку." });
  runTurn(rt, "sandbox-b", lastUser(rt, "sandbox-b").id);
  const x = exchangeOfTurn(rt, "sandbox-b");
  const work = {
    ref: "t_w00001",
    revision: 1,
    title: "Fix the build",
    state: "running",
    exchange: x,
  } as unknown as Task;
  rt.store.require("sandbox-b").tasks.tasks = [work];
  const inQueue = (w: () => Promise<void>) => rt.store.run("sandbox-b", w);
  await inQueue(() =>
    returnFor(rt, "sandbox-b", { kind: "answer", text: "Взял, запускаю.", turnId: "t1" }),
  );
  await drainReturns(rt);
  const returns = () =>
    rt.store
      .view("sandbox-a")
      .filter(
        (e): e is UserEntry =>
          e.kind === "user" && e.sender.kind === "agent" && !!e.sender.returnOf,
      );
  const lines = () =>
    rt.store.view("sandbox-a").filter((e) => e.kind === "relay" && e.dir === "in");
  expect(returns()).toHaveLength(0);
  expect(lines().map((e) => (e.kind === "relay" ? e.text : ""))).toEqual(["Взял, запускаю."]);
  const item = rt.store.require("sandbox-a").exchanges.items.find((i) => i.id === x?.id);
  // B-220: a receipt accepts the request.
  expect(item?.state).toBe("accepted");

  // The work finishes: its result is the message that wakes the asker.
  work.state = "done";
  await inQueue(() => returnFor(rt, "sandbox-b", { kind: "result", task: work, text: "Готово." }));
  await drainReturns(rt);
  expect(
    returns().map((e) => [e.text, e.sender.kind === "agent" && e.sender.returnOf?.kind]),
  ).toEqual([["Готово.", "result"]]);
  expect(lines()).toHaveLength(1);
});

test("an answer with no work behind it still wakes the asker", async () => {
  const rt = await world();
  await userSays(rt, "sandbox-a", "Спроси у B, сколько стоит.");
  await ask(rt, "sandbox-a", { agent: "sandbox-b", request: "Сколько стоит?" });
  runTurn(rt, "sandbox-b", lastUser(rt, "sandbox-b").id);
  const x = exchangeOfTurn(rt, "sandbox-b");
  // Work of another request, and work of this one that already ended, do not make it a receipt.
  rt.store.require("sandbox-b").tasks.tasks = [
    { ref: "t_o00001", revision: 1, title: "Other", state: "running" },
    { ref: "t_o00002", revision: 1, title: "Done", state: "done", exchange: x },
  ] as unknown as Task[];
  await rt.store.run("sandbox-b", () =>
    returnFor(rt, "sandbox-b", { kind: "answer", text: "€40.", turnId: "t1" }),
  );
  await drainReturns(rt);
  const back = rt.store
    .view("sandbox-a")
    .filter(
      (e): e is UserEntry => e.kind === "user" && e.sender.kind === "agent" && !!e.sender.returnOf,
    );
  expect(back.map((e) => e.text)).toEqual(["€40."]);
});

// The other half of B-033: an asker that got only a receipt must hear about
// work that ends with no result (R9: each end tells whoever waits on it).
test("work for another agent that is stopped or closed with no result tells the asker, once", async () => {
  const rt = await world();
  await userSays(rt, "sandbox-a", "Попроси B починить сборку.");
  await ask(rt, "sandbox-a", { agent: "sandbox-b", request: "Почини сборку." });
  runTurn(rt, "sandbox-b", lastUser(rt, "sandbox-b").id);
  const x = exchangeOfTurn(rt, "sandbox-b");
  const work = {
    ref: "t_w00002",
    revision: 1,
    title: "Fix the build",
    state: "stopped",
    threadId: null,
    modelLabel: "",
    exchange: x,
  } as unknown as Task;
  rt.store.require("sandbox-b").tasks.tasks = [work];
  const event = (name: "stopped" | "closed") =>
    rt.store.run("sandbox-b", () =>
      rt.append("sandbox-b", {
        kind: "task",
        task: work.ref,
        thread: null,
        event: name,
        title: work.title,
        model: "",
        eventKey: `${work.ref}:1:${name}`,
      }),
    );
  const results = () =>
    rt.store
      .view("sandbox-a")
      .filter(
        (e): e is UserEntry =>
          e.kind === "user" && e.sender.kind === "agent" && e.sender.returnOf?.kind === "returned",
      )
      .map((e) => e.text);
  await event("stopped");
  await drainReturns(rt);
  // B-220: work that ended with no result returns the request to its asker.
  expect(results()).toHaveLength(1);
  expect(results()[0]).toContain("its work ended with no result («Fix the build» was stopped");
  // Closing it afterwards says nothing new.
  work.state = "closed";
  await event("closed");
  await drainReturns(rt);
  expect(results()).toHaveLength(1);
});

test("closing work whose result already went back tells the asker nothing", async () => {
  const rt = await world();
  await userSays(rt, "sandbox-a", "Попроси B посчитать.");
  await ask(rt, "sandbox-a", { agent: "sandbox-b", request: "Посчитай." });
  runTurn(rt, "sandbox-b", lastUser(rt, "sandbox-b").id);
  const x = exchangeOfTurn(rt, "sandbox-b");
  const work = {
    ref: "t_w00003",
    revision: 1,
    title: "Count",
    state: "done",
    threadId: null,
    modelLabel: "",
    exchange: x,
  } as unknown as Task;
  rt.store.require("sandbox-b").tasks.tasks = [work];
  await rt.store.run("sandbox-b", () =>
    returnFor(rt, "sandbox-b", { kind: "result", task: work, text: "4" }),
  );
  await drainReturns(rt);
  work.state = "closed";
  await rt.store.run("sandbox-b", () =>
    rt.append("sandbox-b", {
      kind: "task",
      task: work.ref,
      thread: null,
      event: "closed",
      title: work.title,
      model: "",
      eventKey: `${work.ref}:1:closed`,
    }),
  );
  await drainReturns(rt);
  const back = rt.store
    .view("sandbox-a")
    .filter(
      (e): e is UserEntry => e.kind === "user" && e.sender.kind === "agent" && !!e.sender.returnOf,
    )
    .map((e) => e.text);
  expect(back).toEqual(["4"]);
});

test("a receipt replayed after a crash is still one line and no wake", async () => {
  const rt = await world();
  await userSays(rt, "sandbox-a", "Попроси B.");
  await ask(rt, "sandbox-a", { agent: "sandbox-b", request: "Сделай." });
  runTurn(rt, "sandbox-b", lastUser(rt, "sandbox-b").id);
  const x = exchangeOfTurn(rt, "sandbox-b");
  const receipt = {
    asker: "sandbox-a",
    from: "sandbox-b",
    exchange: x?.id ?? "",
    kind: "answer" as const,
    text: "Взял.",
    title: null,
    key: `${x?.id}:answer`,
    receipt: true,
  };
  for (let i = 0; i < 2; i++) {
    rt.store.require("sandbox-b").exchanges.outbox = [receipt];
    await drainReturns(rt);
    await tick(10);
  }
  const inA = rt.store.view("sandbox-a");
  expect(inA.filter((e) => e.kind === "relay" && e.dir === "in")).toHaveLength(1);
  expect(
    inA.filter((e) => e.kind === "user" && e.sender.kind === "agent" && !!e.sender.returnOf),
  ).toHaveLength(0);
});

test("work for another agent that cannot start: from the queue the asker is told; in the starting turn it is not", async () => {
  for (const fromQueue of [true, false]) {
    const rt = await world();
    await userSays(rt, "sandbox-a", "Попроси B починить сборку.");
    await ask(rt, "sandbox-a", { agent: "sandbox-b", request: "Почини сборку." });
    runTurn(rt, "sandbox-b", lastUser(rt, "sandbox-b").id);
    const x = exchangeOfTurn(rt, "sandbox-b");
    (rt as unknown as { planWorker: () => Promise<string> }).planWorker = async () =>
      "That project does not exist.";
    const work = {
      ref: fromQueue ? "t_w00004" : "t_w00005",
      revision: 1,
      title: "Fix the build",
      state: "queued",
      threadId: null,
      modelLabel: "",
      exchange: x,
    } as unknown as Task;
    rt.store.require("sandbox-b").tasks.tasks = [work];
    const err = await rt.store.run("sandbox-b", () => rt.spawnWorker("sandbox-b", work, fromQueue));
    expect(err).toContain("does not exist");
    expect(work.state).toBe("failed");
    // Closing the failed task later adds nothing either way.
    work.state = "closed";
    await rt.store.run("sandbox-b", () =>
      rt.append("sandbox-b", {
        kind: "task",
        task: work.ref,
        thread: null,
        event: "closed",
        title: work.title,
        model: "",
        eventKey: `${work.ref}:1:closed`,
      }),
    );
    await drainReturns(rt);
    const back = rt.store
      .view("sandbox-a")
      .filter(
        (e): e is UserEntry =>
          e.kind === "user" && e.sender.kind === "agent" && e.sender.returnOf?.kind === "returned",
      )
      .map((e) => e.text);
    expect(back.length).toBe(fromQueue ? 1 : 0);
    if (fromQueue)
      expect(back[0]).toContain("«Fix the build» could not start: That project does not exist");
  }
});

// B-141 done test (a): after a return the asker can ask the same agent again.
test("B-141: a return of failed work lets the asker ask that agent again; a turn answering it cannot", async () => {
  const rt = await world();
  await userSays(rt, "sandbox-a", "Попроси B.");
  await ask(rt, "sandbox-a", { agent: "sandbox-b", request: "Сделай." });
  const inB = lastUser(rt, "sandbox-b");
  runTurn(rt, "sandbox-b", inB.id);
  const firstX = exchangeOfTurn(rt, "sandbox-b");
  const work = {
    ref: "t_f00001",
    revision: 1,
    title: "Work",
    state: "failed",
    exchange: firstX,
  } as unknown as Task;
  rt.store.require("sandbox-b").tasks.tasks.push(work);
  await rt.store.run("sandbox-b", () =>
    returnFor(rt, "sandbox-b", { kind: "result", task: work, text: "failed: boom" }),
  );
  await drainReturns(rt);
  // B-220: the failed work returns the request; the wake is a `returned`.
  const ret = lastUser(rt, "sandbox-a");
  expect(ret.sender).toMatchObject({ kind: "agent", returnOf: { kind: "returned" } });
  runTurn(rt, "sandbox-a", ret.id);
  // The retry: the same agent once more, in the same root.
  expect(await ask(rt, "sandbox-a", { agent: "sandbox-b", request: "Ещё раз." })).toEqual({
    state: "sent",
  });
  const [first, retry] = rt.store.require("sandbox-a").exchanges.items;
  expect(retry?.root).toBe(first?.id as string);
  // A second retry from the same returned turn is refused: B was asked about this matter.
  expect(
    JSON.stringify(await ask(rt, "sandbox-a", { agent: "sandbox-b", request: "И ещё." })),
  ).toContain("already asked about this matter");
  const again = lastUser(rt, "sandbox-b");
  expect(again.sender).toMatchObject({
    exchange: { asker: "sandbox-a", depth: 1, chain: ["sandbox-a", "sandbox-b"] },
  });
  expect(again.sender.kind === "agent" && again.sender.exchange.id).not.toBe(firstX?.id);
  // B-220: the retry quotes the request's own source, not the return.
  expect(again.text).toContain("the user's message in the chat of SANDBOX A");
  expect(again.text).toContain("```\nПопроси B.\n```");
  // B-188: a nested asker (C → A) cannot pass C's request on to B: one hop.
  await userSays(rt, "sandbox-c", "Попроси A.");
  await ask(rt, "sandbox-c", { agent: "sandbox-a", request: "A, узнай у B." });
  runTurn(rt, "sandbox-a", lastUser(rt, "sandbox-a").id);
  const nested = await ask(rt, "sandbox-a", { agent: "sandbox-b", request: "B?" });
  expect(nested).toEqual({
    refused: "Sent back to «SANDBOX C», naming «SANDBOX B». Nothing more to do.",
  });
  // C, whose request A answers, is not asked back either.
  expect(await ask(rt, "sandbox-a", { agent: "sandbox-c", request: "C?" })).toEqual({
    refused: "Sent back to «SANDBOX C». Nothing more to do.",
  });
});

// B-141 done tests (b) and (c): failed asks do not count; the refusal says when.
test("B-141: failed asks do not count toward the pair cap; the refusal names the time", async () => {
  const rt = await world();
  rt.settings.agentAsksPerHour = 60; // the hour cap still counts every ask; not tested here
  const t0 = Date.parse("2026-12-01T09:00:00Z");
  const go = (min: number) =>
    ask(
      rt,
      "sandbox-a",
      { agent: "sandbox-b", request: "x" },
      { now: t0 + min * 60_000, direct: true },
    );
  const lastItem = () => rt.store.require("sandbox-a").exchanges.items.at(-1);
  // Three asks whose work failed (stopped, never started, failed) ...
  for (let i = 0; i < 3; i++) {
    expect(await go(i)).toEqual({ state: "sent" });
    const item = lastItem();
    const work = {
      ref: `t_f1000${i}`,
      revision: 1,
      title: "W",
      state: ["failed", "stopped", "failed"][i],
      exchange: { id: item?.id, asker: "sandbox-a", depth: 1, chain: ["sandbox-a", "sandbox-b"] },
    } as unknown as Task;
    await rt.store.run("sandbox-b", () =>
      returnFor(rt, "sandbox-b", { kind: "result", task: work, text: "no result" }),
    );
    await drainReturns(rt);
    expect(lastItem()).toMatchObject({ resolution: "returned", reason: "work-failed" });
  }
  // ... and one that was never delivered.
  rt.store.require("sandbox-a").exchanges.items.push({
    id: "x_undeliv",
    to: "sandbox-b",
    text: "x",
    depth: 1,
    chain: ["sandbox-a", "sandbox-b"],
    wake: true,
    state: "resolved",
    resolution: "returned",
    reason: "undeliverable",
    askedAt: new Date(t0 + 3 * 60_000).toISOString(),
    results: 0,
    due: t0,
    root: "x_undeliv",
    visited: ["sandbox-a", "sandbox-b"],
  });
  // None of them counts: three answered asks are still allowed ...
  for (const min of [4, 5, 6]) {
    expect(await go(min)).toEqual({ state: "sent" });
    const item = lastItem();
    const work = {
      ref: `t_d${min}0000`.slice(0, 8),
      revision: 1,
      title: "W",
      state: "done",
      exchange: { id: item?.id, asker: "sandbox-a", depth: 1, chain: ["sandbox-a", "sandbox-b"] },
    } as unknown as Task;
    await rt.store.run("sandbox-b", () =>
      returnFor(rt, "sandbox-b", { kind: "result", task: work, text: "done" }),
    );
    await drainReturns(rt);
    expect(lastItem()).toMatchObject({ resolution: "done" });
  }
  // ... and the fourth waits and goes out by itself at 09:14 UTC (AGT-295 §3.7);
  // a later ask merges into it.
  expect(await go(7)).toMatchObject({
    state: "deferred",
    note: expect.stringContaining("at about 09:14 UTC"),
  });
  expect(await go(14)).toMatchObject({ state: "merged" });
});

test("B-141: a question return does not open a new ask; a wake of work started in a return turn does", async () => {
  const rt = await world();
  await userSays(rt, "sandbox-a", "Попроси B.");
  await ask(rt, "sandbox-a", { agent: "sandbox-b", request: "Сделай." });
  const x = (lastUser(rt, "sandbox-b").sender as { exchange: { id: string } }).exchange;
  // A question of B's work reaches A: A answers it with the tool, not a new ask.
  const q = await rt.store.append("sandbox-a", {
    kind: "user",
    text: "Which branch?",
    clientKey: "ck_q000000000000001",
    sender: {
      kind: "agent",
      slug: "sandbox-b",
      exchange: { id: x.id, asker: "sandbox-a", depth: 1, chain: ["sandbox-a", "sandbox-b"] },
      returnOf: { kind: "question", title: "W" },
    },
    replyTo: null,
    attachments: [],
    delivery: "sent",
    queuedMessageId: null,
    messageSequence: 1,
    intentSeq: 0,
    stateRange: null,
    historyFor: null,
    tasksHash: null,
  });
  runTurn(rt, "sandbox-a", (q as UserEntry).id);
  expect(await ask(rt, "sandbox-a", { agent: "sandbox-b", request: "?" })).toMatchObject({
    refused: expect.stringContaining("already part"),
  });
  // Work A started in a return turn carries A's own exchange; its wake steps down too.
  const own = {
    ref: "t_aaaaa1",
    revision: 1,
    title: "Mine",
    exchange: { id: x.id, asker: "sandbox-a", depth: 1, chain: ["sandbox-a", "sandbox-b"] },
    result: { text: "ok", status: "done", turnId: null },
  } as unknown as Task;
  rt.store.require("sandbox-a").tasks.tasks.push(own);
  runTurn(rt, "sandbox-a", "wake:t_aaaaa1:1");
  expect(await ask(rt, "sandbox-a", { agent: "sandbox-c", request: "C?" })).toEqual({
    state: "sent",
  });
  expect(lastUser(rt, "sandbox-c").sender).toMatchObject({
    exchange: { depth: 1, chain: ["sandbox-a", "sandbox-c"] },
  });
});

// B-190 (AGT-167) / B-220: a redirect returns the request to its asker once.
test("B-220: B cannot pass A's request on: one wake at A, keyed by the exchange; a replay adds none", async () => {
  const rt = await world();
  await userSays(rt, "sandbox-a", "Попроси B проверить сумму.");
  await ask(rt, "sandbox-a", { agent: "sandbox-b", request: "Проверь сумму счёта." });
  const inB = lastUser(rt, "sandbox-b");
  runTurn(rt, "sandbox-b", inB.id);
  const notices = () =>
    rt.store.view("sandbox-a").filter((e) => e.kind === "notice" && /Not done/.test(e.text));
  await ask(rt, "sandbox-b", { agent: "sandbox-c", request: "C, проверь." });
  await ask(rt, "sandbox-b", { agent: "sandbox-c", request: "C, проверь ещё раз." });
  expect(rt.store.view("sandbox-c").some((e) => e.kind === "user")).toBe(false);
  await drainReturns(rt);
  await drainReturns(rt);
  const wakes = rt.store
    .view("sandbox-a")
    .filter(
      (e) =>
        e.kind === "user" && e.sender.kind === "agent" && e.sender.returnOf?.kind === "returned",
    );
  expect(notices()).toHaveLength(0);
  expect(wakes).toHaveLength(1);
  const text = (wakes[0] as UserEntry).text;
  expect(text).toContain("«Проверь сумму счёта.»");
  expect(text).toContain("«SANDBOX B» said it is not theirs");
  expect(text).toContain("«SANDBOX C» can do it.");
  expect(text).toContain("Close it yourself");
  expect(rt.store.require("sandbox-a").exchanges.items[0]).toMatchObject({
    state: "resolved",
    resolution: "returned",
    reason: "redirect",
    pointer: "sandbox-c",
  });
  // B's own answer at the end of its turn is late: a line, no second wake.
  await rt.store.run("sandbox-b", () =>
    returnFor(rt, "sandbox-b", { kind: "answer", text: "Это к C.", turnId: "tb" }),
  );
  await drainReturns(rt);
  expect(
    rt.store
      .view("sandbox-a")
      .filter((e) => e.kind === "user" && e.sender.kind === "agent" && !!e.sender.returnOf),
  ).toHaveLength(1);
  // From the returned turn, A asks C: same root, C not asked yet → sent.
  runTurn(rt, "sandbox-a", (wakes[0] as UserEntry).id);
  expect(await ask(rt, "sandbox-a", { agent: "sandbox-c", request: "C, проверь сумму." })).toEqual({
    state: "sent",
  });
  const [x1, x2] = rt.store.require("sandbox-a").exchanges.items;
  expect(x2).toMatchObject({ root: x1?.id, visited: ["sandbox-a", "sandbox-b", "sandbox-c"] });
});

test("AGT-258: an off-topic request returns once with no suggested agent or worker", async () => {
  const rt = await world();
  const metrics: MetricEvent[] = [];
  rt.metric = (_slug, event) => {
    metrics.push(event);
  };
  const notMine = { notMine: true, request: "This falls outside my topic." };
  await userSays(rt, "sandbox-a", "Ask B to research a sample subject.");
  expect(await ask(rt, "sandbox-a", notMine)).toHaveProperty("refused");
  await ask(rt, "sandbox-a", { agent: "sandbox-b", request: "Research the sample." });
  runTurn(rt, "sandbox-b", lastUser(rt, "sandbox-b").id);
  expect(await ask(rt, "sandbox-b", notMine)).toMatchObject({ state: "sent" });
  expect(await ask(rt, "sandbox-b", notMine)).toHaveProperty("refused");
  await drainReturns(rt);
  const notices = rt.store
    .view("sandbox-a")
    .filter((e) => e.kind === "notice" && e.text.includes("Not done:"));
  expect(notices).toHaveLength(0);
  const wakes = returnedWakes(rt, "sandbox-a");
  expect(wakes).toHaveLength(1);
  expect(wakes[0]?.text).toContain(notMine.request);
  const item = rt.store.require("sandbox-a").exchanges.items[0];
  expect(item).toMatchObject({ state: "resolved", resolution: "returned", reason: "redirect" });
  expect(item?.pointer).toBeUndefined();
  expect(rt.store.require("sandbox-b").tasks.tasks).toHaveLength(0);
  const redirects = metrics.filter((event) => event.kind === "request" && event.ev === "redirect");
  expect(redirects).toEqual([{ kind: "request", ev: "redirect" }]);
});

test("L12: a first request interrupted after its durable save is recovered with the same delivery key", async () => {
  const rt = await world();
  const t0 = Date.now();
  await userSays(rt, "sandbox-a", "Ask B to check this sample.");
  const original = rt.chatSend;
  const keys: string[] = [];
  let release!: () => void;
  let entered!: () => void;
  const started = new Promise<void>((ok) => {
    entered = ok;
  });
  const held = new Promise<void>((ok) => {
    release = ok;
  });
  rt.chatSend = (async (slug, input) => {
    keys.push(input.clientKey);
    if (keys.length === 1) {
      entered();
      await held;
    }
    return original(slug, input);
  }) as typeof rt.chatSend;

  const forwarding = ask(
    rt,
    "sandbox-a",
    { agent: "sandbox-b", request: "Check the sample." },
    { now: t0 },
  );
  await started;
  const durable = JSON.parse(
    await readFile(join(rt.store.dir("sandbox-a"), "exchanges.json"), "utf8"),
  );
  expect(durable.items[0]?.pendingDelivery?.text).toContain("Check the sample.");
  expect(rt.store.view("sandbox-b")).toHaveLength(0);
  await requestTimers(rt, t0 + 2 * MIN);
  release();
  expect(await forwarding).toMatchObject({ state: "sent" });
  expect(keys).toHaveLength(2);
  expect(keys[1]).toBe(keys[0]);
  expect(rt.store.view("sandbox-b").filter((entry) => entry.kind === "user")).toHaveLength(1);
  expect(rt.store.require("sandbox-a").exchanges.items[0]?.pendingDelivery).toBeUndefined();
});

// A team lead asking its dev agent (named its delegate) works in
// bursts; 3 per 10 min blocked it. A delegate gets 20 per 10 min to that agent.
test("pair cap: an agent's named delegate may ask it 20 times in ten minutes, others 3", async () => {
  const rt = await world(["sandbox-a", "sandbox-b", "sandbox-c"]);
  rt.settings.agentAsksPerHour = 60;
  rt.settings.agentAsksPerDay = 200;
  rt.store.require("sandbox-b").agent.delegates = ["sandbox-a"];
  const t0 = Date.parse("2026-11-27T10:00:00Z");
  const go = (from: string, to: string, sec: number) =>
    ask(rt, from, { agent: to, request: "x" }, { now: t0 + sec * 1000, direct: true });
  for (let i = 0; i < 20; i++)
    expect(await go("sandbox-a", "sandbox-b", i)).toEqual({ state: "sent" });
  expect(await go("sandbox-a", "sandbox-b", 30)).toMatchObject({
    state: "merged",
    note: expect.stringContaining("pair 20/20"),
  });
  // Not a delegate of sandbox-c: the usual 3.
  for (let i = 0; i < 3; i++)
    expect(await go("sandbox-a", "sandbox-c", 40 + i)).toEqual({ state: "sent" });
  expect(await go("sandbox-a", "sandbox-c", 50)).toMatchObject({
    state: "merged",
    note: expect.stringContaining("pair 3/3"),
  });
});

// ----- B-220 (AGT-199): request timers, sink, metrics ------------------------------

const MIN = 60_000;
const returnedWakes = (rt: Rt, slug: string) =>
  rt.store
    .view(slug)
    .filter(
      (e): e is UserEntry =>
        e.kind === "user" && e.sender.kind === "agent" && e.sender.returnOf?.kind === "returned",
    );

test("B-220: no answer: one nudge at 15 min, the request comes back at 30 with one wake; a late answer is a line", async () => {
  const rt = await world();
  const metrics: MetricEvent[] = [];
  rt.metric = (_s: string, ev: MetricEvent) => void metrics.push(ev);
  await userSays(rt, "sandbox-a", "Попроси B.");
  const t0 = Date.now();
  await ask(rt, "sandbox-a", { agent: "sandbox-b", request: "Посчитай." }, { now: t0 });
  await requestTimers(rt, t0 + 10 * MIN);
  expect(rt.store.view("sandbox-b").filter((e) => e.kind === "user")).toHaveLength(1);
  await requestTimers(rt, t0 + 16 * MIN);
  await requestTimers(rt, t0 + 20 * MIN);
  const inB = rt.store.view("sandbox-b").filter((e) => e.kind === "user") as UserEntry[];
  expect(inB).toHaveLength(2);
  expect(inB[1]?.text).toContain("Reminder: «SANDBOX A» still waits");
  await requestTimers(rt, t0 + 31 * MIN);
  await requestTimers(rt, t0 + 41 * MIN);
  await drainReturns(rt);
  const item = rt.store.require("sandbox-a").exchanges.items[0];
  expect(item).toMatchObject({ state: "resolved", resolution: "returned", reason: "no-reply" });
  const lines = rt.store.view("sandbox-a").filter((e) => e.kind === "notice");
  expect(lines).toHaveLength(0);
  expect(returnedWakes(rt, "sandbox-a")).toHaveLength(1);
  const summary = await rt.store.append("sandbox-a", {
    kind: "agent",
    text: "The reply has not arrived.",
    audience: "user",
    reportRoot: item?.reportRoot,
  });
  expect(item?.reportRoot).toBeTruthy();
  // B answers after all: a line in A's chat, no second wake.
  runTurn(rt, "sandbox-b", (inB[0] as UserEntry).id);
  await rt.store.run("sandbox-b", () =>
    returnFor(rt, "sandbox-b", { kind: "answer", text: "Готово: 42.", turnId: "t1" }),
  );
  await drainReturns(rt);
  expect(returnedWakes(rt, "sandbox-a")).toHaveLength(1);
  const relay = rt.store.view("sandbox-a").filter((e) => e.kind === "relay" && e.dir === "in");
  expect(relay.map((e) => (e.kind === "relay" ? e.text : ""))).toEqual([
    "Late, the request was already closed: Готово: 42.",
  ]);
  expect(rt.store.entry("sandbox-a", summary?.id ?? "")).toMatchObject({
    details: expect.stringContaining("Готово: 42."),
  });
  const req = metrics.filter((m) => m.kind === "request");
  expect(req.map((m) => (m.kind === "request" ? m.ev : ""))).toEqual(["open", "nudge", "resolve"]);
  // Codes and counts only.
  expect(JSON.stringify(req)).not.toMatch(/Посчитай|sandbox/);
});

test("B-220: long work: accepted when seen, the 24 h backstop resolves it, the work runs on and its late result wakes the asker", async () => {
  const rt = await world();
  await userSays(rt, "sandbox-a", "Попроси B.");
  const t0 = Date.now();
  await ask(rt, "sandbox-a", { agent: "sandbox-b", request: "Собери." }, { now: t0 });
  runTurn(rt, "sandbox-b", lastUser(rt, "sandbox-b").id);
  const x = exchangeOfTurn(rt, "sandbox-b");
  const work = {
    ref: "t_long01",
    revision: 1,
    title: "Build",
    state: "running",
    exchange: x,
  } as unknown as Task;
  rt.store.require("sandbox-b").tasks.tasks.push(work);
  await requestTimers(rt, t0 + MIN);
  expect(rt.store.require("sandbox-a").exchanges.items[0]?.state).toBe("accepted");
  // No nudge and no no-reply for accepted work.
  await requestTimers(rt, t0 + 40 * MIN);
  expect(rt.store.require("sandbox-a").exchanges.items[0]?.state).toBe("accepted");
  await requestTimers(rt, t0 + MIN + 24 * 60 * MIN + 1);
  await drainReturns(rt);
  expect(rt.store.require("sandbox-a").exchanges.items[0]).toMatchObject({
    state: "resolved",
    reason: "work-expired",
  });
  expect(work.state).toBe("running");
  expect(returnedWakes(rt, "sandbox-a")).toHaveLength(1);
  work.state = "done";
  await rt.store.run("sandbox-b", () =>
    returnFor(rt, "sandbox-b", { kind: "result", task: work, text: "Собрано." }),
  );
  await drainReturns(rt);
  const late = lastUser(rt, "sandbox-a");
  expect(late.sender).toMatchObject({ returnOf: { kind: "result" } });
  expect(late.text).toBe("Late, the request was already closed: Собрано.");
});

test("B-220: an archived asker withdraws its request; the receiver hears it is not needed; a later answer goes to the sink", async () => {
  const rt = await world();
  rt.settings.sinkAgent = "Sandbox C";
  await userSays(rt, "sandbox-a", "Попроси B.");
  await ask(rt, "sandbox-a", { agent: "sandbox-b", request: "Проверь." });
  const inB = lastUser(rt, "sandbox-b");
  rt.store.require("sandbox-a").agent.archivedAt = new Date().toISOString();
  await requestTimers(rt);
  expect(rt.store.require("sandbox-a").exchanges.items[0]).toMatchObject({
    state: "resolved",
    resolution: "withdrawn",
  });
  const toB = rt.store.view("sandbox-b").filter((e) => e.kind === "notice");
  expect(toB.map((e) => (e.kind === "notice" ? e.text : ""))).toEqual([
    "«SANDBOX A»'s request «Проверь.» is no longer needed: «SANDBOX A» is archived.",
  ]);
  runTurn(rt, "sandbox-b", inB.id);
  await rt.store.run("sandbox-b", () =>
    returnFor(rt, "sandbox-b", { kind: "answer", text: "Проверено.", turnId: "t1" }),
  );
  await drainReturns(rt);
  await drainReturns(rt);
  const sink = rt.store.view("sandbox-c").filter((e) => e.kind === "notice");
  expect(sink).toHaveLength(1);
  expect(sink[0]).toMatchObject({ level: "info" });
  expect((sink[0] as { text: string }).text).toContain("which is gone: Проверено.");
  expect(rt.store.require("sandbox-b").exchanges.outbox ?? []).toEqual([]);
});

test("B-220: delivery failure is a red fault and resolves the request at once, with no wake", async () => {
  const rt = await world();
  await userSays(rt, "sandbox-a", "Попроси B.");
  rt.chatSend = (async () => {
    throw new Error("down");
  }) as unknown as Rt["chatSend"];
  const out = await ask(rt, "sandbox-a", { agent: "sandbox-b", request: "x" });
  expect(out).toMatchObject({ fault: true });
  const item = rt.store.require("sandbox-a").exchanges.items[0];
  expect(item).toMatchObject({ resolution: "returned", reason: "undeliverable" });
  const notices = rt.store.view("sandbox-a").filter((e) => e.kind === "notice");
  expect(notices.map((e) => (e.kind === "notice" ? e.level : ""))).toEqual(["error"]);
  expect(rt.store.require("sandbox-a").exchanges.outbox ?? []).toEqual([]);
});

test("B-220: a nudge carries the request's provenance: a tainted ask to a delegate gives no delegate rights", async () => {
  const { delegateOfTurn } = await import("./delegate.ts");
  for (const tainted of [false, true]) {
    const rt = await world();
    rt.store.require("sandbox-b").agent.delegates = ["sandbox-a"];
    await userSays(rt, "sandbox-a", "Попроси B.");
    const t0 = Date.now();
    await ask(rt, "sandbox-a", { agent: "sandbox-b", request: "Сделай." }, { now: t0 });
    const item = rt.store.require("sandbox-a").exchanges.items[0] as { tainted?: boolean };
    if (tainted) item.tainted = true;
    await requestTimers(rt, t0 + 16 * MIN);
    const nudge = lastUser(rt, "sandbox-b");
    expect(nudge.text).toContain("Reminder");
    runTurn(rt, "sandbox-b", nudge.id);
    expect(delegateOfTurn(rt, "sandbox-b")).toBe(tainted ? null : "sandbox-a");
  }
});

test("B-220: a returned request keeps its origin and taint; the re-ask quotes the original source, not the return", async () => {
  const { delegateOfTurn } = await import("./delegate.ts");
  const rt = await world();
  rt.store.require("sandbox-a").agent.delegates = ["sandbox-b"];
  const shown = "| Item | Quantity |\n|--|--|\n| A | 7 |";
  await rt.store.append("sandbox-a", { kind: "agent", text: shown });
  await userSays(rt, "sandbox-a", "Ника подтвердила заказ на 7 штук.");
  const t0 = Date.now();
  await ask(rt, "sandbox-a", { agent: "sandbox-b", request: "Запиши заказ." }, { now: t0 });
  const item = rt.store.require("sandbox-a").exchanges.items[0] as {
    origin?: string;
    tainted?: boolean;
    source?: { quote: string };
  };
  expect(item.origin).toBe("user");
  expect(item.source?.quote).toContain("Ника подтвердила заказ на 7 штук.");
  // As if a routine run had sent it.
  item.origin = "routine";
  item.tainted = true;
  await requestTimers(rt, t0 + 31 * MIN);
  await drainReturns(rt);
  const [wake] = returnedWakes(rt, "sandbox-a");
  expect(wake?.sender).toMatchObject({ exchange: { origin: "routine", tainted: true } });
  runTurn(rt, "sandbox-a", (wake as UserEntry).id);
  // The returned turn is never a delegate's request, even from a delegate.
  expect(delegateOfTurn(rt, "sandbox-a")).toBeNull();
  // Routine lineage holds: the ask goes, with the routine note (B-214).
  expect(
    await ask(rt, "sandbox-a", { agent: "sandbox-c", request: "Запиши заказ." }),
  ).toMatchObject({
    state: "sent",
    note: expect.stringContaining("routine run"),
  });
  const toC = lastUser(rt, "sandbox-c");
  expect(toC.sender).toMatchObject({ exchange: { origin: "routine", tainted: true } });
  expect(toC.text).toContain("```\nНика подтвердила заказ на 7 штук.\n```");
  expect(toC.text).toContain(shown);
  expect(toC.text).not.toContain("Not done");
});

test("B-220: a silent reply closes the request with one grey line, no wake, no later no-reply", async () => {
  const rt = await world();
  await userSays(rt, "sandbox-a", "Попроси B.");
  const t0 = Date.now();
  await ask(rt, "sandbox-a", { agent: "sandbox-b", request: "Глянь." }, { now: t0 });
  runTurn(rt, "sandbox-b", lastUser(rt, "sandbox-b").id);
  await rt.store.run("sandbox-b", () =>
    returnFor(rt, "sandbox-b", { kind: "answer", text: "", turnId: "t1", silent: true }),
  );
  await drainReturns(rt);
  await requestTimers(rt, t0 + 31 * MIN);
  await drainReturns(rt);
  expect(rt.store.require("sandbox-a").exchanges.items[0]).toMatchObject({
    state: "resolved",
    resolution: "answered",
  });
  const notices = rt.store.view("sandbox-a").filter((e) => e.kind === "notice");
  expect(notices.map((e) => (e.kind === "notice" ? e.text : ""))).toEqual([
    "«SANDBOX B» read «Глянь.» and did not reply.",
  ]);
  expect(
    rt.store
      .view("sandbox-a")
      .filter((e) => e.kind === "user" && e.sender.kind === "agent" && !!e.sender.returnOf),
  ).toHaveLength(0);
});

test("AGT-233: a returned request's wake uses the plain return choices", async () => {
  const rt = await world();
  await userSays(rt, "sandbox-a", "Попроси B.");
  const t0 = Date.now();
  await ask(rt, "sandbox-a", { agent: "sandbox-b", request: "Счёт." }, { now: t0 });
  await requestTimers(rt, t0 + 31 * MIN);
  await drainReturns(rt);
  const [wake] = returnedWakes(rt, "sandbox-a");
  expect(wake?.text).toContain("Close it yourself");
});

test("B-223: a redirect is counted by pair code; stats name the pair only locally", async () => {
  const { pairCode, readStats, requestLines, metric } = await import("./metrics.ts");
  const rt = await world();
  const metrics: MetricEvent[] = [];
  rt.metric = (_s: string, ev: MetricEvent) => void metrics.push(ev);
  await userSays(rt, "sandbox-a", "Попроси B.");
  await ask(rt, "sandbox-a", { agent: "sandbox-b", request: "Сумма." });
  runTurn(rt, "sandbox-b", lastUser(rt, "sandbox-b").id);
  await ask(rt, "sandbox-b", { agent: "sandbox-c", request: "C?" });
  const redirect = metrics.find((m) => m.kind === "request" && m.ev === "redirect");
  expect(redirect).toMatchObject({ pair: pairCode("sandbox-b", "sandbox-c") });
  expect(JSON.stringify(redirect)).not.toContain("sandbox");
  const { mkdtemp } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const root = await mkdtemp(join(tmpdir(), "b223-"));
  await metric(root, "s", redirect as MetricEvent);
  await metric(root, "s", redirect as MetricEvent);
  const s = await readStats(root);
  const names = { [pairCode("sandbox-b", "sandbox-c")]: "B → C" };
  expect(requestLines(s.requests, names).join("\n")).toContain("top redirect pairs: B → C 2.");
});

// B-149 (AGT-137): two agents do not ping-pong. Each ask sent from a turn woken
// by the answer of the last one is a step of the same matter; the user's own
// message starts it afresh.
test("asks in one matter stop at the step cap; the user's message starts afresh", async () => {
  const rt = await world();
  rt.settings.agentAsksPerHour = 100;
  rt.settings.agentAsksPerDay = 100;
  const t0 = Date.parse("2026-11-27T10:00:00Z");
  await userSays(rt, "sandbox-a", "Договорись с B.");
  const round = async (i: number) => {
    const r = await ask(
      rt,
      "sandbox-a",
      { agent: "sandbox-b", request: `Шаг ${i}?` },
      { now: t0 + i * 11 * 60_000 },
    );
    if (!("state" in r)) return r;
    runTurn(rt, "sandbox-b", lastUser(rt, "sandbox-b").id);
    await rt.store.run("sandbox-b", () =>
      returnFor(rt, "sandbox-b", { kind: "answer", text: `Ответ ${i}.`, turnId: `t${i}` }),
    );
    await drainReturns(rt);
    runTurn(rt, "sandbox-a", lastUser(rt, "sandbox-a").id);
    return r;
  };
  for (let i = 1; i <= ASK_STEPS_MAX; i++) expect(await round(i)).toEqual({ state: "sent" });
  const items = rt.store.require("sandbox-a").exchanges.items;
  expect(items.map((x) => x.steps ?? 1)).toEqual(
    Array.from({ length: ASK_STEPS_MAX }, (_, i) => i + 1),
  );
  // AGT-295 §3.7: past the step cap the ask waits 30 min, never refused.
  expect(
    await ask(
      rt,
      "sandbox-a",
      { agent: "sandbox-b", request: "Ещё шаг?" },
      { now: t0 + (ASK_STEPS_MAX + 1) * 11 * 60_000 },
    ),
  ).toMatchObject({ state: "deferred", note: expect.stringContaining(`steps ${ASK_STEPS_MAX}/`) });
  await userSays(rt, "sandbox-a", "Ещё раз.");
  expect(await round(ASK_STEPS_MAX + 2)).toEqual({ state: "sent" });
  expect(rt.store.require("sandbox-a").exchanges.items.at(-1)?.steps).toBeUndefined();
});

// Security 0.4.2 re-check (high): A→B→A→C keeps the taint of A's first request.
test("a request sent on from the answer to a tainted one stays tainted", async () => {
  const rt = await world();
  rt.settings.agentAsksPerHour = 100;
  await userSays(rt, "sandbox-a", "Посмотри и спроси B.");
  markTainted(rt, "sandbox-a");
  expect(await ask(rt, "sandbox-a", { agent: "sandbox-b", request: "Что там?" })).toEqual({
    state: "sent",
  });
  const first = rt.store.require("sandbox-a").exchanges.items[0];
  expect(first?.tainted).toBe(true);
  runTurn(rt, "sandbox-b", lastUser(rt, "sandbox-b").id);
  await rt.store.run("sandbox-b", () =>
    returnFor(rt, "sandbox-b", { kind: "answer", text: "Вот.", turnId: "t1" }),
  );
  await drainReturns(rt);
  runTurn(rt, "sandbox-a", lastUser(rt, "sandbox-a").id);
  expect(await ask(rt, "sandbox-a", { agent: "sandbox-c", request: "Сделай." })).toEqual({
    state: "sent",
  });
  const toC = lastUser(rt, "sandbox-c");
  expect(toC.sender.kind === "agent" && toC.sender.exchange.tainted).toBe(true);
});

// Security 0.4.2 (high): a wake of work started in a say turn keeps its origin
// and taint: B's ask on to C after its worker's result is not a clean wake.
test("a wake of work started in a say or tainted turn asks on with that origin and taint", async () => {
  const rt = await world();
  rt.settings.agentAsksPerHour = 100;
  rt.store.require("sandbox-b").tasks.tasks.push({
    ref: "t_wsay01",
    title: "Check",
    state: "done",
    result: { status: "done", text: "Found it.", turnId: "t" },
    startOrigin: "say",
    startTainted: true,
    createdAt: new Date().toISOString(),
  } as unknown as Task);
  runTurn(rt, "sandbox-b", "wake:t_wsay01:1");
  expect(turnOrigin(rt, "sandbox-b")).toBe("say");
  expect(
    await ask(rt, "sandbox-b", { agent: "sandbox-c", request: "Do it.", about: "t_wsay01" }),
  ).toEqual({
    state: "sent",
  });
  const toC = lastUser(rt, "sandbox-c");
  expect(toC.sender.kind === "agent" && toC.sender.exchange).toMatchObject({
    origin: "say",
    tainted: true,
  });
});

// Security 0.4.2 (medium): a result of work used again from a dirty turn returns as data.
test("a result of work marked dirty returns tainted to the asker", async () => {
  const rt = await world();
  await userSays(rt, "sandbox-a", "Попроси B.");
  await ask(rt, "sandbox-a", { agent: "sandbox-b", request: "Сделай." });
  runTurn(rt, "sandbox-b", lastUser(rt, "sandbox-b").id);
  const task = {
    ref: "t_dirty1",
    title: "Work",
    state: "done",
    revision: 1,
    exchange: exchangeOfTurn(rt, "sandbox-b"),
    startTainted: true,
  } as unknown as Task;
  rt.store.require("sandbox-b").tasks.tasks.push(task);
  await rt.store.run("sandbox-b", () =>
    returnFor(rt, "sandbox-b", { kind: "result", task, text: "Готово." }),
  );
  await drainReturns(rt);
  const back = lastUser(rt, "sandbox-a");
  expect(back.sender.kind === "agent" && back.sender.exchange.tainted).toBe(true);
});

// ----- AGT-215: long answers and results reach the asking front desk whole -----

test("AGT-215: a 4,500-character answer, result and late result reach the asking desk whole; a runaway one has an intact file", async () => {
  const rt = await world();
  const long = (tag: string) =>
    `${`${tag} line of the finding, kept whole.\n\n`.repeat(120)}END-${tag}`;
  await userSays(rt, "sandbox-a", "Попроси B.");
  const t0 = Date.now();
  await ask(rt, "sandbox-a", { agent: "sandbox-b", request: "Собери." }, { now: t0 });
  runTurn(rt, "sandbox-b", lastUser(rt, "sandbox-b").id);
  const x = exchangeOfTurn(rt, "sandbox-b");
  // A result (the work ended): whole.
  const work = { ref: "t_long15", revision: 1, title: "Build", state: "done", exchange: x };
  const result = long("R");
  expect(result.length).toBeGreaterThan(4_000);
  await rt.store.run("sandbox-b", () =>
    returnFor(rt, "sandbox-b", { kind: "result", task: work as unknown as Task, text: result }),
  );
  await drainReturns(rt);
  const got = lastUser(rt, "sandbox-a");
  expect(got.sender).toMatchObject({ returnOf: { kind: "result" } });
  expect(got.text).toBe(result);
  expect(got.text).not.toContain("…");
  // A later result of other work for the closed request: late, still whole.
  const late = long("L");
  const work2 = { ref: "t_long16", revision: 1, title: "More", state: "done", exchange: x };
  await rt.store.run("sandbox-b", () =>
    returnFor(rt, "sandbox-b", { kind: "result", task: work2 as unknown as Task, text: late }),
  );
  await drainReturns(rt);
  expect(lastUser(rt, "sandbox-a").text).toBe(`Late, the request was already closed: ${late}`);
  // An oversized result points to its full text.
  const huge = "x".repeat(40_000);
  const work3 = { ref: "t_long17", revision: 1, title: "Huge", state: "done", exchange: x };
  await rt.store.run("sandbox-b", () =>
    returnFor(rt, "sandbox-b", { kind: "result", task: work3 as unknown as Task, text: huge }),
  );
  await drainReturns(rt);
  const capped = lastUser(rt, "sandbox-a").text;
  expect(capped.length).toBeLessThanOrEqual(30_100);
  const path = capped.match(/Full text \(40000 characters\): (.+)$/)?.[1];
  expect(path).toBeDefined();
  expect(await Bun.file(path as string).text()).toBe(huge);
});

test("AGT-215: a 4,500-character answer of the asked desk reaches the asker whole", async () => {
  const rt = await world();
  await userSays(rt, "sandbox-a", "Попроси B.");
  await ask(rt, "sandbox-a", { agent: "sandbox-b", request: "Ответь подробно." });
  runTurn(rt, "sandbox-b", lastUser(rt, "sandbox-b").id);
  const answer = `${"Подробный ответ, абзац.\n\n".repeat(200)}КОНЕЦ`;
  expect(answer.length).toBeGreaterThan(4_000);
  await rt.store.run("sandbox-b", () =>
    returnFor(rt, "sandbox-b", { kind: "answer", text: answer, turnId: "t1" }),
  );
  await drainReturns(rt);
  const got = lastUser(rt, "sandbox-a");
  expect(got.sender).toMatchObject({ returnOf: { kind: "answer" } });
  expect(got.text).toBe(answer);
});

// ----- AGT-216: the user's own errand passes the ten-minute pair cap -----

test("AGT-216: a request quoting the user's message passes the pair cap; agent chatter does not", async () => {
  const rt = await world();
  rt.settings.agentAsksPerHour = 60;
  rt.settings.agentAsksPerDay = 200;
  const t0 = Date.now();
  const at = (min: number) => t0 + min * 60_000;
  // Three asks of the agent's own (direct calls stand in for chatter).
  for (let i = 0; i < 3; i++)
    expect(
      await ask(
        rt,
        "sandbox-a",
        { agent: "sandbox-b", request: `x${i}` },
        { now: at(0), direct: true },
      ),
    ).toEqual({ state: "sent" });
  expect(
    await ask(rt, "sandbox-a", { agent: "sandbox-b", request: "x" }, { now: at(1), direct: true }),
  ).toMatchObject({ state: "merged", note: expect.stringContaining("pair 3/3") });
  // The user tells the agent to send it: it goes.
  const u = await userSays(rt, "sandbox-a", "Отправь этот баг агенту B сейчас.");
  const sent = await ask(rt, "sandbox-a", { agent: "sandbox-b", request: "Баг." }, { now: at(2) });
  expect(sent).toEqual({ state: "sent" });
  const item = rt.store.require("sandbox-a").exchanges.items.at(-1);
  expect(item).toMatchObject({ userErrand: u.id, userSource: { entryId: u.id } });
  expect((item?.source?.quote.length ?? 0) <= 1500).toBe(true);
  // AGT-295 §3.6: more asks from the same user message to that agent update
  // the one request (keyed by the user's message), never a second one.
  for (const t of ["Ещё 0.", "Ещё 1.", "Четвёртый."])
    expect(
      await ask(rt, "sandbox-a", { agent: "sandbox-b", request: t }, { now: at(2) }),
    ).toMatchObject({ state: "merged" });
  expect(
    rt.store
      .require("sandbox-a")
      .exchanges.items.at(-1)
      ?.updates?.map((u) => u.text),
  ).toEqual(["Ещё 0.", "Ещё 1.", "Четвёртый."]);
  // A new user message is a new errand.
  await userSays(rt, "sandbox-a", "И ещё вот это отправь.");
  expect(
    await ask(rt, "sandbox-a", { agent: "sandbox-b", request: "Ещё баг." }, { now: at(3) }),
  ).toEqual({ state: "sent" });
  // The errands did not count toward the pair cap: chatter after the window
  // opens again has its usual 3.
  for (let i = 0; i < 3; i++)
    expect(
      await ask(
        rt,
        "sandbox-a",
        { agent: "sandbox-b", request: `y${i}` },
        { now: at(11), direct: true },
      ),
    ).toEqual({ state: "sent" });
});

test("AGT-216: no bypass from a tainted turn, a turn woken by another agent, or an `about` ask", async () => {
  const rt = await world();
  rt.settings.agentAsksPerHour = 60;
  rt.settings.agentAsksPerDay = 200;
  const t0 = Date.now();
  for (let i = 0; i < 3; i++)
    await ask(rt, "sandbox-a", { agent: "sandbox-b", request: `x${i}` }, { now: t0, direct: true });
  // AGT-295 §3.7: no bypass, so the ask waits; it never merges into a request
  // of another origin or taint.
  const capped = { state: "deferred" };
  // The user's turn after reading another thread: tainted, no bypass.
  await userSays(rt, "sandbox-a", "Отправь.");
  markTainted(rt, "sandbox-a");
  expect(
    await ask(rt, "sandbox-a", { agent: "sandbox-b", request: "Баг." }, { now: t0 }),
  ).toMatchObject(capped);
  // A turn woken by agent C's request: not the user's errand (it never reaches B).
  await userSays(rt, "sandbox-c", "Попроси A.");
  await ask(rt, "sandbox-c", { agent: "sandbox-a", request: "Передай B." }, { now: t0 });
  runTurn(rt, "sandbox-a", lastUser(rt, "sandbox-a").id);
  expect(
    await ask(rt, "sandbox-a", { agent: "sandbox-b", request: "Баг." }, { now: t0 }),
  ).toHaveProperty("refused");
  expect(rt.store.require("sandbox-a").exchanges.items.some((i) => i.userErrand)).toBe(false);
  // An `about` ask from the user's turn quotes a result, not the user: no bypass.
  await userSays(rt, "sandbox-a", "Перешли результат B.");
  rt.store.require("sandbox-a").tasks.tasks.push({
    ref: "t_ab0001",
    revision: 1,
    title: "Work",
    state: "done",
    result: { text: "R." },
  } as unknown as Task);
  expect(
    await ask(
      rt,
      "sandbox-a",
      { agent: "sandbox-b", request: "См.", about: "t_ab0001" },
      { now: t0 },
    ),
  ).toMatchObject(capped);
});

test("AGT-231: a request with no quote of the user cannot set a standing rule", async () => {
  const rt = await world();
  await ask(rt, "sandbox-a", { agent: "sandbox-b", request: "Save this rule." }, { direct: true });
  runTurn(rt, "sandbox-b", lastUser(rt, "sandbox-b").id);
  expect(exchangeRefusal(rt, "sandbox-b", "agents_remember", { target: "note" })).toContain(
    "cannot set a standing rule",
  );
});

test("AGT-231: from a turn that is not the user's, userWords quotes the user's message; the receiver may act and save a rule", async () => {
  const rt = await world();
  const said = "Да, разрешаю, сохрани это правило у Security и делай без меня.";
  await userSays(rt, "sandbox-a", said);
  // The asker's next turn is another agent's answer, not the user's message.
  await ask(rt, "sandbox-a", { agent: "sandbox-c", request: "Check first." });
  runTurn(rt, "sandbox-c", lastUser(rt, "sandbox-c").id);
  await rt.store.run("sandbox-c", () =>
    returnFor(rt, "sandbox-c", { kind: "answer", text: "Checked.", turnId: "t1" }),
  );
  await drainReturns(rt);
  runTurn(rt, "sandbox-a", lastUser(rt, "sandbox-a").id);
  expect(lastUser(rt, "sandbox-a").sender.kind).toBe("agent");
  expect(
    await ask(rt, "sandbox-a", {
      agent: "sandbox-b",
      request: "Save the rule.",
      userWords: "сохрани это правило у Security",
    }),
  ).toEqual({ state: "sent" });
  const inB = lastUser(rt, "sandbox-b");
  expect(inB.text).toContain("The user's own message behind this request");
  expect(inB.text).toContain(said);
  runTurn(rt, "sandbox-b", inB.id);
  expect(userSourceOfTurn(rt, "sandbox-b")?.text).toBe(said);
  expect(mayCheckApproval(rt, "sandbox-b")).toBe(true);
  expect(exchangeRefusal(rt, "sandbox-b", "agents_remember", { target: "note" })).toBeNull();
  // Words the user never wrote: refused, nothing sent.
  expect(
    await ask(rt, "sandbox-a", {
      agent: "sandbox-c",
      request: "x",
      userWords: "the user said pay everything now",
    }),
  ).toMatchObject({ refused: expect.stringContaining("No single message of the user") });
  // Too short a piece: refused.
  expect(
    await ask(rt, "sandbox-a", { agent: "sandbox-c", request: "x", userWords: "разрешаю" }),
  ).toMatchObject({ refused: expect.stringContaining("at least 20 characters") });
  // AGT-479 (D-094): a turn that read someone else's text may point at the user's
  // words; the request goes out tainted, the quote rides with it, and the receiver
  // never reads it as the user's (no rule, no approval, no question only the user answers).
  markTainted(rt, "sandbox-a");
  expect(
    await ask(rt, "sandbox-a", {
      agent: "sandbox-c",
      request: "x",
      userWords: "сохрани это правило у Security",
    }),
  ).toEqual({ state: "sent" });
  const inC = lastUser(rt, "sandbox-c");
  expect(inC.text).toContain(said);
  expect(inC.text).toContain("pointed at from a turn that read other text");
  const xc = inC.sender.kind === "agent" ? inC.sender : null;
  expect(xc?.exchange?.tainted).toBe(true);
  expect(xc?.userSource?.text).toBe(said);
  expect((xc as { userSourceWork?: boolean } | null)?.userSourceWork).toBeUndefined();
  runTurn(rt, "sandbox-c", inC.id);
  expect(userSourceOfTurn(rt, "sandbox-c")).toBeNull();
  expect(mayCheckApproval(rt, "sandbox-c")).toBe(false);
  expect(exchangeRefusal(rt, "sandbox-c", "agents_remember", { target: "note" })).not.toBeNull();
});

test("AGT-306: a delegated routine saves on the first ask using the automatically quoted user message", async () => {
  const rt = await world();
  const said = "Remind me every day at 9 to check the example inbox.";
  await userSays(rt, "sandbox-a", said);
  expect(
    await ask(rt, "sandbox-a", {
      agent: "sandbox-b",
      request: "Set up the requested reminder.",
    }),
  ).toEqual({ state: "sent" });
  runTurn(rt, "sandbox-b", lastUser(rt, "sandbox-b").id);
  expect(userSourceOfTurn(rt, "sandbox-b")?.text).toBe(said);
  const reminder = {
    title: "Check example inbox",
    label: "every day at 9",
    when: { type: "cron", cron: "0 9 * * *" } as const,
    brief: "Remind the user to check the example inbox.",
  };
  expect(exchangeRefusal(rt, "sandbox-b", "agents_routine_save", reminder)).toBeNull();
  const saved = await rt.store.run("sandbox-b", () => saveRoutine(rt, "sandbox-b", reminder));
  expect(saved).toHaveProperty("id");
  expect(rt.store.require("sandbox-b").routines.routines).toHaveLength(1);
});

test("request status reads only the sender's work and leaves request state and turns untouched", async () => {
  const rt = await world();
  const owner = "sandbox-a";
  const holder = "sandbox-b";
  const result = await ask(
    rt,
    owner,
    { agent: holder, request: "Work on this sample." },
    {
      direct: true,
      returnId: true,
    },
  );
  const item = rt.store.require(owner).exchanges.items[0]!;
  expect(result).toEqual({ state: "sent", id: item.id });
  item.forTask = "t_sender";
  const work = {
    ref: "t_holder",
    state: "needs_you",
    needsYou: { type: "approval", text: "private details" },
    exchange: { id: item.id, asker: owner },
  } as unknown as Task;
  rt.store.require(holder).tasks.tasks = [work];
  const snapshot = () => JSON.stringify([item, work, rt.store.view(owner), rt.store.view(holder)]);
  const before = snapshot();
  expect(requestStatus(rt, owner, item.id)).toBeNull();
  expect(requestStatus(rt, owner, item.id, "t_other")).toBeNull();
  expect(requestStatus(rt, "sandbox-c", item.id, "t_sender")).toBeNull();
  expect(requestStatus(rt, owner, item.id, "t_sender")).toMatchObject({
    status: "needs_you",
    work: "t_holder",
    reason: "approval",
  });
  expect(JSON.stringify(requestStatus(rt, owner, item.id, "t_sender"))).not.toContain(
    "private details",
  );
  expect(snapshot()).toBe(before);
});
