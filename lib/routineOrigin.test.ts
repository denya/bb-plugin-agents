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

// B-209 (AGT-188): routine-born work is held to the routine's limits in every hook.
test("B-209 hole 3: a routine-born worker read card is decided by the routine gate (B-214)", async () => {
  const resolves: unknown[] = [];
  const { rt, store } = await fakeRuntime({
    interactions: {
      list: async () => [],
      resolve: async (a: unknown) => {
        resolves.push(a);
        return {};
      },
    },
  });
  rt.settings.workerPermissionMode = "auto";
  store.require("s").tasks.tasks.push({
    ref: "t_child3",
    title: "Child",
    state: "running",
    threadId: "thr_c3",
    provider: "claude-code",
    fromRoutine: true,
    revision: 1,
    needsYou: null,
  } as unknown as Task);
  rt.roles.set("thr_c3", { slug: "s", role: "worker", ref: "t_child3" });
  rt.onInteractionPending(
    { id: "thr_c3" } as never,
    {
      id: "pint_r",
      status: "pending",
      origin: { kind: "provider" },
      payload: { kind: "approval", subject: { kind: "command", command: "ls -la" } },
    } as never,
  );
  await rt.store.run("s", async () => undefined);
  // B-214: the routine gate decides it (a read is allowed), never the read shortcut or the user.
  expect(resolves).toHaveLength(1);
  expect(resolves[0]).toMatchObject({ resolution: { decision: "allow_once" } });
  expect(rt.store.require("s").tasks.tasks[0]?.needsYou ?? null).toBeNull();
});

test("B-209 hole 4: a wake of routine-born work cannot carry outside actions on", async () => {
  const { assertMayAuthorise } = await import("./tasks.ts");
  const { rt, store } = await fakeRuntime({});
  store.require("s").tasks.tasks.push({
    ref: "t_child4",
    title: "Child",
    state: "done",
    fromRoutine: true,
    authorised: ["email the landlord"],
    revision: 1,
  } as unknown as Task);
  startTurn(store.require("s").agent.frontDesk, "wake:t_child4:1");
  expect(() => assertMayAuthorise(rt, "s", ["email the landlord"])).toThrow("Refused");
});
