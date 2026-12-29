// B-148 (AGT-136): a second model checks an important result before the card.

import { expect, test } from "bun:test";
import { fakeRuntime } from "./fakes.ts";
import { resultCheckLine, resultCheckPrompt } from "./resultCheck.ts";
import type { Runtime } from "./runtime.ts";
import type { Task } from "./types.ts";
import type { VerifyOutcome } from "./verify.ts";
import { recordEffectiveFollowup, WORK_INPUT_BYTES } from "./workBrief.ts";
import { closeUnbegun, openRevision } from "./workSend.ts";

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

/** What the checker is told the worker was asked. */
async function asked(rt: Runtime, task: Task) {
  let brief = "";
  rt.resultChecker = async (_rt, c) => {
    brief = c.brief;
    return { verdict: { ok: true }, model: "fake", ms: 1 };
  };
  delete task.verifyNote;
  const line = await resultCheckLine(rt, task, "Total: 60.");
  return brief || line;
}

test("a thread started by an earlier build: its follow-ups are checked too, in order and once", async () => {
  const { rt, task } = await setup(true, { verdict: { ok: true }, model: "fake", ms: 1 });
  Object.assign(task, { instructions: ["Second step."], lastInstruction: "Third step." });
  const order = `${task.brief}\n\nSecond step.\n\nThird step.`;
  expect(await asked(rt, task)).toBe(order);
  recordEffectiveFollowup(task, "new", [{ kind: "desk", text: "Fourth step." }]);
  task.instructions?.push("Third step.");
  task.lastInstruction = "Fourth step.";
  expect(await asked(rt, task)).toBe(`${order}\n\nFourth step.`);
});

test("a queued message changed by hand is checked as BB dispatched it; with a file there is no check", async () => {
  for (const file of [false, true]) {
    const { rt, task } = await setup(true, { verdict: { ok: true }, model: "fake", ms: 1 });
    task.effectiveFollowups = [];
    task.queuedTellTurns = {
      q1: { turn: null, contentHash: "old", parts: [{ kind: "desk", text: "Before the edit." }] },
    };
    const content = [
      { type: "text", text: "After the edit.", mentions: [] },
      { type: "text", text: "<agents-key>ck_1</agents-key>", mentions: [] },
      ...(file ? [{ type: "localFile", path: "brief-1.txt" }] : []),
    ];
    rt.onQueueEvent("dispatched", { id: "q1", threadId: "thr_w", content } as never);
    await rt.store.run("s", async () => {});
    expect(await asked(rt, task)).toBe(
      file
        ? "Second check could not run (the full request or result is unavailable)."
        : `${task.brief}\n\nAfter the edit.`,
    );
  }
});

test("a queued owner continuation is checked; an update that never began is not", async () => {
  const { rt, task } = await setup(true, { verdict: { ok: true }, model: "fake", ms: 1 });
  task.effectiveFollowups = [];
  closeUnbegun(task, openRevision(task, "Never began."));
  const text = "The owner's words.";
  task.pendingTell = {
    text,
    files: [],
    from: "s",
    at: "2026-12-02T10:00:00Z",
    ownerContinuation: { key: "k", id: "x", entryId: "e" },
    submitted: { threadId: "thr_w", key: "oc_k", afterSeq: 0 },
  } as never;
  const content = [
    { type: "text", text },
    { type: "text", text: "<agents-key>oc_k</agents-key>" },
  ];
  const row = { id: "q1", threadId: "thr_w", originPluginId: rt.bb.pluginId, content };
  rt.onQueueEvent("dispatched", row as never);
  await rt.store.run("s", async () => {});
  expect(await asked(rt, task)).toBe(`${task.brief}\n\n${text}`);
});

test("a thread restarted by an earlier build without checkLatest reports unavailable on overflow", async () => {
  const { rt, task, seen } = await setup(true, { verdict: { ok: true }, model: "fake", ms: 1 });
  task.effectiveBase = [
    { kind: "user", text: "Prepare the table in English." },
    { kind: "desk", text: "Do it." },
    { kind: "earlier", text: "x".repeat(WORK_INPUT_BYTES), join: "\n" },
    { kind: "technical", text: "Already done there: do not repeat it." },
  ];
  task.effectiveFollowups = [];
  task.lastInstruction = "Change of plan: the table in French.";
  const line = await resultCheckLine(rt, task, "Le tableau est prêt.");
  expect(seen).toEqual([]);
  expect(line).toBe("Second check could not run (the full request or result is unavailable).");
});
