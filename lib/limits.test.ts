// A worker that fails on a model limit wakes the front desk, a bounded number of times.

import { expect, test } from "bun:test";
import { fakeRuntime } from "./fakes.ts";
import { isLimitError, LIMIT_WAKES_PER_HOUR, LimitWakes } from "./limits.ts";
import type { TurnOutcome } from "./turns.ts";
import type { Task } from "./types.ts";

test("limit errors are told apart from other failures", () => {
  for (const t of [
    "You've hit your usage limit · resets Dec 2 at 3am",
    "You've hit your Fable limit · resets Dec 2 at 3am.",
    "rate limit exceeded",
    "quota exhausted",
    "RESOURCE_EXHAUSTED: quota",
  ])
    expect(isLimitError(t)).toBe(true);
  // B-147: overload and 429 are provider-retry's short waits, not a quota.
  for (const t of [
    "boom",
    "permission denied",
    "The work failed.",
    "speed limit 30 km/h",
    "429 Too Many Requests",
    "Overloaded",
    null,
  ])
    expect(isLimitError(t)).toBe(false);
});

test("limit wakes are capped per agent per hour", () => {
  const w = new LimitWakes();
  const t0 = 1_000_000;
  for (let i = 0; i < LIMIT_WAKES_PER_HOUR; i++) expect(w.take("a", t0 + i)).toBe(true);
  expect(w.take("a", t0 + 10)).toBe(false);
  expect(w.take("b", t0 + 10)).toBe(true);
  expect(w.take("a", t0 + 3_600_001)).toBe(true);
});

type Outcome = (slug: string, task: Task, o: TurnOutcome) => Promise<void>;

async function failWith(error: string, over: Partial<Task> = {}): Promise<number> {
  const { rt } = await fakeRuntime({ get: async () => ({ id: "thr_w", environmentId: null }) });
  // No fallback rows: today's limit wake (B-147 keeps it when no chain is set).
  rt.settings = { ...rt.settings, fallbackChain: "", fallbackChainFable: "" };
  rt.limitDecideMs = 0;
  (rt as unknown as { scheduleDecision: () => void }).scheduleDecision = () => {};
  const task = {
    ref: "t_limit1",
    revision: 1,
    title: "Search",
    state: "running",
    threadId: "thr_w",
    environmentId: "env_x",
    eventCursor: 0,
    wake: false,
    pick: null,
    ...over,
  } as unknown as Task;
  rt.store.require("s").tasks.tasks = [task];
  let wakes = 0;
  rt.sendWake = async () => {
    wakes++;
  };
  const onOutcome = (rt as unknown as { onWorkerOutcome: Outcome }).onWorkerOutcome.bind(rt);
  await onOutcome("s", task, { turnId: "u1", status: "failed", text: "", error, seq: 5 });
  await rt.decideLimits("s");
  return wakes;
}

test("a worker that fails on a model limit wakes the front desk", async () => {
  expect(await failWith("You've hit your Fable limit · resets Dec 2")).toBe(1);
  expect(await failWith("boom")).toBe(0);
  // Lead's decision for the owner: a picked model falls back too, with a line.
  expect(
    await failWith("rate limit", {
      pick: { provider: "p", model: "m", reasoning: "high", label: "M" },
    }),
  ).toBe(1);
  // A routine run cannot restart on another model: no wake, the failure counts.
  expect(
    await failWith("rate limit", { routine: { id: "rt_aaaaaaaa", quiet: false } } as Partial<Task>),
  ).toBe(0);
});
