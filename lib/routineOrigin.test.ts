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
