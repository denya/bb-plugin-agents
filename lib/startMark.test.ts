// Security 0.4.2 (high): each later use of work adds its start mark; a
// say/thread/routine origin and a taint are never cleared by a clean use.

import { expect, test } from "bun:test";
import { markTainted } from "./ask.ts";
import { answerGrade } from "./delegate.ts";
import { fakeRuntime, startTurn } from "./fakes.ts";
import { newAgentJson } from "./store.ts";
import { addStartMark, assertMayAuthorise } from "./tasks.ts";
import type { Task, UserEntry } from "./types.ts";

async function turn(
  rt: Awaited<ReturnType<typeof fakeRuntime>>["rt"],
  sender: UserEntry["sender"],
) {
  const e = (await rt.store.append("s", {
    kind: "user",
    text: "go on",
    clientKey: `ck_${Math.random().toString(36).slice(2, 18).padEnd(16, "x")}`,
    sender,
    replyTo: null,
    attachments: [],
    delivery: "sent",
    queuedMessageId: null,
    messageSequence: 1,
    intentSeq: 0,
    stateRange: null,
    historyFor: null,
    tasksHash: null,
  })) as UserEntry;
  startTurn(rt.store.require("s").agent.frontDesk, e.id);
}

test("a tell from a say turn marks the work; a later clean or tainted use never clears it", async () => {
  const { rt } = await fakeRuntime({});
  const task = { ref: "t_mark01", title: "W", state: "done" } as unknown as Task;
  rt.store.require("s").tasks.tasks.push(task);
  await turn(rt, { kind: "cli" });
  addStartMark(rt, "s", task);
  expect(task.startOrigin).toBe("say");
  await turn(rt, { kind: "user" });
  markTainted(rt, "s");
  addStartMark(rt, "s", task);
  expect(task).toMatchObject({ startOrigin: "say", startTainted: true });
  await turn(rt, { kind: "user" });
  addStartMark(rt, "s", task);
  expect(task).toMatchObject({ startOrigin: "say", startTainted: true });
});

// Security 0.4.2 (high): a wake of work marked dirty carries no earlier grant.
test("a wake of work started or used again in a dirty turn cannot carry its grants", async () => {
  const { rt } = await fakeRuntime({});
  const task = {
    ref: "t_mark02",
    title: "W",
    state: "done",
    authorised: ["send the form"],
    startTainted: true,
  } as unknown as Task;
  rt.store.require("s").tasks.tasks.push(task);
  startTurn(rt.store.require("s").agent.frontDesk, "wake:t_mark02:1");
  expect(() => assertMayAuthorise(rt, "s", ["send the form"])).toThrow("Refused");
  delete task.startTainted;
  expect(() => assertMayAuthorise(rt, "s", ["send the form"])).not.toThrow();
  task.startOrigin = "say";
  expect(() => assertMayAuthorise(rt, "s", ["send the form"])).toThrow("Refused");
});

// Security 0.4.2 (medium): a delegate's wake of dirty work answers as data.
test("the answer grade of a wake of dirty work, or about dirty work, is data", async () => {
  const { rt } = await fakeRuntime({});
  await rt.store.create(newAgentJson({ slug: "lead", name: "Lead" }), "Rules.");
  rt.store.require("s").agent.delegates = ["lead"];
  const own = { ref: "t_lead01", title: "L", state: "done", startTainted: true } as unknown as Task;
  rt.store.require("lead").tasks.tasks.push(own);
  const work = { ref: "t_work01", title: "W", state: "needs_you" } as unknown as Task;
  startTurn(rt.store.require("lead").agent.frontDesk, "wake:t_lead01:1");
  expect(answerGrade(rt, "lead", "s", work)).toBe("data");
  delete own.startTainted;
  expect(answerGrade(rt, "lead", "s", work)).toBe("delegate");
  expect(answerGrade(rt, "lead", "s", { ...work, startOrigin: "thread" } as Task)).toBe("data");
});
