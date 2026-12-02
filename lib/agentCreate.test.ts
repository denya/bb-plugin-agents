// Owner 02.12 (AGT-213): an agent creates agents on the user's request; never
// from routine lineage or a thread with no agent.
import { expect, test } from "bun:test";
import { refuseCreateFromRoutine } from "./cliMore.ts";
import { fakeRuntime } from "./fakes.ts";

test("an agent's front desk or direct worker may create an agent; a routine run may not", async () => {
  const { rt } = await fakeRuntime({});
  const r = rt.store.require("s");
  const desk = r.agent.frontDesk.threadId as string;
  expect(desk).toBeTruthy();
  expect(() => refuseCreateFromRoutine(rt, desk)).not.toThrow();
  // The owner's own threads (not the plugin's) were never refused.
  expect(() => refuseCreateFromRoutine(rt, "thr_owner")).not.toThrow();
  expect(() => refuseCreateFromRoutine(rt, undefined)).not.toThrow();
  const base = r.tasks.tasks[0];
  r.tasks.tasks.push({
    ...(base ?? {}),
    ref: "t_direct",
    threadId: "thr_direct",
    routine: null,
  } as never);
  expect(() => refuseCreateFromRoutine(rt, "thr_direct")).not.toThrow();
  r.tasks.tasks.push({
    ...(base ?? {}),
    ref: "t_run",
    threadId: "thr_run",
    routine: { id: "rt_x", run: "rr_x", rev: 1, title: "x", report: "when-something" },
  } as never);
  expect(() => refuseCreateFromRoutine(rt, "thr_run")).toThrow(/routine run/);
});
