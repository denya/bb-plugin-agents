import { afterEach, expect, test } from "bun:test";
import { newChain } from "./chain.ts";
import { fakeRuntime } from "./fakes.ts";
import { chatList, houseRead, tasksList } from "./ops.ts";
import { setCliEnvelope } from "./progress.ts";
import type { Runtime } from "./runtime.ts";
import type { EventRowLike } from "./turns.ts";
import type { Task, TaskEntry } from "./types.ts";
import { shownResult } from "./verdictLine.ts";

const live: Runtime[] = [];
afterEach(() => {
  for (const rt of live.splice(0)) rt.dispose();
});

async function world() {
  const rows: EventRowLike[] = [];
  const calls: string[] = [];
  const { rt, store } = await fakeRuntime({
    events: {
      list: async (a: {
        threadId: string;
        afterSeq?: string;
        types?: string[];
        order?: string;
      }) => {
        if (a.threadId !== "thr_work") return [];
        const page = rows.filter(
          (r) => r.seq > Number(a.afterSeq ?? 0) && (!a.types || a.types.includes(r.type)),
        );
        return a.order === "desc" ? page.reverse() : page;
      },
    },
    queuedMessages: { list: async () => [] },
    interactions: { list: async () => [] },
    storageLocation: async () => ({ storageRootPath: null }),
    spawn: async () => calls.push("spawn"),
    retry: async () => calls.push("retry"),
    send: async () => calls.push("send"),
  });
  live.push(rt);
  const ts = new Date().toISOString();
  const task = {
    ref: "t_work",
    title: "Read",
    kind: "text",
    where: { mode: "scratch" },
    state: "failed",
    revision: 1,
    threadId: "thr_work",
    eventCursor: 0,
    provider: "claude-code",
    model: "w",
    modelLabel: "W",
    projectId: "proj_personal",
    brief: "Read both.",
    wake: false,
    needsYou: null,
    createdAt: ts,
    startedAt: ts,
    finishedAt: ts,
    closedAt: null,
    result: { status: "failed", text: "Original failure", turnId: "first" },
  } as Task;
  store.require("s").tasks.tasks.push(task);
  rt.roles.set("thr_work", { slug: "s", role: "worker", ref: task.ref });
  function row(type: string, data: object, turnId?: string) {
    rows.push({
      seq: rows.length + 1,
      type,
      data,
      createdAt: new Date().toISOString(),
      scope: turnId ? { kind: "turn", turnId } : { kind: "thread" },
    });
  }
  function failed() {
    row("client/turn/requested", {
      requestId: "req_first",
      originPluginId: "agents",
      source: "spawn",
      input: [],
    });
    row("turn/started", {}, "first");
    row("turn/completed", { status: "failed" }, "first");
    task.eventCursor = rows.length;
  }
  function reply(text: string, retryOfRequestId?: string) {
    row("client/turn/requested", {
      requestId: "req_next",
      source: "tell",
      input: [],
      ...(retryOfRequestId ? { retryOfRequestId, retryAttempt: 1 } : { originPluginId: "agents" }),
    });
    row("turn/started", {}, "next");
    row("item/completed", { item: { type: "agentMessage", id: "msg_next", text } }, "next");
    row("turn/completed", { status: "completed" }, "next");
  }
  const pass = () => store.run("s", () => rt.reconcile("s", false));
  const cards = () =>
    chatList(rt, { slug: "s", limit: 50 })
      .entries.flatMap((e) => e.parts ?? [e])
      .filter((e): e is TaskEntry => e.kind === "task");
  return { rt, store, task, row, failed, reply, pass, cards, calls, rows };
}

test("[S3] keep a later successful turn delivers its result once and clears the overview", async () => {
  const w = await world();
  w.failed();
  w.reply("STATUS: done\nBoth lines.");
  await w.pass();
  await w.pass();
  expect((await houseRead(w.rt)).late).toEqual([]);
  expect(tasksList(w.rt, "s")[0]?.state).toBe("done");
  expect(w.cards().map((e) => [e.event, e.text])).toEqual([["result", "Both lines."]]);
  expect(w.calls).toEqual([]);
});

test("[S3] red an explicit successful retry of the failed credit request counts after a missed live event", async () => {
  const w = await world();
  w.failed();
  w.task.creditRevision = w.task.revision;
  w.task.result!.turnId = null;
  w.reply("STATUS: done\nRecovered.", "req_first");
  await w.pass();
  await w.pass();
  expect((await houseRead(w.rt)).done).toMatchObject([{ ref: w.task.ref, status: "done" }]);
  expect(w.cards().map((e) => [e.event, e.text])).toEqual([["result", "Recovered."]]);
  expect(w.calls).toEqual([]);
});

test("[S3] keep an unrelated credit retry cannot supply this work's result", async () => {
  const w = await world();
  w.failed();
  w.task.creditRevision = w.task.revision;
  w.task.result!.turnId = null;
  w.reply("STATUS: done\nUnrelated.", "req_other");
  await w.pass();
  expect((await houseRead(w.rt)).late).toMatchObject([
    { status: "failed", text: "Original failure" },
  ]);
  expect(w.cards()).toEqual([]);
  expect(w.calls).toEqual([]);
});

async function delivered(thread: string, newInput = false) {
  const w = await world();
  const { task, store, row } = w;
  task.matter = {
    title: task.title,
    key: "read",
    uses: 1,
    lastUseAt: task.createdAt,
    prev: ["thr_previous"],
  };
  const revision = task.revision;
  const entry = await store.append("s", {
    kind: "task",
    task: task.ref,
    thread,
    event: "result",
    title: task.title,
    model: "W",
    text: "Already delivered.",
    audience: "user",
    answer: { root: "c_start", revision },
    eventKey: `${thread}:report:result`,
  });
  task.resultCard = { entryId: entry!.id, revision, compact: "full" };
  if (thread === task.threadId) {
    row("turn/started", {}, "report");
    row("turn/completed", { status: "completed" }, "report");
  }
  if (newInput) row("client/turn/requested", { requestId: "req_new", source: "tell", input: [] });
  row("turn/started", {}, "first");
  row("turn/completed", { status: "failed" }, "first");
  task.eventCursor = w.rows.length;
  await store.saveTasks("s");
  return w;
}

test("[S3] red an unrequested later failure cannot erase the delivered result here or in a recorded predecessor", async () => {
  for (const thread of ["thr_work", "thr_previous"]) {
    const w = await delivered(thread);
    const cards = w.cards();
    await w.pass();
    await w.pass();
    await w.store.loadAll();
    expect((await houseRead(w.rt)).late).toEqual([]);
    expect((await houseRead(w.rt)).done).toMatchObject([{ status: "done", entryId: cards[0]!.id }]);
    expect(w.store.task("s", w.task.ref)?.result).toMatchObject({
      status: "done",
      text: "Already delivered.",
    });
    expect(w.cards()).toEqual(cards);
    expect(w.calls).toEqual([]);
  }
});

test("[S3] keep a different thread, older revision or new instruction leaves the actual failure visible", async () => {
  for (const reason of ["unrelated", "older", "requested"]) {
    const w = await delivered(
      reason === "unrelated" ? "thr_unrelated" : "thr_work",
      reason === "requested",
    );
    if (reason === "older") w.task.revision++;
    await w.pass();
    expect((await houseRead(w.rt)).late).toMatchObject([
      { status: "failed", text: "Original failure" },
    ]);
    expect(w.calls).toEqual([]);
  }
});

test("[S2] keep even a structured limit or a host interruption after a tool started cannot replay work", async () => {
  for (const limit of [true, false]) {
    const w = await world();
    const { row, task } = w;
    row("client/turn/requested", {
      requestId: "req_first",
      originPluginId: "agents",
      source: "spawn",
      input: [],
    });
    row("turn/started", {}, "first");
    row("item/started", { item: { type: "commandExecution", id: "cmd" } }, "first");
    if (limit) {
      row(
        "provider/error",
        {
          message: "refused",
          errorInfo: {
            category: "rate-limit",
            providerCode: "rate_limit_event",
            httpStatusCode: 429,
          },
        },
        "first",
      );
      row("provider/rateLimits/updated", {
        rateLimits: {
          status: "blocked",
          kind: "subscription-window",
          windows: [{ status: "blocked", resetsAtMs: Date.now() - 1 }],
        },
      });
    } else row("system/thread/interrupted", { reason: "host-daemon-restarted" });
    row("turn/completed", { status: limit ? "failed" : "interrupted" }, "first");
    task.eventCursor = w.rows.length;
    task.finishedAt = new Date(Date.now() - 60 * 60_000).toISOString();
    await w.pass();
    await w.pass();
    expect((await houseRead(w.rt)).late).toMatchObject([
      { status: "failed", text: "Original failure" },
    ]);
    expect(w.calls).toEqual([]);
  }
});

test("[S4] red the repaired work shows one result and no actionable failure in chat, retaining the original record", async () => {
  const w = await world();
  w.failed();
  const key = "stop_first";
  const old = await w.store.append("s", {
    kind: "task",
    task: w.task.ref,
    thread: w.task.threadId,
    title: w.task.title,
    model: "W",
    event: "failed",
    audience: "user",
    eventKey: key,
    text: "Original failure",
  });
  w.task.failureDelivery = { key, revision: w.task.revision, phase: "sent" };
  expect(w.cards().map((e) => e.event)).toEqual(["failed"]);
  w.reply("STATUS: done\nBoth lines.");
  await w.pass();
  expect(tasksList(w.rt, "s")[0]?.state).toBe("done");
  expect(w.cards().map((e) => e.event)).toEqual(["result"]);
  expect(w.store.entry("s", old!.id)).toMatchObject({ event: "failed", text: "Original failure" });
  expect(w.calls).toEqual([]);
});

test("[S4] keep info and blocked are delivered verdicts when the worker reports completion", async () => {
  for (const verdict of ["info", "blocked"] as const) {
    const w = await world();
    w.task.state = "running";
    w.task.result = null;
    w.task.finishedAt = null;
    await setCliEnvelope(w.rt, "s", w.task, { status: "done", files: [], sources: [] });
    w.reply(`VERDICT: ${verdict}\nRead both.`);
    await w.pass();
    expect((await houseRead(w.rt)).done).toMatchObject([{ status: "done" }]);
    expect(w.cards().map((e) => e.event)).toEqual(["result"]);
    expect(shownResult(w.cards()[0]!.text!)).toEqual({ verdict, text: "Read both." });
    expect(w.calls).toEqual([]);
  }
});

test("[S4] keep a verdict alone is a report for review, never a technical failure", async () => {
  for (const verdict of ["info", "blocked"]) {
    const w = await world();
    w.task.state = "running";
    w.task.result = null;
    w.task.finishedAt = null;
    w.reply(`VERDICT: ${verdict}\nRead both.`);
    await w.pass();
    expect((await houseRead(w.rt)).done).toMatchObject([
      { status: "finished without a clear result" },
    ]);
    expect(w.cards().map((e) => e.event)).toEqual(["review"]);
    expect(w.calls).toEqual([]);
  }
});

test("[S4] keep words inside a real failure never turn it into a result or a retry", async () => {
  const w = await world();
  const line = "VERDICT: info\nblocked, 429, rate-limit, host-daemon-restarted";
  w.task.state = "running";
  w.task.result = null;
  w.task.finishedAt = null;
  w.reply(`STATUS: failed\n${line}`);
  await w.pass();
  const before = (await houseRead(w.rt)).late;
  expect(before).toMatchObject([{ status: "failed" }]);
  expect(before[0]?.text).toBe("VERDICT: info");
  expect(w.store.task("s", w.task.ref)?.result?.text).toBe(line);
  const cards = w.cards();
  expect(cards.map((e) => e.event)).toEqual(["failed"]);
  await w.pass();
  expect((await houseRead(w.rt)).late).toEqual(before);
  expect(w.cards()).toEqual(cards);
  expect(w.calls).toEqual([]);
});

test("[S3] another request before a credit retry, or input that waits, proves no result", async () => {
  const w = await world();
  w.failed();
  w.task.creditRevision = w.task.revision;
  w.task.result!.turnId = null;
  w.row("client/turn/requested", { requestId: "req_new", source: "tell", input: [] });
  w.row("turn/started", {}, "new");
  w.row("turn/completed", { status: "failed" }, "new");
  w.reply("STATUS: done\nRecovered.", "req_first");
  await w.pass();
  expect(w.task.state).toBe("failed");
  expect(w.cards()).toEqual([]);
  const d = await delivered("thr_work");
  d.rt.bb.sdk.threads.queuedMessages.list = (async () => [{ id: "q" }]) as never;
  await d.pass();
  expect(d.task.state).toBe("failed");
});

test("[S3] a standing order is not repaired, so its worker is never sent on", async () => {
  const chain = { ...newChain({}), runs: 1, idle: 1, nextAt: new Date(0).toISOString() };
  const d = await delivered("thr_work");
  d.task.chain = chain;
  const c = await world();
  c.failed();
  c.task.creditRevision = c.task.revision;
  c.task.result!.turnId = null;
  c.task.chain = { ...chain };
  c.reply("STATUS: done\nRecovered.", "req_first");
  for (const w of [d, c]) {
    await w.pass();
    await w.pass();
    expect(w.calls).toEqual([]);
    expect(w.task.state).toBe("failed");
  }
});

test("[S4] a failure that led the answer block, with a file and a reply to it, gives its place to the result", async () => {
  const w = await world();
  w.failed();
  const answer = { root: "c_start", revision: 1 };
  w.task.answer = answer;
  const old = await w.store.append("s", {
    kind: "task",
    task: w.task.ref,
    thread: w.task.threadId,
    title: w.task.title,
    model: "W",
    event: "failed",
    audience: "user",
    answer,
    eventKey: "stop_first",
    text: "Original failure",
    files: [{ label: "log", url: "https://example.com/log" }],
  });
  w.task.failureDelivery = { key: "stop_first", revision: 1, phase: "sent" };
  w.reply("STATUS: done\nBoth lines.");
  await w.pass();
  expect(w.store.view("s").find((e) => e.kind === "task" && e.event === "result")).toMatchObject({
    answerAnchor: old!.id,
  });
  const page = chatList(w.rt, { slug: "s", limit: 1, around: old!.id });
  expect(page.entries).toMatchObject([
    { event: "result", text: "Both lines.", files: [{ label: "log" }] },
  ]);
  expect(w.cards()).toHaveLength(1);
  // The same work failed again for real: its failure shows.
  w.task.state = "failed";
  expect(w.cards().map((e) => e.event)).toContain("failed");
});
