// B-196 / B-197 follow-ups (Security's re-check): work started in a routine run
// keeps the routine origin in its wakes, and such a turn answers as data.
import { expect, test } from "bun:test";
import { answerGrade } from "./delegate.ts";
import { turnOrigin } from "./exchange.ts";
import { fakeRuntime, startTurn } from "./fakes.ts";
import type { Task } from "./types.ts";

test("a wake of work started in a routine run is a routine turn, and its answers are data", async () => {
  const { rt, store } = await fakeRuntime({});
  store.require("s").tasks.tasks.push({
    ref: "t_child1",
    title: "Child",
    state: "needs_you",
    fromRoutine: true,
    revision: 1,
  } as unknown as Task);
  startTurn(store.require("s").agent.frontDesk, "wake:t_child1:1");
  expect(turnOrigin(rt, "s")).toBe("routine");
  expect(answerGrade(rt, "s", "s")).toBe("data");
});

test("H4 re-check: work a routine run started is refused like the run itself, and answers about it are data", async () => {
  const { routineRefusal, routineBornWake } = await import("./routines.ts");
  const { rt, store } = await fakeRuntime({});
  const child = {
    ref: "t_child2",
    title: "Child",
    state: "needs_you",
    fromRoutine: true,
    revision: 1,
  } as unknown as Task;
  store.require("s").tasks.tasks.push(child);
  startTurn(store.require("s").agent.frontDesk, "wake:t_child2:1");
  expect(routineBornWake(rt, "s")?.ref).toBe("t_child2");
  expect(routineRefusal(rt, "s", "agents_task_start", { authorised: ["send"] })).not.toBeNull();
  expect(routineRefusal(rt, "s", "agents_task_tell", { ref: "t_child2" })).toBeNull();
  expect(routineRefusal(rt, "s", "agents_task_tell", { ref: "t_other" })).not.toBeNull();
  expect(answerGrade(rt, "s", "s", child)).toBe("data");
});
