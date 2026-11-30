import { expect, test } from "bun:test";
import type { Task } from "./types.ts";
import { withSubthreads, workerThreads } from "./workerThreads.ts";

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

test("house rows: subthreads sit under their work thread, deeper ones indented, hidden flagged", () => {
  const { rows } = workerThreads([
    task("w1", { finishedAt: "2026-11-30T12:00:00.000Z" }),
    task("w2", { finishedAt: "2026-11-30T11:00:00.000Z" }),
  ]);
  const listed = new Map([
    ["thr_w1", { id: "thr_w1", visibility: "visible" }],
    ["thr_w2", { id: "thr_w2", visibility: "hidden" }],
  ]);
  const children = [
    { id: "thr_b", parentThreadId: "thr_w1", title: "B", createdAt: 2, visibility: "hidden" },
    { id: "thr_a", parentThreadId: "thr_w1", title: "A", createdAt: 1, visibility: "visible" },
    { id: "thr_a1", parentThreadId: "thr_a", titleFallback: "A1", createdAt: 3 },
    { id: "thr_x", parentThreadId: "thr_other", title: "X", createdAt: 1 },
  ];
  const out = withSubthreads(rows, listed, children);
  expect(out.map((r) => [r.threadId, r.depth, r.hidden])).toEqual([
    ["thr_w1", 0, false],
    ["thr_a", 1, false],
    ["thr_a1", 2, true],
    ["thr_b", 1, true],
    ["thr_w2", 0, true],
  ]);
  expect(out[2]?.title).toBe("A1");
  expect(out[1]?.state).toBeNull();
});

test("house rows: a work thread BB did not list counts as hidden; a cycle stops", () => {
  const { rows } = workerThreads([task("w")]);
  const out = withSubthreads(rows, new Map(), [
    { id: "thr_c", parentThreadId: "thr_w", title: "C" },
    { id: "thr_w", parentThreadId: "thr_c", title: "loop" },
  ]);
  expect(out.map((r) => [r.threadId, r.hidden])).toEqual([
    ["thr_w", true],
    ["thr_c", true],
  ]);
});
