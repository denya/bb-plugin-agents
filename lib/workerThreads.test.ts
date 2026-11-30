import { expect, test } from "bun:test";
import type { Task } from "./types.ts";
import { historyCandidates, historyRows, workerThreads } from "./workerThreads.ts";

const task = (ref: string, extra: Partial<Task> = {}) =>
  ({
    ref,
    title: ref,
    state: "done",
    threadId: `thr_${ref}`,
    createdAt: "2026-11-30T10:00:00.000Z",
    startedAt: null,
    finishedAt: null,
    ...extra,
  }) as Task;

test("work threads newest first, one row per thread, routed and avatar tasks left out", () => {
  const out = workerThreads([
    task("a", { finishedAt: "2026-11-30T12:00:00.000Z" }),
    task("b", { createdAt: "2026-11-30T13:00:00.000Z", state: "needs_you" }),
    task("c", { threadId: null }),
    task("d", { route: { threadId: "thr_x" } as never }),
    task("e", { purpose: "avatar" }),
    task("r1", { threadId: "thr_r", finishedAt: "2026-11-29T09:00:00.000Z", routine: {} as never }),
    task("r2", { threadId: "thr_r", finishedAt: "2026-11-30T09:00:00.000Z", routine: {} as never }),
  ]);
  expect(out.total).toBe(3);
  expect(out.rows.map((r) => [r.threadId, r.title])).toEqual([
    ["thr_b", "b"],
    ["thr_a", "a"],
    ["thr_r", "r2"],
  ]);
  expect(out.rows[2]?.routine).toBe(true);
});

test("the list is capped, the total is not", () => {
  const many = Array.from({ length: 60 }, (_, i) =>
    task(`t${i}`, { createdAt: `2026-11-30T10:${String(i).padStart(2, "0")}:00.000Z` }),
  );
  const out = workerThreads(many);
  expect(out.rows).toHaveLength(50);
  expect(out.total).toBe(60);
  expect(out.rows[0]?.title).toBe("t59");
});

test("history: all agents' work threads in one list, newest first, with the agent", () => {
  const out = historyCandidates([
    { slug: "a", name: "Alpha", tasks: [task("a1", { finishedAt: "2026-11-30T12:00:00.000Z" })] },
    {
      slug: "b",
      name: "Beta",
      tasks: [
        task("b1", { finishedAt: "2026-11-30T13:00:00.000Z" }),
        task("b2", { finishedAt: "2026-11-30T11:00:00.000Z" }),
      ],
    },
  ]);
  expect(out.map((r) => [r.threadId, r.agent, r.slug])).toEqual([
    ["thr_b1", "Beta", "b"],
    ["thr_a1", "Alpha", "a"],
    ["thr_b2", "Beta", "b"],
  ]);
});

test("history: only threads BB lists and keeps hidden, capped after the filter", () => {
  const candidates = historyCandidates([
    {
      slug: "a",
      name: "A",
      tasks: ["1", "2", "3", "4"].map((n) =>
        task(n, { finishedAt: `2026-11-30T1${n}:00:00.000Z` }),
      ),
    },
  ]);
  const listed = new Map([
    ["thr_4", { id: "thr_4", visibility: "visible" }],
    ["thr_3", { id: "thr_3", visibility: "hidden" }],
    ["thr_1", { id: "thr_1", visibility: "hidden" }],
  ]);
  expect(historyRows(candidates, listed).map((r) => r.threadId)).toEqual(["thr_3", "thr_1"]);
  expect(historyRows(candidates, listed, 1).map((r) => r.threadId)).toEqual(["thr_3"]);
});
