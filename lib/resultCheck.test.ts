// B-148 (AGT-136): a second model checks an important result before the card.

import { expect, test } from "bun:test";
import { fakeRuntime } from "./fakes.ts";
import { resultCheckPrompt } from "./resultCheck.ts";
import type { Runtime } from "./runtime.ts";
import type { Task } from "./types.ts";
import type { VerifyOutcome } from "./verify.ts";

async function setup(verify: boolean, verdict: VerifyOutcome) {
  const { rt, store } = await fakeRuntime({ interactions: { list: async () => [] } });
  const seen: string[] = [];
  rt.resultChecker = async (_rt, ctx) => {
    seen.push(ctx.result);
    return verdict;
  };
  const task = {
    ref: "t1",
    title: "Invoice total",
    brief: "Add up the three invoices: 10, 20, 30.",
    lastInstruction: null,
    state: "running",
    threadId: "thr_w",
    revision: 1,
    createdAt: "2026-12-02T10:00:00Z",
    needsYou: null,
    eventCursor: 0,
    ...(verify ? { verify: true } : {}),
  } as unknown as Task;
  store.require("s").tasks.tasks.push(task);
  rt.roles.set("thr_w", { slug: "s", role: "worker", ref: "t1" });
  return { rt, task, seen };
}

const outcome = (text: string) => ({
  turnId: "turn_1",
  status: "completed",
  text,
  error: null,
  seq: 10,
  ranMs: 1000,
});
const finish = (rt: Runtime, task: Task, text: string) =>
  rt.store.run("s", () =>
    (
      rt as unknown as { onWorkerOutcome: (s: string, t: Task, o: unknown) => Promise<void> }
    ).onWorkerOutcome("s", task, outcome(text)),
  );
const resultCard = (rt: Runtime) =>
  rt.store
    .view("s")
    .filter((e) => e.kind === "task" && (e as { event?: string }).event === "result")
    .map((e) => (e as { text?: string }).text ?? "")
    .at(-1);

test("work with verify: the card carries what the second check found", async () => {
  const { rt, task, seen } = await setup(true, {
    verdict: { ok: false, reason: "10 + 20 + 30 is 60, not 70." },
    model: "fake",
    ms: 1,
  });
  await finish(rt, task, "STATUS: done\nTotal: 70.");
  expect(seen).toEqual(["Total: 70."]);
  expect(resultCard(rt)).toContain("⚠ Second check: 10 + 20 + 30 is 60, not 70.");
  expect(task.verifyNote).toMatchObject({ rev: 1 });
});

test("work without verify is not checked; an outage says the check did not run", async () => {
  const plain = await setup(false, { verdict: { ok: true }, model: "fake", ms: 1 });
  await finish(plain.rt, plain.task, "STATUS: done\nTotal: 60.");
  expect(plain.seen).toEqual([]);
  expect(resultCard(plain.rt)).not.toContain("check");
  const down = await setup(true, { outage: "timeout", model: "fake", ms: 1 });
  await finish(down.rt, down.task, "STATUS: done\nTotal: 60.");
  expect(resultCard(down.rt)).toContain("Second check could not run (timeout).");
});

test("the prompt fences the worker's text as data and names what counts as a problem", () => {
  const p = resultCheckPrompt({ title: "T", brief: "B", result: "R" });
  expect(p).toContain("numbers, sums or totals that do not add up");
  expect(p).toContain("When unsure, say ok: true.");
  expect(p.indexOf("R")).toBeGreaterThan(0);
});
