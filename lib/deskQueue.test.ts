// P0 (owner 02.12): the user's message to an agent never waits behind
// background work. A stranded row in BB's queue of an idle desk, a background
// desk turn that runs (or hangs on an approval), and a turn that went quiet
// must not keep the user's held messages in the outbox.
import { expect, test } from "bun:test";
import { undeliveredFor } from "./exchange.ts";
import { fakeRuntime, startTurn } from "./fakes.ts";
import { DESK_QUIET_MS, STRANDED_MS } from "./runtime.ts";
import type { Task, UserEntry } from "./types.ts";

const key = (n: number) => `ck_${String(n).padStart(16, "0")}`;
const textOf = (args: { input: Array<{ text: string; visibility?: string }> }) =>
  args.input
    .filter((i) => !i.visibility)
    .map((i) => i.text)
    .join("");

function wakeTask(ref: string, delivery: "queued" | "pending", held: boolean, qid: string | null) {
  return {
    ref,
    revision: 1,
    title: `Work ${ref}`,
    state: "done",
    threadId: null,
    environmentId: "env_x",
    eventCursor: 0,
    wake: false,
    pick: null,
    brief: "b",
    kind: "scratch",
    createdAt: new Date().toISOString(),
    needsYou: null,
    result: { status: "done", text: "ok", turnId: "u1" },
    wakeDelivery: {
      key: `wake:${ref}:1`,
      delivery,
      queuedMessageId: qid,
      stateRange: null,
      historyFor: null,
      tasksHash: null,
      intentSeq: null,
      held,
      ...(held ? { heldAt: new Date(Date.now() - 60_000).toISOString() } : {}),
    },
  } as unknown as Task;
}

test("a stranded wake row on an idle desk is dropped and the user's message goes", async () => {
  let rows = [
    {
      id: "qm_wake",
      threadId: "thr_fd",
      content: [{ type: "text", text: "<agents-key>wake:t_aaaaa1:1</agents-key>" }],
      updatedAt: Date.now() - STRANDED_MS - 1000,
    },
  ];
  const sent: string[] = [];
  const deleted: string[] = [];
  const { rt, store } = await fakeRuntime({
    get: async () => ({ id: "thr_fd", status: "idle", queuedMessageCount: rows.length }),
    send: async (args: { input: Array<{ text: string; visibility?: string }> }) => {
      sent.push(textOf(args));
      return { ok: true, delivery: "sent", messageSequence: sent.length };
    },
    queuedMessages: {
      list: async () => rows,
      delete: async (a: { queuedMessageId: string }) => {
        deleted.push(a.queuedMessageId);
        rows = rows.filter((r) => r.id !== a.queuedMessageId);
      },
    },
    interactions: { list: async () => [] },
  });
  const task = wakeTask("t_aaaaa1", "queued", false, "qm_wake");
  store.require("s").tasks.tasks = [task];
  startTurn(store.require("s").agent.frontDesk, "wake:t_aaaaa1:1");

  await rt.chatSend("s", {
    clientKey: key(1),
    text: "hello?",
    attachments: [],
    replyTo: null,
    sender: { kind: "user" },
  });
  expect(deleted).toEqual(["qm_wake"]);
  expect(sent).toEqual(["hello?"]);
  expect(task.wakeDelivery?.delivery).toBe("failed");
});

test("a young row in BB's queue is not judged stranded yet", async () => {
  const sent: string[] = [];
  const deleted: string[] = [];
  const { rt, store } = await fakeRuntime({
    get: async () => ({ id: "thr_fd", status: "idle", queuedMessageCount: 1 }),
    send: async (args: { input: Array<{ text: string; visibility?: string }> }) => {
      sent.push(textOf(args));
      return { ok: true, delivery: "sent", messageSequence: 1 };
    },
    queuedMessages: {
      list: async () => [{ id: "qm_x", threadId: "thr_fd", content: [], updatedAt: Date.now() }],
      delete: async (a: { queuedMessageId: string }) => deleted.push(a.queuedMessageId),
    },
  });
  await rt.chatSend("s", {
    clientKey: key(1),
    text: "m1",
    attachments: [],
    replyTo: null,
    sender: { kind: "user" },
  });
  expect(sent).toEqual([]);
  expect(deleted).toEqual([]);
  const m = store.view("s").find((e): e is UserEntry => e.kind === "user");
  expect(m?.held).toBe(true);
});

// AGT-295 §3.11: never a stop (a running push or release step would die); a
// steer asks the background turn to end, and the user's message goes next.
test("the user's message steers a background desk turn to end and goes before held wakes", async () => {
  let status = "active";
  const sent: string[] = [];
  const stops: string[] = [];
  const { rt, store } = await fakeRuntime({
    get: async () => ({ id: "thr_fd", status, queuedMessageCount: 0 }),
    send: async (args: { input: Array<{ text: string; visibility?: string }> }) => {
      sent.push(textOf(args));
      status = "active";
      return { ok: true, delivery: "sent", messageSequence: sent.length };
    },
    stop: async (a: { threadId: string }) => {
      stops.push(a.threadId);
    },
    queuedMessages: { list: async () => [] },
    interactions: { list: async () => [] },
  });
  // A wake turn runs; another wake is held, older than the user's message.
  const held = wakeTask("t_bbbbb1", "pending", true, null);
  store.require("s").tasks.tasks = [held];
  startTurn(store.require("s").agent.frontDesk, "wake:t_ccccc1:1");

  await rt.chatSend("s", {
    clientKey: key(1),
    text: "Ау",
    attachments: [],
    replyTo: null,
    sender: { kind: "user" },
  });
  expect(stops).toEqual([]);
  expect(sent).toHaveLength(1);
  expect(sent[0]).toContain("The user just wrote to you. Finish the current step");

  // The turn ends: the desk settles and the user's message goes first.
  status = "idle";
  rt.onThreadSettled({ id: "thr_fd" } as never);
  await store.run("s", async () => undefined);
  expect(sent.slice(1)).toEqual(["Ау"]);
  expect(held.wakeDelivery?.held).toBe(true);
});

test("the user's own running turn is not stopped by their next message", async () => {
  let status = "idle";
  const stops: string[] = [];
  const { rt } = await fakeRuntime({
    get: async () => ({ id: "thr_fd", status, queuedMessageCount: 0 }),
    send: async () => {
      status = "active";
      return { ok: true, delivery: "sent", messageSequence: 1 };
    },
    stop: async (a: { threadId: string }) => {
      stops.push(a.threadId);
    },
  });
  const say = (n: number) =>
    rt.chatSend("s", {
      clientKey: key(n),
      text: `m${n}`,
      attachments: [],
      replyTo: null,
      sender: { kind: "user" },
    });
  await say(1);
  await say(2);
  expect(stops).toEqual([]);
});

test("a background desk turn quiet past the limit is stopped by the reconcile", async () => {
  const stops: string[] = [];
  const quietSince = Date.now() - DESK_QUIET_MS - 60_000;
  const { rt, store } = await fakeRuntime({
    get: async () => ({ id: "thr_fd", status: "active", queuedMessageCount: 0 }),
    stop: async (a: { threadId: string }) => {
      stops.push(a.threadId);
    },
    events: { list: async () => [{ seq: 1, type: "item/started", createdAt: quietSince }] },
    queuedMessages: { list: async () => [] },
    interactions: { list: async () => [] },
  });
  startTurn(store.require("s").agent.frontDesk, "wake:t_ddddd1:1");
  await store.run("s", () => rt.reconcile("s", false));
  expect(stops).toEqual(["thr_fd"]);
});

test("a reminder is not added while the request still waits undelivered", async () => {
  const { rt, store } = await fakeRuntime({});
  await store.append("s", {
    kind: "user",
    text: "please check",
    clientKey: key(1),
    sender: {
      kind: "agent",
      slug: "other",
      exchange: { id: "x_aaaaa1", asker: "other", depth: 1, chain: ["other", "s"] },
    },
    replyTo: null,
    attachments: [],
    delivery: "queued",
    held: true,
    queuedMessageId: null,
    messageSequence: null,
    intentSeq: null,
    stateRange: null,
    historyFor: null,
    tasksHash: null,
  } as never);
  expect(undeliveredFor(rt, "s", "x_aaaaa1")).toBe(true);
  expect(undeliveredFor(rt, "s", "x_bbbbb1")).toBe(false);
});

test("the same work is not queued twice, and the queue holds at most MAX_QUEUED", async () => {
  const { startTask, MAX_QUEUED } = await import("./tasks.ts");
  const { rt } = await fakeRuntime(
    {},
    {
      providers: {
        models: async () => ({ models: [], modelLoadError: null }),
        list: async () => [],
      },
    },
  );
  rt.settings = { ...rt.settings, maxWorkers: 0 }; // everything waits in the queue
  const where = { mode: "scratch" as const };
  const kind = "text" as const;
  const a = await startTask(rt, "s", { title: "Audit", brief: "Check it.", where, kind });
  const b = await startTask(rt, "s", { title: "Audit", brief: "Check it.", where, kind });
  expect(b.ref).toBe(a.ref);
  for (let i = 1; i < MAX_QUEUED; i++)
    await startTask(rt, "s", { title: `Other ${i}`, brief: "x", where, kind });
  await expect(startTask(rt, "s", { title: "One more", brief: "x", where, kind })).rejects.toThrow(
    "already wait",
  );
  expect(rt.store.require("s").tasks.tasks.filter((t) => t.state === "queued").length).toBe(
    MAX_QUEUED,
  );
});

// AGT-297: a row the plugin did not write (typed straight into the desk thread in
// BB) is the user's own: it is sent, never dropped. A row with no time waits.
test("a stranded unknown row is sent, a stranded wake is dropped, a row with no time waits", async () => {
  const old = Date.now() - STRANDED_MS - 1000;
  let rows: Array<Record<string, unknown> & { id: string }> = [
    {
      id: "qm_wake",
      threadId: "thr_fd",
      content: [{ type: "text", text: "<agents-key>wake:t_aaaaa1:1</agents-key>" }],
      updatedAt: old,
    },
    {
      id: "qm_typed",
      threadId: "thr_fd",
      content: [{ type: "text", text: "ты тут?" }],
      updatedAt: old,
    },
    { id: "qm_notime", threadId: "thr_fd", content: [{ type: "text", text: "x" }] },
  ];
  const deleted: string[] = [];
  const sentRows: string[] = [];
  const { rt, store } = await fakeRuntime({
    get: async () => ({ id: "thr_fd", status: "idle", queuedMessageCount: rows.length }),
    send: async () => ({ ok: true, delivery: "sent", messageSequence: 1 }),
    queuedMessages: {
      list: async () => rows,
      delete: async (a: { queuedMessageId: string }) => {
        deleted.push(a.queuedMessageId);
        rows = rows.filter((r) => r.id !== a.queuedMessageId);
      },
      send: async (a: { queuedMessageId: string }) => {
        sentRows.push(a.queuedMessageId);
      },
    },
    interactions: { list: async () => [] },
  });
  store.require("s").tasks.tasks = [wakeTask("t_aaaaa1", "queued", false, "qm_wake")];
  await rt.chatSend("s", {
    clientKey: key(1),
    text: "m1",
    attachments: [],
    replyTo: null,
    sender: { kind: "user" },
  });
  expect(deleted).toEqual(["qm_wake"]);
  expect(sentRows).toEqual(["qm_typed"]);
  expect(deleted).not.toContain("qm_typed");
  expect(deleted).not.toContain("qm_notime");
  expect(sentRows).not.toContain("qm_notime");
});
