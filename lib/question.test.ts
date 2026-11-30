// A worker's STATUS: question in work started from the chat: the agent is woken
// to ask it in one line; the chat keeps a status line; a silent wake shows the
// worker's question once (money-ux plan step 3, 2026-11-30).

import { expect, test } from "bun:test";
import { fakeRuntime } from "./fakes.ts";
import type { TurnOutcome } from "./turns.ts";
import type { Task, TaskEntry } from "./types.ts";
import { waitingOnUser } from "./waiting.ts";

interface Row {
  seq: number;
  type: string;
  scope: { kind: string; turnId?: string };
  data: Record<string, unknown>;
}

type Outcome = (slug: string, task: Task, o: TurnOutcome) => Promise<void>;

async function setup(opts: { busy?: boolean } = {}) {
  const rows: Row[] = [];
  const sends: string[] = [];
  const { rt } = await fakeRuntime({
    get: async (a: Record<string, unknown>) => ({ id: a.threadId, environmentId: null }),
    storageLocation: async () => ({ storageRootPath: "/nowhere" }),
    send: async (a: Record<string, unknown>) => {
      const items = a.input as Array<{ text?: string }>;
      sends.push(items.map((i) => i.text ?? "").join("\n"));
      return { delivery: "sent", messageSequence: sends.length };
    },
    events: {
      list: async (a: Record<string, unknown>) =>
        a.threadId === "thr_fd" ? rows.filter((r) => r.seq > Number(a.afterSeq ?? 0)) : [],
    },
    interactions: { list: async () => [] },
    queuedMessages: { list: async () => [], delete: async () => ({}) },
  });
  let busy = opts.busy ?? false;
  (rt as unknown as { frontDeskBusy: () => Promise<boolean> }).frontDeskBusy = async () => busy;
  const pushes: string[] = [];
  rt.notify = async (_slug, _task, text) => {
    pushes.push(text);
  };
  const task = (ref: string, over: Partial<Task> = {}) =>
    ({
      ref,
      revision: 1,
      title: `Work ${ref}`,
      state: "running",
      threadId: `thr_${ref}`,
      environmentId: "env_x",
      eventCursor: 0,
      wake: false,
      pick: null,
      brief: "Внеси скриншоты в BudgetApp",
      kind: "scratch",
      createdAt: new Date().toISOString(),
      ...over,
    }) as unknown as Task;
  const onOutcome = (rt as unknown as { onWorkerOutcome: Outcome }).onWorkerOutcome.bind(rt);
  const ask = (t: Task, text: string, turnId = "u1") =>
    onOutcome("s", t, {
      turnId,
      status: "completed",
      text: `STATUS: question\n${text}`,
      error: null,
      seq: 5,
    });
  const deskTurn = (id: string, text: string) => {
    const s = rows.length;
    rows.push(
      {
        seq: s + 1,
        type: "client/turn/requested",
        scope: { kind: "thread" },
        data: { originPluginId: "agents", target: { kind: "new-turn" }, input: [] },
      },
      { seq: s + 2, type: "turn/started", scope: { kind: "turn", turnId: id }, data: {} },
      {
        seq: s + 3,
        type: "item/completed",
        scope: { kind: "turn", turnId: id },
        data: { item: { type: "agentMessage", text } },
      },
      {
        seq: s + 4,
        type: "turn/completed",
        scope: { kind: "turn", turnId: id },
        data: { status: "completed" },
      },
    );
  };
  const questionCards = () =>
    rt.store
      .view("s")
      .filter((e): e is TaskEntry => e.kind === "task" && e.event === "needs_you" && !e.askedBy);
  return {
    rt,
    sends,
    pushes,
    task,
    ask,
    deskTurn,
    questionCards,
    setBusy: (b: boolean) => {
      busy = b;
    },
  };
}

test("a chat work's question wakes the agent; a status line, no card, no push", async () => {
  const { rt, sends, pushes, task, ask, questionCards } = await setup();
  const t = task("t_qqqqq1");
  rt.store.require("s").tasks.tasks = [t];
  await ask(t, "Категория Taxi: такси (по умолчанию) или транспорт?");
  expect(t.state).toBe("needs_you");
  expect(t.needsYou?.viaAgent).toBe(true);
  expect(sends).toHaveLength(1);
  expect(sends[0]).toContain("<agents-wake>act on: ref t_qqqqq1</agents-wake>");
  expect(sends[0]).toContain("Категория Taxi");
  expect(sends[0]).toContain("one short line per question");
  const line = rt.store
    .view("s")
    .find((e): e is TaskEntry => e.kind === "task" && e.event === "needs_you");
  expect(line?.askedBy).toBe("agent");
  expect(questionCards()).toHaveLength(0);
  expect(pushes).toHaveLength(0);
  // Not in "Waiting on you".
  const agent = rt.store.require("s").agent;
  expect(
    waitingOnUser([t], rt.store.view("s"), { cursor: agent.readCursor, ahead: [] }),
  ).toHaveLength(0);
});

test("the agent's question gets the one push; a silent wake shows the worker's question once", async () => {
  const a = await setup();
  const t = a.task("t_qqqqq2");
  a.rt.store.require("s").tasks.tasks = [t];
  await a.ask(t, "Какой банк?");
  a.deskTurn("w1", "Taxi — это такси?");
  await a.rt.processThread("s", "thr_fd");
  expect(a.pushes).toEqual(["Taxi — это такси?"]);
  expect(a.questionCards()).toHaveLength(0);

  const b = await setup();
  const u = b.task("t_qqqqq3");
  b.rt.store.require("s").tasks.tasks = [u];
  await b.ask(u, "Какой банк?");
  b.deskTurn("w1", "[[silent]]");
  await b.rt.processThread("s", "thr_fd");
  expect(b.questionCards()).toHaveLength(1);
  expect(b.questionCards()[0]?.text).toContain("Какой банк?");
  expect(b.pushes).toEqual(["Какой банк?"]);
  // The same events again: still one card.
  b.rt.store.require("s").agent.frontDesk.eventCursor = 0;
  await b.rt.processThread("s", "thr_fd");
  expect(b.questionCards()).toHaveLength(1);
});

test("two questions before the wake goes: one wake carries both", async () => {
  const { rt, sends, task, ask, setBusy } = await setup({ busy: true });
  const t1 = task("t_qqqqq4");
  const t2 = task("t_qqqqq5");
  rt.store.require("s").tasks.tasks = [t1, t2];
  await ask(t1, "Bank A: какой месяц?");
  await ask(t2, "Bank B: какой месяц?");
  expect(sends).toHaveLength(0);
  expect(rt.store.require("s").tasks.tasks.filter((t) => t.wakeDelivery?.held)).toHaveLength(1);
  setBusy(false);
  await rt.drainOutbox("s");
  expect(sends).toHaveLength(1);
  expect(sends[0]).toContain("Bank A: какой месяц?");
  expect(sends[0]).toContain("Bank B: какой месяц?");
});

test("routine, routed and browser questions keep the old path", async () => {
  const { rt, sends, pushes, task, ask } = await setup();
  const r = task("t_qqqqq6", {
    routine: { id: "rt_aaaaaaaa", quiet: false },
  } as Partial<Task>);
  rt.store.require("s").tasks.tasks = [r];
  await ask(r, "Какой период?");
  expect(r.needsYou?.viaAgent).toBeUndefined();
  expect(sends).toHaveLength(0);
  expect(pushes).toEqual(["Какой период?"]);
  const agent = rt.store.require("s").agent;
  expect(
    waitingOnUser([r], rt.store.view("s"), { cursor: agent.readCursor, ahead: [] }),
  ).toHaveLength(1);
});

test("no front desk: the worker's question is shown as before", async () => {
  const { rt, sends, pushes, task, ask, questionCards } = await setup();
  rt.store.require("s").agent.frontDesk.threadId = null;
  const t = task("t_qqqqq7");
  rt.store.require("s").tasks.tasks = [t];
  await ask(t, "Какой банк?");
  expect(sends).toHaveLength(0);
  expect(questionCards()).toHaveLength(1);
  expect(pushes).toEqual(["Какой банк?"]);
});
