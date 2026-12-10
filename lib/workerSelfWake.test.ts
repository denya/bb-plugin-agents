// AGT-503: a finished worker that the provider wakes on its own (its
// background task ended) gives no second result; real new input still reopens
// it, and a wake after a turn without STATUS still brings the real result.

import { expect, test } from "bun:test";
import { fakeRuntime } from "./fakes.ts";
import type { Runtime } from "./runtime.ts";
import type { Task, TaskEntry } from "./types.ts";

type ThreadDto = Parameters<Runtime["onThreadActive"]>[0];

interface Row {
  seq: number;
  type: string;
  scope: { kind: string; turnId?: string };
  data: Record<string, unknown>;
}

const REF = "t_selfwk";
const THREAD = `thr_${REF}`;

async function setup() {
  const rows: Row[] = [];
  const stops: string[] = [];
  const { rt, store } = await fakeRuntime({
    stop: async (a: Record<string, unknown>) => {
      stops.push(String(a.threadId));
      return {};
    },
    get: async (a: Record<string, unknown>) => ({
      id: a.threadId,
      environmentId: null,
      status: "idle",
    }),
    storageLocation: async () => ({ storageRootPath: "/nowhere" }),
    send: async () => ({ delivery: "sent", messageSequence: 1 }),
    events: {
      list: async (a: Record<string, unknown>) =>
        a.threadId === THREAD ? rows.filter((r) => r.seq > Number(a.afterSeq ?? 0)) : [],
    },
    interactions: { list: async () => [] },
    queuedMessages: { list: async () => [], delete: async () => ({}) },
  });
  rt.notify = async () => {};
  const task = {
    ref: REF,
    revision: 1,
    title: "Усыпить agentbox",
    state: "running",
    threadId: THREAD,
    environmentId: "env_x",
    eventCursor: 0,
    wake: false,
    pick: null,
    brief: "Усыпи agentbox",
    kind: "scratch",
    createdAt: new Date().toISOString(),
  } as unknown as Task;
  rt.store.require("s").tasks.tasks = [task];
  rt.roles.set(THREAD, { slug: "s", role: "worker", ref: REF });
  const request = () =>
    rows.push({
      seq: rows.length + 1,
      type: "client/turn/requested",
      scope: { kind: "thread" },
      data: { originPluginId: "agents", target: { kind: "new-turn" }, input: [] },
    });
  const turn = (id: string, text: string) => {
    const s = rows.length;
    rows.push(
      { seq: s + 1, type: "turn/started", scope: { kind: "turn", turnId: id }, data: {} },
      {
        seq: s + 2,
        type: "item/completed",
        scope: { kind: "turn", turnId: id },
        data: { item: { type: "agentMessage", text } },
      },
      {
        seq: s + 3,
        type: "turn/completed",
        scope: { kind: "turn", turnId: id },
        data: { status: "completed" },
      },
    );
  };
  const active = async () => {
    rt.onThreadActive({ id: THREAD } as ThreadDto);
    await store.run("s", async () => {});
    await store.run("s", async () => {});
  };
  const bg = (id: string, what: "started" | "completed") =>
    rows.push({
      seq: rows.length + 1,
      type: what === "started" ? "item/started" : "item/backgroundTask/completed",
      scope: { kind: "turn", turnId: "t0" },
      data: { item: { type: "backgroundTask", id } },
    });
  const started = (id: string) =>
    rows.push({
      seq: rows.length + 1,
      type: "turn/started",
      scope: { kind: "turn", turnId: id },
      data: {},
    });
  const results = () =>
    rt.store
      .view("s")
      .filter((e): e is TaskEntry => e.kind === "task" && e.event === "result" && e.task === REF);
  return { rt, task, request, turn, active, results, stops, started, bg };
}

test("a self-wake after the result is stopped: no new revision, no second result", async () => {
  const { rt, task, request, turn, active, results, stops, started } = await setup();
  request();
  turn("t1", "STATUS: done\nagentbox усыплён.");
  await rt.processThread("s", THREAD);
  expect(task.state).toBe("done");
  expect(results()).toHaveLength(1);
  // A plain result, no background task: the thread is not stopped.
  expect(stops).toHaveLength(0);

  // The provider wakes the thread for its background task: no request.
  // The turn is stopped at once, so it burns no more tokens.
  started("t2");
  await active();
  expect(stops).toEqual([THREAD]);
  expect(task.state).toBe("done");
  expect(task.revision).toBe(1);
  // A wake whose turn the stop missed still adds no second result.
  turn("t3", "STATUS: done\nagentbox усыплён, проверено.");
  await rt.processThread("s", THREAD);
  expect(task.state).toBe("done");
  expect(task.revision).toBe(1);
  expect(results()).toHaveLength(1);

  // A result after a background task ran: the thread is stopped at once,
  // before the provider wakes the model again for that task.
  const c = await setup();
  c.request();
  c.bg("bt1", "started");
  c.bg("bt1", "completed");
  c.turn("w1", "STATUS: done\nagentbox усыплён.");
  await c.rt.processThread("s", THREAD);
  expect(c.task.state).toBe("done");
  expect(c.stops).toEqual([THREAD]);

  // Read in one batch with the result, the self-wake turn is skipped too.
  const b = await setup();
  const { request: req2, turn: turn2 } = b;
  req2();
  turn2("u1", "Проверка через минуту ещё идёт.");
  turn2("u2", "STATUS: done\nagentbox усыплён.");
  turn2("u3", "STATUS: done\nagentbox усыплён, ещё раз.");
  await b.rt.processThread("s", THREAD);
  expect(b.task.state).toBe("done");
  expect(b.results()).toHaveLength(1);
  // AGT-501: the self-wake's restatement updates the one result shown.
  expect(b.results()[0]?.text).toBe("agentbox усыплён, ещё раз.");
});

test("a real follow-up reopens the work; a wake after a turn without STATUS posts the result", async () => {
  const { rt, task, request, turn, active, results, stops } = await setup();
  request();
  turn("t1", "STATUS: done\nagentbox усыплён.");
  await rt.processThread("s", THREAD);
  expect(results()).toHaveLength(1);

  request();
  await active();
  expect(stops).toHaveLength(0);
  expect(task.state).toBe("running");
  expect(task.revision).toBe(2);
  turn("t2", "STATUS: done\nagentbox снова запущен.");
  await rt.processThread("s", THREAD);
  expect(task.state).toBe("done");
  expect(results()).toHaveLength(2);

  // A wake after a turn without STATUS still brings the real result.
  const {
    rt: rt2,
    task: t2,
    request: req2,
    turn: turn2,
    active: active2,
    results: res2,
  } = await setup();
  req2();
  turn2("v1", "Проверка через минуту ещё идёт.");
  await rt2.processThread("s", THREAD);
  expect(t2.state).toBe("review");
  // The background task ends: the provider wakes the thread, no request.
  await active2();
  expect(t2.state).toBe("running");
  turn2("v2", "STATUS: done\nagentbox усыплён.");
  await rt2.processThread("s", THREAD);
  expect(t2.state).toBe("done");
  expect(res2()).toHaveLength(1);
});
