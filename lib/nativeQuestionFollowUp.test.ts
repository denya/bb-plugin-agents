import { expect, test } from "bun:test";
import { cardLive } from "./cardAsk.ts";
import { fakeRuntime } from "./fakes.ts";
import { summarize, tasksList } from "./ops.ts";
import { Roles } from "./roles.ts";
import { Runtime } from "./runtime.ts";
import { Store } from "./store.ts";
import type { Task, TaskEntry } from "./types.ts";

async function followUp() {
  const thread = { id: "thr_first" } as Parameters<Runtime["onThreadEvents"]>[0];
  const card = {
    id: "int_current",
    threadId: thread.id,
    status: "pending",
    origin: { kind: "provider" },
    payload: {
      kind: "user_question",
      questions: [{ id: "q", prompt: "Which one?", allowFreeText: true, multiSelect: false }],
    },
  };
  const stopped: string[] = [];
  const { rt, store, root } = await fakeRuntime({
    stop: async ({ threadId }: { threadId: string }) => stopped.push(threadId),
    interactions: {
      list: async () => [card, { ...card, id: "int_other", status: "pending" }],
      get: async ({ interactionId }: { interactionId: string }) => {
        if (interactionId !== card.id) throw new Error("Wrong interaction");
        return card;
      },
    },
  });
  const routine = "rt_00000001";
  const run = (id: string, task: string, firedAt: string) => ({
    id,
    routine,
    task,
    firedAt,
    scheduledFor: firedAt,
    slot: id,
    rev: 1,
    cause: "schedule" as const,
    note: null,
  });
  const first = run("rr_first", "t_first", "2026-01-01T10:00:00Z");
  store
    .require("s")
    .routines.runs.push(
      { ...first, status: "reported" },
      { ...run("rr_next", "t_next", "2026-01-01T11:00:00Z"), status: "quiet" },
    );
  const task = {
    ref: first.task,
    title: "Check",
    kind: "code",
    state: "running",
    threadId: thread.id,
    where: { mode: "scratch" },
    routine: {
      id: routine,
      run: first.id,
      rev: 1,
      title: "Check",
      report: "always",
      cause: "schedule",
    },
    revision: 4,
    nativeAskRedirected: 4, // The first ask of this revision was already redirected.
    startOrigin: "thread",
    createdAt: first.firedAt,
    startedAt: "2026-01-01T12:00:00Z",
    eventCursor: 0,
    needsYou: null,
    result: null,
    authorised: [] as string[],
  } as Task;
  store.require("s").tasks.tasks.push(task);
  rt.roles.set(thread.id, { slug: "s", role: "worker", ref: task.ref });
  const flush = () => store.run("s", async () => {});
  rt.onInteractionPending(thread, card as never);
  await flush();
  expect(task.needsYou).toMatchObject({ type: "native-question", interactionId: card.id });
  const answer = () =>
    Object.assign(card, {
      status: "resolved",
      resolution: { kind: "user_answer", answers: { q: { selected: [], freeText: "A" } } },
    });
  return { rt, store, root, thread, task, stopped, flush, answer };
}

function line(rt: Runtime) {
  const entries = rt.store
    .view("s")
    .filter((e): e is TaskEntry => e.kind === "task" && e.cardId === "int_current");
  expect(entries).toHaveLength(1);
  const entry = entries[0]!;
  return {
    live: cardLive(
      entry,
      tasksList(rt, "s").find((t) => t.ref === entry.task),
    ),
    outcome: entry.cardOutcome,
    waiting: summarize(rt, "s").needsYou,
  };
}

const pending = { live: true, outcome: undefined, waiting: 1 };
const done = { live: false, outcome: "done", waiting: 0 } as const;

test("[S1] red: the first worker event folds the answered native question and resumes once", async () => {
  const w = await followUp();
  expect(line(w.rt)).toEqual(pending);
  w.answer();
  w.rt.onThreadEvents(w.thread);
  await w.flush();
  expect(line(w.rt)).toEqual(done);
  expect(w.task).toMatchObject({ state: "running", needsYou: null, revision: 4 });
  await w.rt.checkInteractions("s");
  expect(w.store.view("s").filter((e) => e.kind === "task" && e.event === "started")).toHaveLength(
    1,
  );
});

test("[S1] red: the first reconcile after reload settles a saved question without entryId or since", async () => {
  const w = await followUp();
  delete w.task.needsYou!.entryId;
  delete w.task.needsYou!.since;
  await w.store.saveTasks("s");
  await w.store.saveRoutines("s");
  w.rt.dispose();
  const store = new Store(w.root);
  await store.loadAll();
  const { agent, tasks, routines } = store.require("s");
  expect(routines.runs).toHaveLength(2);
  const roles = new Roles();
  roles.rebuild([{ agent, tasks: tasks.tasks }]);
  const rt = new Runtime(w.rt.bb, store, roles, w.rt.settings);
  expect(line(rt)).toEqual(pending);
  w.answer();
  await store.run("s", () => rt.reconcile("s", false));
  expect(line(rt)).toEqual(done);
  expect(store.task("s", w.task.ref)).toMatchObject({ state: "running", revision: 4 });
});

test("[S1] red: thread activity alone neither stops nor answers a live native question", async () => {
  const w = await followUp();
  w.rt.onThreadActive(w.thread);
  await w.flush();
  expect(w.stopped).toEqual([]);
  expect(line(w.rt)).toEqual(pending);
});

test("[S1] keep: a pending question stays open at the provider check", async () => {
  const w = await followUp();
  await w.rt.checkInteractions("s");
  expect(line(w.rt)).toEqual(pending);
  expect(w.task.needsYou?.interactionId).toBe("int_current");
});

test("[S1] keep: explicit replacement blocks a late answer and stops new activity", async () => {
  const w = await followUp();
  w.task.supersededBy = "t_next";
  w.answer();
  await w.rt.checkInteractions("s");
  w.rt.onThreadActive(w.thread);
  await w.flush();
  expect(w.stopped).toEqual([w.thread.id]);
  expect(w.task).toMatchObject({ state: "needs_you", revision: 4 });
});

test("[S1] keep: a dismissed question stays dismissed after a late answer", async () => {
  const w = await followUp();
  w.task.needsYou!.dismissedAt = new Date().toISOString();
  w.answer();
  await w.rt.checkInteractions("s");
  expect(line(w.rt).outcome).toBe("dismissed");
  expect(w.task.state).toBe("needs_you");
});

test("[S1] keep: history still stops a native wait without an id and a step with an id", async () => {
  for (const type of ["native-question", "step"] as const) {
    const w = await followUp();
    w.task.needsYou = {
      type,
      text: "Check",
      interactionId: type === "step" ? "int_current" : null,
    };
    w.rt.onThreadActive(w.thread);
    await w.flush();
    expect(w.stopped).toEqual([w.thread.id]);
    expect(w.task.state).toBe("needs_you");
  }
});
