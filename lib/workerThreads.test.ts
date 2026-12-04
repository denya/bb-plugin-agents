import { expect, test } from "bun:test";
import type { Task } from "./types.ts";
import { matterRows, workerThreads } from "./workerThreads.ts";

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

test("B-068: matters are their own group, newest use first, one open row per key; closed records in the archive", () => {
  const m = (key: string, at: string, extra: Partial<NonNullable<Task["matter"]>> = {}) => ({
    key,
    title: `Matter ${key}`,
    uses: 2,
    lastUseAt: at,
    ...extra,
  });
  const tasks = [
    task("m1", { matter: m("ivanov", "2026-11-30T10:00:00.000Z"), state: "running" }),
    task("m2", { matter: m("petrov", "2026-11-30T12:00:00.000Z") }),
    task("m3", { matter: m("ivanov", "2026-11-29T10:00:00.000Z", { closedAt: "x" }) }),
    task("m4", { matter: m("old", "2026-11-28T10:00:00.000Z", { closedAt: "2026-11-29" }) }),
    task("s1", {}),
  ];
  const rows = matterRows(tasks);
  expect(rows.open.map((r) => [r.ref, r.title, r.state])).toEqual([
    ["m2", "Matter petrov", "done"],
    ["m1", "Matter ivanov", "running"],
  ]);
  expect(rows.archive.map((r) => r.ref)).toEqual(["m3", "m4"]);
  // Small tasks leave the matters out.
  expect(workerThreads(tasks).rows.map((r) => r.title)).toEqual(["s1"]);
});
