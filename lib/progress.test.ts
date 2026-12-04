// A worker's progress line reaches the owner's chat and the asking agent's chat
// without ending the work; refused for a non-worker, a finished task, too often.
import { expect, test } from "bun:test";
import { defineCli } from "@get-bb/plugin-sdk";
import { cardIo, setCardIo } from "./cardComment.ts";
import { moreCommands } from "./cliMore.ts";
import { drainReturns, setReturnScheduler } from "./exchange.ts";
import { fakeRuntime } from "./fakes.ts";
import { reportProgress, workerTaskOf } from "./progress.ts";
import { newAgentJson } from "./store.ts";
import type { Task } from "./types.ts";

function work(over: Partial<Task> = {}): Task {
  return {
    ref: "t_prog01",
    title: "Backlog in a row",
    kind: "code",
    state: "running",
    threadId: "thr_w",
    turn: null,
    where: { mode: "scratch" },
    sources: [],
    attachments: [],
    authorised: [],
    wake: false,
    revision: 1,
    createdAt: new Date().toISOString(),
    ...over,
  } as Task;
}

test("a progress line goes to the owner's chat and, as a relay line, to the asker's; the work goes on", async () => {
  const { rt } = await fakeRuntime({});
  setReturnScheduler(() => undefined);
  await rt.store.create(newAgentJson({ slug: "lead", name: "Lead" }), "");
  rt.store.require("lead").exchanges.items.push({
    id: "x_prog01",
    to: "s",
    askedAt: new Date().toISOString(),
    state: "open",
    results: 0,
    wake: true,
    depth: 1,
    chain: ["lead", "s"],
  } as never);
  const task = work({
    exchange: { id: "x_prog01", asker: "lead", depth: 1, chain: ["lead", "s"] },
  });
  rt.store.require("s").tasks.tasks.push(task);
  expect(workerTaskOf(rt, "thr_w")?.task.ref).toBe("t_prog01");
  expect(workerTaskOf(rt, "thr_other")).toBeNull();
  const t0 = Date.now();
  await rt.store.run("s", () =>
    reportProgress(rt, "s", task, "  B-168 step 3\nshipped in v0.2.60  ", t0),
  );
  await drainReturns(rt);
  const own = rt.store.view("s").filter((e) => e.kind === "notice");
  expect(own.map((e) => (e as { text: string }).text)).toEqual([
    "«Backlog in a row»: B-168 step 3 shipped in v0.2.60",
  ]);
  const inLead = rt.store.view("lead").filter((e) => e.kind === "relay");
  expect(inLead).toHaveLength(1);
  expect((inLead[0] as { text: string }).text).toBe("B-168 step 3 shipped in v0.2.60");
  expect(task.state).toBe("running");
  // No turn for the asker, and the request's result count is untouched.
  expect(rt.store.require("lead").exchanges.items[0]?.results).toBe(0);
  // Too soon: refused; a minute later: posted.
  await expect(reportProgress(rt, "s", task, "next", t0 + 10_000)).rejects.toThrow("a minute");
  await rt.store.run("s", () => reportProgress(rt, "s", task, "next", t0 + 61_000));
  expect(task.progress?.count).toBe(2);
});

test("finished work and an empty line are refused", async () => {
  const { rt } = await fakeRuntime({});
  const task = work({ state: "done" });
  rt.store.require("s").tasks.tasks.push(task);
  await expect(reportProgress(rt, "s", task, "x")).rejects.toThrow("not running");
  task.state = "running";
  await expect(reportProgress(rt, "s", task, "   ")).rejects.toThrow("Write the line");
});

test("a worker switches cards in the same BB title without changing result routing", async () => {
  let title = "Old automatically generated title";
  const updates: Array<{ threadId: string; title: string }> = [];
  const { rt, store } = await fakeRuntime({
    get: async () => ({ title }),
    update: async (input: { threadId: string; title: string }) => {
      updates.push(input);
      title = input.title;
      return {};
    },
  });
  const task = work({ boardCard: "AGT-1" });
  task.matter = { title: "Old card from the first turn" } as NonNullable<Task["matter"]>;
  store.require("s").tasks.tasks.push(task);
  const old = cardIo();
  setCardIo({
    ...old,
    preview: async (key) => ({
      key,
      title: key === "AGT-2" ? "Preview and reply" : "Rename the thread",
    }),
  });
  try {
    const cli = defineCli({
      name: "agents",
      summary: "test",
      commands: moreCommands(rt, (slug) => slug),
    });
    const run = (key: string, threadId = "thr_w") =>
      cli.run(["work-card", key], { threadId, signal: new AbortController().signal } as never);
    expect((await run("AGT-2", "thr_fd")).exitCode).not.toBe(0);
    expect((await run("AGT-2")).exitCode).toBe(0);
    expect((await run("AGT-2")).exitCode).toBe(0);
    expect((await run("AGT-3")).exitCode).toBe(0);
    expect(updates).toEqual([
      { threadId: "thr_w", title: "S · AGT-2 · Preview and reply" },
      { threadId: "thr_w", title: "S · AGT-3 · Rename the thread" },
    ]);
    expect(task.boardCard).toBe("AGT-1");
    expect(task.title).toBe("Backlog in a row");
  } finally {
    setCardIo(old);
  }
});
