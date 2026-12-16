// B-072 (AGT-68): a matter's worker sets its envelope with `bb agents result`;
// its message in the thread the user reads carries no STATUS: line.

import { expect, test } from "bun:test";
import { forThreads } from "./bindings.ts";
import { fakeRuntime } from "./fakes.ts";
import { setCliEnvelope } from "./progress.ts";
import type { Runtime } from "./runtime.ts";
import type { Task } from "./types.ts";

async function setup() {
  const { rt, store } = await fakeRuntime({ interactions: { list: async () => [] } });
  const task = {
    ref: "t1",
    title: "Trip",
    brief: "b",
    state: "running",
    threadId: "thr_w",
    revision: 2,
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

test("plain text plus `bb agents result step` makes the step card; the envelope is used once", async () => {
  const { rt, task } = await setup();
  await rt.store.run("s", () =>
    setCliEnvelope(rt, "s", task, { status: "step", files: [""], sources: [], kind: "payment" }),
  );
  await finish(rt, task, "Pay the €40 fee at the consulate link.");
  expect(task.state).toBe("needs_you");
  expect(task.needsYou).toMatchObject({ type: "step", stepKind: "payment" });
  expect(task.cliEnvelope).toBeUndefined();
});

test("a STATUS: line in the text still wins; an envelope of an older revision is ignored", async () => {
  const { rt, task } = await setup();
  task.cliEnvelope = { rev: 1, status: "failed", files: [], sources: [] };
  await finish(rt, task, "Done, sent the form.\nSTATUS: done");
  expect(task.state).toBe("done");
});

test("AGT-557: a question's buttons come from the command, or from lines written anyway; the text has neither", async () => {
  const text = "Booked the train.\n\nWhich district?";
  for (const [args, said] of [
    [{ options: "Centre | Harbour", action: "book a room" }, text],
    [{}, `${text}\nOPTIONS: Centre | Harbour\nACTION: book a room`],
  ] as const) {
    const { rt, task } = await setup();
    await rt.store.run("s", () =>
      setCliEnvelope(rt, "s", task, { status: "question", files: [], sources: [], ...args }),
    );
    await finish(rt, task, said);
    expect(task.needsYou).toMatchObject({
      type: "question",
      text,
      options: ["Centre", "Harbour"],
      action: "book a room",
    });
    // The thread's header offers the same card.
    Object.assign(rt.sdk.threads, { list: async () => [] });
    const head = (await forThreads(rt, ["thr_w"])).thr_w?.head;
    expect(head).toMatchObject({ state: "you", text: "Which district?" });
    expect(head?.ask?.choice.options.map((o) => o.label)).toEqual(["Centre", "Harbour"]);
    expect(head?.ask?.choice.action).toBe("book a room");
  }
  const { rt, task } = await setup();
  const bad = (a: object) =>
    setCliEnvelope(rt, "s", task, { status: "question", files: [], sources: [], ...a });
  await expect(bad({ options: "one" })).rejects.toThrow("2 to 4");
  await expect(bad({ action: "pay" })).rejects.toThrow("--options");
  await expect(bad({ status: "done", options: "A | B" })).rejects.toThrow("question");
});

test("bad status or kind is refused", async () => {
  const { rt, task } = await setup();
  await expect(
    setCliEnvelope(rt, "s", task, { status: "ok", files: [], sources: [] }),
  ).rejects.toThrow("one of done");
  await expect(
    setCliEnvelope(rt, "s", task, { status: "step", files: [], sources: [], kind: "x" }),
  ).rejects.toThrow("--kind");
});
