// The "waiting on you" mark (lib/waiting.ts) on a fake runtime: it clears
// when the question is read, answered or dismissed, and the avatar dot agrees.

import { expect, test } from "bun:test";
import { activityOf } from "./bindings.ts";
import { fakeRuntime } from "./fakes.ts";
import { markRead, summarize } from "./ops.ts";
import type { Runtime } from "./runtime.ts";
import { dismissNeeds } from "./tasks.ts";
import type { NeedsYou, Task } from "./types.ts";
import { waitingLabel } from "./waiting.ts";

type ThreadDto = Parameters<Runtime["onThreadActive"]>[0];

const now = "2026-11-30T10:00:00.000Z";

function addTask(rt: Runtime, ref: string, needsYou: NeedsYou): Task {
  const task = {
    ref,
    title: `Work ${ref}`,
    kind: "text",
    state: "needs_you",
    threadId: `thr_${ref}`,
    modelLabel: "m",
    brief: "",
    lastInstruction: null,
    revision: 1,
    eventCursor: 0,
    needsYou,
    result: null,
    stoppedByPlugin: false,
    createdAt: now,
    startedAt: now,
    finishedAt: now,
    closedAt: null,
  } as unknown as Task;
  rt.store.require("s").tasks.tasks.push(task);
  return task;
}

async function ask(rt: Runtime, task: Task, key: string): Promise<string> {
  await rt.append("s", {
    kind: "task",
    task: task.ref,
    thread: task.threadId,
    event: "needs_you",
    title: task.title,
    model: "m",
    text: task.needsYou?.text ?? "",
    needsType: task.needsYou?.type,
    eventKey: key,
  });
  const entries = rt.store.view("s");
  return entries[entries.length - 1]?.id as string;
}

const counts = (rt: Runtime) => ({
  pill: summarize(rt, "s").needsYou,
  dot: activityOf(rt, "s").needsYou,
});

const question = (text = "Which year?"): NeedsYou => ({
  type: "question",
  text,
  interactionId: null,
});

test("a question waits until it is read; the dot and the pill agree", async () => {
  const { rt } = await fakeRuntime({});
  const t = addTask(rt, "t_aaaaaa", question());
  const id = await ask(rt, t, "k1");
  expect(counts(rt)).toEqual({ pill: 1, dot: 1 });
  const s = summarize(rt, "s");
  expect(s.waiting).toEqual([
    {
      ref: "t_aaaaaa",
      title: "Work t_aaaaaa",
      type: "question",
      entryId: id,
      threadId: "thr_t_aaaaaa",
      routed: false,
    },
  ]);
  expect(waitingLabel(s.waiting)).toContain("a question from «Work t_aaaaaa»");
  await markRead(rt, "s", [id]);
  expect(counts(rt)).toEqual({ pill: 0, dot: 0 });
  // The task itself still waits for an answer: only the mark is gone.
  expect(t.state).toBe("needs_you");
});

test("reading a later message reads the question above it too", async () => {
  const { rt } = await fakeRuntime({});
  const t = addTask(rt, "t_bbbbbb", question());
  await ask(rt, t, "k1");
  await rt.append("s", { kind: "agent", text: "Something else." });
  const entries = rt.store.view("s");
  await markRead(rt, "s", [entries[entries.length - 1]?.id as string]);
  expect(counts(rt)).toEqual({ pill: 0, dot: 0 });
});

test("answering it in the worker's thread clears the mark", async () => {
  const { rt, store } = await fakeRuntime({});
  const t = addTask(rt, "t_cccccc", question());
  await ask(rt, t, "k1");
  rt.roles.set("thr_t_cccccc", { slug: "s", role: "worker", ref: "t_cccccc" });
  rt.onThreadActive({ id: "thr_t_cccccc" } as ThreadDto);
  await store.run("s", async () => {});
  expect(t.state).toBe("running");
  expect(counts(rt)).toEqual({ pill: 0, dot: 0 });
});

test("dismiss takes the mark off; the next question shows again", async () => {
  const { rt } = await fakeRuntime({});
  const t = addTask(rt, "t_dddddd", question());
  await ask(rt, t, "k1");
  await rt.store.run("s", () => dismissNeeds(rt, "s", "t_dddddd"));
  expect(counts(rt)).toEqual({ pill: 0, dot: 0 });
  expect(t.state).toBe("needs_you");
  t.needsYou = question("And which month?");
  await ask(rt, t, "k2");
  expect(counts(rt)).toEqual({ pill: 1, dot: 1 });
});

test("an approval is not cleared by reading, only by dismiss or an answer", async () => {
  const { rt } = await fakeRuntime({});
  const t = addTask(rt, "t_eeeeee", {
    type: "approval",
    text: "Run rm?",
    interactionId: "int_1",
  });
  await ask(rt, t, "k1");
  await rt.append("s", { kind: "agent", text: "Later." });
  const entries = rt.store.view("s");
  await markRead(rt, "s", [entries[entries.length - 1]?.id as string]);
  expect(counts(rt)).toEqual({ pill: 1, dot: 1 });
  expect(waitingLabel(summarize(rt, "s").waiting)).toContain("Open leads to that thread");
  await rt.store.run("s", () => dismissNeeds(rt, "s", "t_eeeeee"));
  expect(counts(rt)).toEqual({ pill: 0, dot: 0 });
});
