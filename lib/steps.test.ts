// B-152 (AGT-140): steps only the user can do.

import { expect, test } from "bun:test";
import { fakeRuntime } from "./fakes.ts";
import type { Runtime } from "./runtime.ts";
import { snoozeStep } from "./tasks.ts";
import { parseEnvelope } from "./turns.ts";
import type { Task } from "./types.ts";
import { waitingOnUser } from "./waiting.ts";

test("STATUS: step with its kind; no kind line is «other»", () => {
  expect(
    parseEnvelope("Ready.\nSTATUS: step\nKIND: payment\nPay the €40 fee at the link."),
  ).toMatchObject({ status: "step", stepKind: "payment", text: "Pay the €40 fee at the link." });
  expect(parseEnvelope("STATUS: step\nSign the form.")).toMatchObject({
    status: "step",
    stepKind: "other",
    text: "Sign the form.",
  });
});

async function setup() {
  const { rt, store } = await fakeRuntime({ interactions: { list: async () => [] } });
  const task = {
    ref: "t1",
    title: "Visa fee",
    brief: "b",
    state: "running",
    threadId: "thr_w",
    revision: 1,
    createdAt: "2026-12-02T10:00:00Z",
    needsYou: null,
    eventCursor: 0,
  } as unknown as Task;
  store.require("s").tasks.tasks.push(task);
  rt.roles.set("thr_w", { slug: "s", role: "worker", ref: "t1" });
  return { rt, task };
}
const finish = (rt: Runtime, task: Task, text: string) =>
  rt.store.run("s", () =>
    (
      rt as unknown as { onWorkerOutcome: (s: string, t: Task, o: unknown) => Promise<void> }
    ).onWorkerOutcome("s", task, {
      turnId: "turn_1",
      status: "completed",
      text,
      error: null,
      seq: 10,
      ranMs: 1000,
    }),
  );

test("a worker's step waits on the user with a card; snooze hides it from the list until then", async () => {
  const { rt, task } = await setup();
  await finish(rt, task, "STATUS: step\nKIND: payment\nPay the €40 fee.");
  expect(task.state).toBe("needs_you");
  expect(task.needsYou).toMatchObject({ type: "step", stepKind: "payment" });
  const card = rt.store
    .view("s")
    .find((e) => e.kind === "task" && (e as { needsType?: string }).needsType === "step");
  expect(card).toBeDefined();
  const waiting = () =>
    waitingOnUser(rt.store.require("s").tasks.tasks, rt.store.view("s"), {
      cursor: "c_000000",
      ahead: [],
    });
  expect(waiting().map((w) => w.type)).toEqual(["step"]);
  await rt.store.run("s", () => snoozeStep(rt, "s", "t1", 24));
  expect(waiting()).toEqual([]);
  task.needsYou = { ...task.needsYou, snoozedUntil: "2000-01-01T00:00:00Z" } as Task["needsYou"];
  expect(waiting().map((w) => w.type)).toEqual(["step"]);
});
