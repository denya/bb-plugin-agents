// P0 (owner 02.12): the user's message to an agent never waits behind
// background work. A stranded row in BB's queue of an idle desk, a background
// desk turn that runs (or hangs on an approval), and a turn that went quiet
// must not keep the user's held messages in the outbox.

import { expect, test } from "bun:test";
import { markTainted } from "./ask.ts";
import { ask, undeliveredFor } from "./exchange.ts";
import { fakeRuntime, startTurn, userTurn } from "./fakes.ts";
import { USER_REFERENCE_HEADING, USER_SOURCE_HEADING } from "./handoffPhrases.ts";
import { A, B, CARD, handoffWorld, receive, work } from "./handoffWorld.ts";
import { Roles } from "./roles.ts";
import { DESK_QUIET_MS, Runtime, STRANDED_MS } from "./runtime.ts";
import { Store } from "./store.ts";
import { startTask } from "./tasks.ts";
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
      originPluginId: "agents",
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

const strandedKeyItem = (n: number) => ({
  type: "text",
  text: `<agents-key>${key(n)}</agents-key>`,
});

test.each(["user", "agent"] as const)(
  "a stranded Terra request from %s moves from Claude to Codex",
  async (kind) => {
    const row = {
      id: "qm_move",
      originPluginId: "agents",
      threadId: "thr_fd",
      model: "gpt-6.1-terra",
      updatedAt: Date.now() - STRANDED_MS - 1000,
      content: [strandedKeyItem(1)],
    };
    let rows = [row];
    let eventReadUnavailable = false;
    const nativeSends: string[] = [];
    const deletes: string[] = [];
    const spawns: Record<string, unknown>[] = [];
    const { rt, store, root } = await fakeRuntime({
      get: async ({ threadId }: { threadId: string }) => ({
        id: threadId,
        status: "idle",
        providerId: threadId === "thr_fd" ? "claude-code" : "codex",
        queuedMessageCount: rows.length,
      }),
      events: {
        list: async () => {
          if (eventReadUnavailable) throw new Error("event log temporarily unavailable");
          return [];
        },
      },
      queuedMessages: {
        list: async () => rows,
        delete: async ({ queuedMessageId }: { queuedMessageId: string }) => {
          deletes.push(queuedMessageId);
          rows = [];
          eventReadUnavailable = kind === "agent";
          return { ok: true };
        },
        send: async ({ queuedMessageId }: { queuedMessageId: string }) => {
          nativeSends.push(queuedMessageId);
        },
      },
      spawn: async (input: Record<string, unknown>) => {
        spawns.push(input);
        return { id: "thr_new", providerId: "codex" };
      },
    });
    const sender: UserEntry["sender"] =
      kind === "user"
        ? { kind }
        : {
            kind,
            slug: "other",
            exchange: { id: "x_aaaaaa", asker: "other", depth: 1, chain: ["other"] },
          };
    const entry = await store.append("s", {
      kind: "user",
      sender,
      text: "Original forwarded request",
      clientKey: key(1),
      attachments: [],
      replyTo: null,
      delivery: "queued",
      queuedMessageId: row.id,
      messageSequence: null,
      intentSeq: 0,
      stateRange: null,
      historyFor: null,
      tasksHash: null,
    });
    if (kind === "user") {
      const member = await store.append("s", {
        kind: "user",
        sender,
        text: "Second part",
        clientKey: key(2),
        attachments: [
          {
            handle: "af_test",
            name: "second.txt",
            path: "/tmp/second.txt",
            type: "localFile",
            mimeType: "text/plain",
            sourceProjectId: "proj_personal",
          },
        ],
        replyTo: null,
        delivery: "queued",
        queuedMessageId: row.id,
        messageSequence: null,
        intentSeq: 0,
        stateRange: null,
        historyFor: null,
        tasksHash: null,
      });
      await store.patch("s", entry?.id ?? "", { turnWith: [member?.id] });
      row.content.push(strandedKeyItem(2));
    }
    rt.settings = { ...rt.settings, frontDeskProvider: "codex", frontDeskModel: "gpt-6.1-terra" };
    await store.run("s", async () => {
      await rt.drainOutbox("s", false);
      rt.timers.clear("stranded", "s");
    });
    let running = rt;
    if (kind === "agent") {
      expect(store.entry("s", entry?.id ?? "")).toMatchObject({ strandedRowId: row.id, sender });
      rt.dispose();
      eventReadUnavailable = false;
      const reloaded = new Store(root);
      await reloaded.loadAll();
      const record = reloaded.require("s");
      const roles = new Roles();
      roles.addAgent(record.agent, record.tasks.tasks);
      running = new Runtime(rt.bb, reloaded, roles, rt.settings);
      running.personalProjectId = rt.personalProjectId;
      running.primaryHostId = rt.primaryHostId;
      await reloaded.run("s", () => running.drainOutbox("s", false));
    }
    const current = running.store;
    expect(current.entry("s", entry?.id ?? "")).toMatchObject({ held: true, sender });
    running.onQueueEvent("cancelled", row as never);
    await current.run("s", () => running.drainOutbox("s", false));
    await current.run("s", () => running.drainOutbox("s", false));
    expect(nativeSends).toEqual([]);
    expect(deletes).toEqual([row.id]);
    expect(spawns).toHaveLength(1);
    expect(spawns[0]).toMatchObject({ providerId: "codex", model: "gpt-6.1-terra" });
    const input = JSON.stringify(spawns[0]?.input);
    expect(input).toContain(key(1));
    expect(input).toContain("Original forwarded request");
    if (kind === "user") {
      expect(input).toContain(key(2));
      expect(input).toContain("second.txt");
    }
    expect(current.require("s").agent.retiredDesks).toEqual(["thr_fd"]);
    running.dispose();
  },
);

test("a queued request already accepted by BB is never delivered again after an uncertain cancellation", async () => {
  const row = {
    id: "qm_race",
    originPluginId: "agents",
    threadId: "thr_fd",
    model: "gpt-6.1-terra",
    updatedAt: Date.now() - STRANDED_MS - 1000,
    content: [strandedKeyItem(1)],
  };
  let queued = true;
  const { rt, store } = await fakeRuntime({
    get: async () => ({ id: "thr_fd", status: "idle", queuedMessageCount: Number(queued) }),
    events: {
      list: async () =>
        queued
          ? []
          : [
              {
                type: "client/turn/requested",
                seq: 8,
                data: { originPluginId: "agents", input: row.content },
              },
            ],
    },
    queuedMessages: {
      list: async () => (queued ? [row] : []),
      delete: async () => {
        queued = false;
        throw new Error("transport failed after BB accepted the original input");
      },
      send: async () => {
        throw new Error("must not send");
      },
    },
  });
  const entry = await store.append("s", {
    kind: "user",
    sender: { kind: "user" },
    text: "Old request",
    clientKey: key(1),
    attachments: [],
    replyTo: null,
    delivery: "queued",
    queuedMessageId: row.id,
    messageSequence: null,
    intentSeq: 0,
    stateRange: null,
    historyFor: null,
    tasksHash: null,
  });
  rt.settings = { ...rt.settings, frontDeskProvider: "codex", frontDeskModel: "gpt-6.1-terra" };
  await store.run("s", () => rt.drainOutbox("s", false));
  expect(store.entry("s", entry?.id ?? "")).toMatchObject({ strandedRowId: row.id });
  await store.run("s", () => rt.drainOutbox("s", false));
  expect(store.entry("s", entry?.id ?? "")).toMatchObject({
    strandedRowId: null,
    delivery: "sent",
    messageSequence: 8,
    held: false,
  });
  expect(store.require("s").agent.frontDesk.threadId).toBe("thr_fd");
  rt.dispose();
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
  const { MAX_QUEUED } = await import("./tasks.ts");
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

test("a queued start is a repeat by its message and exact text, not by an edited brief (AGT-644)", async () => {
  const { rt, store } = await fakeRuntime(
    {},
    {
      providers: {
        models: async () => ({ models: [], modelLoadError: null }),
        list: async () => [],
      },
    },
  );
  rt.settings = { ...rt.settings, maxWorkers: 0 };
  const start = (brief: string, over = {}) =>
    startTask(rt, "s", {
      title: "Audit",
      brief,
      where: { mode: "scratch" },
      kind: "text",
      ...over,
    });
  // Two texts that differ only in the folder they name are two works.
  const one = await start("Compare ./work-first/ with the plan.");
  const two = await start("Compare ./work-second/ with the plan.");
  expect(two.ref).not.toBe(one.ref);
  expect((await start("Compare ./work-second/ with the plan.")).ref).toBe(two.ref);
  // Two messages of the user in the same words are two dispatches; one of them twice is one.
  const say = async (n: number) => {
    const entry = await store.append("s", {
      kind: "user",
      text: "Once more.",
      clientKey: key(n),
      sender: { kind: "user" },
      replyTo: null,
      attachments: [],
      delivery: "sent",
      queuedMessageId: null,
      messageSequence: n,
      intentSeq: null,
      stateRange: null,
      historyFor: null,
      tasksHash: null,
    });
    if (!entry) throw new Error("append failed");
    startTurn(store.require("s").agent.frontDesk, entry.id);
  };
  const waits = { after: one.ref };
  await say(1);
  const first = await start("Check it.", waits);
  expect((await start("Check it.", waits)).ref).toBe(first.ref);
  await say(2);
  expect((await start("Check it.", waits)).ref).not.toBe(first.ref);
});

test("a queued start is a repeat only when nothing that changes the work differs (AGT-644)", async () => {
  const { rt, store, comments } = await handoffWorld();
  store.require(A).agent.frontDesk.turnEntryId = "wake:t_x:1";
  const start = (over: object = {}) => startTask(rt, A, { ...work, brief: "Check it.", ...over });
  const task = (ref: string) => store.task(A, ref) as Task;
  for (const [over, base] of [
    [{ matter: "East" }, { matter: "West" }],
    [{ matter: "East" }, {}],
    [{ chain: true }, {}],
    [{ why: "East only." }, { why: "West only." }],
    [{ wake: true }, {}],
    [{ verify: true }, {}],
    [{ strictModel: true }, {}],
    [{ separate: true }, {}],
  ]) {
    store.require(A).tasks.tasks = [];
    const one = await start(base);
    const two = await start(over);
    expect([over, two.ref === one.ref]).toEqual([over, false]);
    // Each again is the same work.
    expect([over, (await start(over)).ref]).toEqual([over, two.ref]);
    if (over?.why) expect(task(two.ref).brief).toContain("East only");
    if (over?.matter) expect(task(two.ref).matter?.title).toBe("East");
  }
  // The same item the check read another way is another right.
  store.require(A).tasks.tasks = [];
  const item = { authorised: ["file the form"] };
  const clear = await start(item);
  const checker = rt.banChecker;
  rt.banChecker = async () => ({ failure: "down", model: "test", ms: 1 }) as never;
  const unchecked = await start(item);
  rt.banChecker = checker;
  expect(unchecked.ref).not.toBe(clear.ref);
  expect((await start(item)).ref).toBe(clear.ref);
  // A repeat on a card leaves no second REQUEST.
  const carded = await start({ card: CARD });
  expect((await start({ card: CARD })).ref).toBe(carded.ref);
  expect(comments).toHaveLength(1);
  // Blank text is one instruction, however it is typed (the first work holds the start back).
  const words = await userTurn(store, A, "Check the list.");
  const blank = await start({ brief: "", after: clear.ref });
  expect((await start({ brief: " \n ", after: clear.ref })).ref).toBe(blank.ref);
  // Queued by an older version: no guess and no double; another message is not held up by it.
  delete task(blank.ref).dispatch;
  const count = store.require(A).tasks.tasks.length;
  await expect(start({ brief: "", after: clear.ref })).rejects.toThrow(blank.ref);
  expect(store.require(A).tasks.tasks).toHaveLength(count);
  expect(task(blank.ref).turn).toBe(words);
  await userTurn(store, A, "Check the list.");
  expect((await start({ brief: "", after: clear.ref })).ref).not.toBe(blank.ref);
});

test("any argument counts in what a queued start is, one the plugin does not name too (AGT-644)", async () => {
  const { rt, store } = await handoffWorld();
  store.require(A).agent.frontDesk.turnEntryId = "wake:t_x:1";
  const start = (over: object = {}) => startTask(rt, A, { ...work, brief: "Check it.", ...over });
  const { ref } = await start();
  const later = await start({ addedLater: { b: 1, a: [2] } });
  expect(later.ref).not.toBe(ref);
  expect((await start({ addedLater: { a: [2], b: 1 } })).ref).toBe(later.ref);
  expect((await start({ addedLater: undefined })).ref).toBe(ref);
});

test("two broader checks of different answers are two works; a bad answer link is refused (AGT-644)", async () => {
  const { rt, store } = await handoffWorld();
  await userTurn(store, A, "Check both lists.");
  const start = (over: object = {}) => startTask(rt, A, { ...work, brief: "Check it.", ...over });
  const parent = async (title: string) => (await start({ title, independentAnswer: true })).ref;
  const [one, two] = [await parent("First list"), await parent("Second list")];
  const wide = { title: "Broader check", after: one, coversAnswer: true };
  const refs = [
    (await start({ ...wide, answerOf: one })).ref,
    (await start({ ...wide, answerOf: two })).ref,
  ];
  expect(refs.map((r) => store.task(A, r)?.answer?.covers)).toEqual([one, two]);
  expect(refs.map((r) => store.task(A, r)?.state)).toEqual(["queued", "queued"]);
  // Each again is the same work, an independent one too.
  expect((await start({ ...wide, answerOf: two })).ref).toBe(refs[1] as string);
  const { tasks } = store.require(A);
  tasks.tasks = tasks.tasks.filter((t) => t.ref !== refs[0]);
  const apart = { ...wide, coversAnswer: undefined, independentAnswer: true };
  expect((await start(apart)).ref).toBe((await start(apart)).ref);
  const count = store.require(A).tasks.tasks.length;
  await expect(start({ ...wide, answerOf: "t_none00" })).rejects.toThrow("answerOf");
  expect(store.require(A).tasks.tasks).toHaveLength(count);
});

test("a start repeated after the turn read outside text is other work, with no approval (AGT-644)", async () => {
  const w = await handoffWorld();
  const { rt, store } = w;
  await userTurn(store, A, "Send the list.");
  await ask(rt, A, { agent: B, request: "Take the list." });
  receive(w);
  const clean = await startTask(rt, B, work);
  expect((await startTask(rt, B, work)).ref).toBe(clean.ref);
  markTainted(rt, B);
  const tainted = await startTask(rt, B, work);
  expect(tainted.ref).not.toBe(clean.ref);
  expect(store.task(B, clean.ref)?.startTainted).toBeUndefined();
  expect(store.task(B, clean.ref)?.brief).toContain(USER_SOURCE_HEADING);
  expect(store.task(B, tainted.ref)?.startTainted).toBe(true);
  expect(store.task(B, tainted.ref)?.brief).toContain(USER_REFERENCE_HEADING);
  expect(store.task(B, tainted.ref)?.brief).not.toContain(USER_SOURCE_HEADING);
});

// AGT-376 (3a): the user's own message is never turned away by the queue's length.
test("a start from the user's own turn passes a full queue", async () => {
  const { MAX_QUEUED } = await import("./tasks.ts");
  const { rt } = await fakeRuntime(
    {},
    {
      providers: {
        models: async () => ({ models: [], modelLoadError: null }),
        list: async () => [],
      },
    },
  );
  rt.settings = { ...rt.settings, maxWorkers: 0 };
  const where = { mode: "scratch" as const };
  const kind = "text" as const;
  for (let i = 0; i < MAX_QUEUED; i++)
    await startTask(rt, "s", { title: `Other ${i}`, brief: "x", where, kind });
  const entry = await rt.store.append("s", {
    kind: "user",
    text: "And check the invoice.",
    clientKey: "vm_ccccccccccccc376",
    sender: { kind: "user" },
    replyTo: null,
    attachments: [],
    delivery: "sent",
    queuedMessageId: null,
    messageSequence: 1,
    intentSeq: null,
    stateRange: null,
    historyFor: null,
    tasksHash: null,
  });
  if (!entry) throw new Error("append failed");
  startTurn(rt.store.require("s").agent.frontDesk, entry.id);
  const out = await startTask(rt, "s", { title: "Invoice", brief: "Check it.", where, kind });
  expect(["queued", "starting"]).toContain(out.state);
  expect(rt.store.require("s").tasks.tasks.length).toBe(MAX_QUEUED + 1);
});

// AGT-297: a row the plugin did not write (typed straight into the desk thread in
// BB) is the user's own: it is sent, never dropped. A row with no time waits.
test("a stranded unknown row is sent, a stranded wake is dropped, a row with no time waits", async () => {
  const old = Date.now() - STRANDED_MS - 1000;
  let rows: Array<Record<string, unknown> & { id: string }> = [
    {
      id: "qm_wake",
      originPluginId: "agents",
      threadId: "thr_fd",
      content: [{ type: "text", text: "<agents-key>wake:t_aaaaa1:1</agents-key>" }],
      updatedAt: old,
    },
    {
      id: "qm_typed",
      originPluginId: null,
      threadId: "thr_fd",
      content: [{ type: "text", text: "ты тут? <agents-key>wake:t_aaaaa1:1</agents-key>" }],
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
