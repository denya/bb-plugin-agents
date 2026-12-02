// AGT-133 (B-145): emergency pause for one agent and for all.
import { expect, test } from "bun:test";
import { fakeRuntime, startTurn } from "./fakes.ts";
import { housePause, pauseReason, setAgentPause, setHousePause } from "./pause.ts";
import { newAgentJson } from "./store.ts";
import { startTask } from "./tasks.ts";
import type { Routine, Task } from "./types.ts";

const brief = { title: "Work", brief: "do it", kind: "text", where: { mode: "scratch" } } as never;

test("the house switch and the agent switch refuse new work, each with its own reason", async () => {
  const { rt, store } = await fakeRuntime({});
  await store.create(newAgentJson({ slug: "b", name: "B" }), "");
  expect(pauseReason(rt, "s")).toBeNull();
  await setAgentPause(rt, "s", true);
  expect(pauseReason(rt, "s")).toContain("«S»");
  expect(pauseReason(rt, "b")).toBeNull();
  startTurn(store.require("s").agent.frontDesk, null);
  await expect(startTask(rt, "s", brief)).rejects.toThrow(/emergency pause is on for «S»/);
  await setAgentPause(rt, "s", false);
  setHousePause(rt, true);
  expect(housePause(rt)).not.toBeNull();
  expect(pauseReason(rt, "b")).toContain("all agents");
  setHousePause(rt, false);
  expect(housePause(rt)).toBeNull();
  expect(pauseReason(rt, "s")).toBeNull();
});

test("a routine due under the pause is skipped with a row and its schedule moves on: no burst on resume", async () => {
  const { sweepRoutines } = await import("./routines.ts");
  const { rt, store } = await fakeRuntime({});
  const now = Date.parse("2026-12-02T10:00:00Z");
  const r = {
    id: "rt_pausepau",
    title: "Hourly",
    rev: 1,
    trigger: { type: "cron", expr: "0 * * * *", timezone: "UTC" },
    paused: null,
    pausedNote: null,
    nextRunAt: "2026-12-02T09:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    createdAt: "2026-12-01T00:00:00.000Z",
    approvedAt: "2026-12-01T00:00:00.000Z",
    brief: "x",
  } as unknown as Routine;
  store.require("s").routines.routines.push(r);
  setHousePause(rt, true);
  await sweepRoutines(rt, now);
  const runs = store.require("s").routines.runs ?? [];
  expect(runs.at(-1)).toMatchObject({ status: "skipped", note: "emergency pause" });
  expect(Date.parse(r.nextRunAt as string)).toBeGreaterThan(now);
  expect(store.require("s").tasks.tasks.filter((t: Task) => t.routine)).toEqual([]);
  setHousePause(rt, false);
});
