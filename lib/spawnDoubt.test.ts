// Dead ends of delivery around a front desk that is missing (principle 3: an
// answer, a pending state or a visible failure).
//
// A front-desk spawn whose outcome is unknown (a network error, a timeout, a
// 5xx) leaves the message "checking delivery…". It must not stay there: the
// thread is looked up by its ticket, and once the ticket is given up the
// message turns "failed" with Retry.
//
// A front desk whose thread goes away (archived, deleted) leaves messages that
// waited for it and messages held behind them: the first get Retry, the second
// go to a new front desk at once. A held wake cannot block them.

import { afterEach, expect, test } from "bun:test";
import { fakeRuntime } from "./fakes.ts";
import type { Runtime } from "./runtime.ts";
import type { Task, TaskEntry, UserEntry } from "./types.ts";

const live: Runtime[] = [];
afterEach(() => {
  for (const rt of live.splice(0)) rt.dispose();
});

const key = (n: number) => `ck_${String(n).padStart(16, "0")}`;

const textOf = (a: { input: Array<{ text: string; visibility?: string }> }) =>
  a.input
    .filter((i) => !i.visibility)
    .map((i) => i.text)
    .join("");

/**
 * An agent with no front desk yet (`desk: true` keeps thr_fd); `spawn` fails
 * with no HTTP status until told otherwise.
 */
async function setup(opts: { desk?: boolean } = {}) {
  const world = {
    spawnWorks: false,
    /** What a failing spawn throws. */
    spawnError: new Error("socket hang up") as Error,
    spawns: 0,
    /** The user's text each successful spawn carried. */
    spawned: [] as string[],
    /** Threads of this plugin that BB lists, with their plugin metadata. */
    own: [] as Array<{ threadId: string; metadata: Record<string, unknown> }>,
    status: "active",
  };
  const made = await fakeRuntime(
    {
      get: async ({ threadId }: { threadId: string }) => ({
        id: threadId,
        status: world.status,
        queuedMessageCount: 0,
        archivedAt: null,
        deletedAt: null,
      }),
      spawn: async (a: { input: Array<{ text: string; visibility?: string }> }) => {
        world.spawns += 1;
        if (!world.spawnWorks) throw world.spawnError;
        world.spawned.push(textOf(a));
        return { id: `thr_new${world.spawns}` };
      },
      // A message to the existing front desk waits in BB's queue.
      send: async () => ({ delivery: "queued", queuedMessage: { id: "qm_1" } }),
      list: async ({ archived, offset }: { archived: boolean; offset: number }) =>
        archived || offset > 0 ? [] : world.own.map((t) => ({ id: t.threadId })),
      experimental_listPluginMetadata: async () => ({ threads: world.own }),
      queuedMessages: { list: async () => [] },
    },
    {
      providers: {
        models: async () => ({ models: [], modelLoadError: null }),
        list: async () => [],
      },
    },
  );
  live.push(made.rt);
  // No timer fires inside a test: each check is called by hand.
  made.rt.spawnCheckMs = 3_600_000;
  const fd = made.store.require("s").agent.frontDesk;
  if (!opts.desk) fd.threadId = null;
  const say = (n: number) =>
    made.rt.chatSend("s", {
      clientKey: key(n),
      text: `m${n}`,
      attachments: [],
      replyTo: null,
      sender: { kind: "user" },
    });
  const check = () => made.store.run("s", () => made.rt.checkSpawn("s"));
  const user = (n: number) =>
    made.store
      .view("s")
      .find((e): e is UserEntry => e.kind === "user" && e.clientKey === key(n)) as UserEntry;
  return { ...made, world, fd, say, check, user };
}

test("no thread ever appears: the message turns failed with Retry, and Retry sends it", async () => {
  const { rt, world, fd, say, check, user } = await setup();
  await say(1);
  expect(user(1).delivery).toBe("uncertain");
  expect(fd.spawnTicket).not.toBeNull();

  // Inside the two minutes the outcome is still open: nothing is given up.
  await check();
  expect(user(1).delivery).toBe("uncertain");
  expect(fd.spawnTicket).not.toBeNull();

  // Two minutes on, the ticket is given up and the message can be retried.
  fd.spawnTicketAt = new Date(Date.now() - 121_000).toISOString();
  await check();
  expect(fd.spawnTicket).toBeNull();
  expect(user(1).delivery).toBe("failed");

  world.spawnWorks = true;
  await rt.retrySend("s", user(1).id);
  expect(world.spawns).toBe(2);
  expect(fd.threadId).toBe("thr_new2");
  expect(user(1).delivery).not.toBe("failed");
});

test("the thread appears by its ticket: it becomes the front desk, nothing is failed", async () => {
  const { world, fd, say, check, user } = await setup();
  await say(1);
  expect(user(1).delivery).toBe("uncertain");
  // The spawn did create the thread; only its answer was lost.
  world.own = [{ threadId: "thr_late", metadata: { ticket: fd.spawnTicket, role: "front-desk" } }];
  await check();
  expect(fd.threadId).toBe("thr_late");
  expect(fd.spawnTicket).toBeNull();
  // The thread is working: the message is tracked there, not failed.
  expect(user(1).delivery).toBe("uncertain");
});

test("a reconcile with no front desk and no ticket fails what waits for delivery", async () => {
  const { rt, store, fd, say, user } = await setup();
  await say(1);
  // As after a reload past the two minutes: the ticket is gone, the entry was left behind.
  fd.spawnTicket = null;
  fd.spawnTicketAt = null;
  const notes = await store.run("s", () => rt.reconcile("s", false));
  expect(user(1).delivery).toBe("failed");
  expect(notes).toContain("a message was not delivered; it can be retried");
});

test("a spawn the server refuses ends its turn: the message is failed, nothing stays current", async () => {
  const { world, fd, say, user } = await setup();
  world.spawnError = Object.assign(new Error("bad model"), { status: 400 });
  await say(1);
  expect(user(1).delivery).toBe("failed");
  expect(fd.spawnTicket).toBeNull();
  expect(fd.turnEntryId).toBeNull();
});

test("the front desk's thread goes away: what waited there gets Retry, what was held goes to a new one", async () => {
  const { rt, store, world, fd, say, user } = await setup({ desk: true });
  world.status = "idle";
  await say(1); // waits in the thread's queue
  await say(2); // held behind it
  expect([user(1).delivery, user(1).held ?? false]).toEqual(["queued", false]);
  expect([user(2).delivery, user(2).held ?? false]).toEqual(["queued", true]);

  world.spawnWorks = true;
  rt.onThreadGone({ id: "thr_fd" } as never);
  await store.run("s", async () => undefined);

  expect(user(1).delivery).toBe("failed");
  expect(world.spawned).toEqual(["m2"]);
  expect(fd.threadId).toBe("thr_new1");
  expect(fd.turnEntryId).toBe(user(2).id);
  expect(user(2).held ?? false).toBe(false);
});

test("an archived agent starts nothing when its front desk goes away", async () => {
  const { rt, store, world, fd, say, user } = await setup({ desk: true });
  world.status = "idle";
  await say(1);
  await say(2);
  world.spawnWorks = true;
  store.require("s").agent.archivedAt = new Date().toISOString();
  rt.onThreadGone({ id: "thr_fd" } as never);
  await store.run("s", async () => undefined);
  expect(world.spawns).toBe(0);
  expect(fd.threadId).toBeNull();
  expect(user(2).held).toBe(true);
});

test("a held wake with no front desk left does not keep the user's held message behind it", async () => {
  const { rt, store, world, fd, say, user } = await setup({ desk: true });
  world.status = "idle";
  await say(1);
  // A worker asked while the front desk was busy: its wake is held, older than m2.
  const task = {
    ref: "t_aaaaa1",
    revision: 1,
    title: "Work",
    state: "needs_you",
    threadId: "thr_w1",
    environmentId: "env_x",
    eventCursor: 0,
    wake: false,
    pick: null,
    brief: "b",
    kind: "scratch",
    createdAt: new Date().toISOString(),
    needsYou: { type: "question", text: "Какой банк?", viaAgent: true },
    result: { status: "question", text: "Какой банк?", turnId: "u1" },
    wakeDelivery: {
      key: "wake:t_aaaaa1:1",
      delivery: "pending",
      queuedMessageId: null,
      stateRange: null,
      historyFor: null,
      tasksHash: null,
      intentSeq: null,
      held: true,
      heldAt: new Date().toISOString(),
    },
  } as unknown as Task;
  store.require("s").tasks.tasks = [task];
  await new Promise((r) => setTimeout(r, 5));
  await say(2);
  const pushes: string[] = [];
  rt.notify = async (_slug, _task, text) => {
    pushes.push(text);
  };

  world.spawnWorks = true;
  rt.onThreadGone({ id: "thr_fd" } as never);
  await store.run("s", async () => undefined);

  expect(task.wakeDelivery?.delivery).toBe("failed");
  expect(task.wakeDelivery?.held).toBe(false);
  const shown = store
    .view("s")
    .filter((e): e is TaskEntry => e.kind === "task" && e.event === "needs_you" && !e.askedBy);
  expect(shown.map((e) => e.text)).toEqual(["Какой банк?"]);
  expect(pushes).toEqual(["Какой банк?"]);
  expect(world.spawned).toEqual(["m2"]);
  expect(fd.turnEntryId).toBe(user(2).id);
});

const question = (ref: string, wake: Record<string, unknown>) =>
  ({
    ref,
    revision: 1,
    title: "Work",
    state: "needs_you",
    threadId: `thr_${ref}`,
    environmentId: "env_x",
    eventCursor: 0,
    wake: false,
    pick: null,
    brief: "b",
    kind: "scratch",
    createdAt: new Date().toISOString(),
    needsYou: { type: "question", text: "Какой банк?", viaAgent: true, wakeKey: `wake:${ref}:1` },
    result: { status: "question", text: "Какой банк?", turnId: "u1" },
    wakeDelivery: {
      key: `wake:${ref}:1`,
      queuedMessageId: null,
      stateRange: null,
      historyFor: null,
      tasksHash: null,
      intentSeq: null,
      held: false,
      ...wake,
    },
  }) as unknown as Task;

const shownQuestions = (store: { view(slug: string): unknown[] }) =>
  (store.view("s") as TaskEntry[])
    .filter((e) => e.kind === "task" && e.event === "needs_you" && !e.askedBy)
    .map((e) => e.text);

for (const delivery of ["queued", "uncertain"] as const) {
  test(`a ${delivery} wake on its way to a front desk that goes away: its question is shown`, async () => {
    const { rt, store, fd } = await setup({ desk: true });
    const task = question("t_bbbbb1", { delivery, queuedMessageId: "qm_w" });
    store.require("s").tasks.tasks = [task];
    fd.turnEntryId = "wake:t_bbbbb1:1";
    const pushes: string[] = [];
    rt.notify = async (_slug, _task, text) => {
      pushes.push(text);
    };
    rt.onThreadGone({ id: "thr_fd" } as never);
    await store.run("s", async () => undefined);
    expect(task.wakeDelivery?.delivery).toBe("failed");
    expect(shownQuestions(store)).toEqual(["Какой банк?"]);
    expect(pushes).toEqual(["Какой банк?"]);
    expect(fd.turnEntryId).toBeNull();
  });
}

test("a second message while the spawn is in doubt waits; it goes to a new front desk once the first is given up", async () => {
  const { world, fd, say, check, user } = await setup();
  await say(1);
  await say(2);
  // One spawn, not two: the first may still have started.
  expect(world.spawns).toBe(1);
  expect([user(1).delivery, user(2).delivery, user(2).held]).toEqual(["uncertain", "queued", true]);

  world.spawnWorks = true;
  fd.spawnTicketAt = new Date(Date.now() - 121_000).toISOString();
  await check();
  expect(user(1).delivery).toBe("failed");
  expect(world.spawned).toEqual(["m2"]);
  expect(fd.threadId).toBe("thr_new2");
  expect(user(2).held ?? false).toBe(false);
});

test("a ticket that nothing settled cannot hold the outbox for good", async () => {
  const { world, fd, say } = await setup();
  await say(1);
  // As if the checks never ran: four minutes on, the ticket is still there.
  fd.spawnTicketAt = new Date(Date.now() - 240_000).toISOString();
  world.spawnWorks = true;
  await say(2);
  expect(world.spawned).toEqual(["m2"]);
});

test("a thread found late is read at once and what was held goes on", async () => {
  const { rt, world, fd, say, check, user } = await setup();
  await say(1);
  await say(2);
  const read: string[] = [];
  const processThread = rt.processThread.bind(rt);
  rt.processThread = async (slug: string, threadId: string) => {
    read.push(threadId);
    return processThread(slug, threadId);
  };
  world.own = [{ threadId: "thr_late", metadata: { ticket: fd.spawnTicket, role: "front-desk" } }];
  world.status = "idle";
  await check();
  expect(fd.threadId).toBe("thr_late");
  expect(read).toEqual(["thr_late"]);
  // The idle thread has no trace of m1: it gets Retry; m2 goes to that thread.
  expect(user(1).delivery).toBe("failed");
  expect(user(2).held ?? false).toBe(false);
  expect(world.spawns).toBe(1);
});

test("after a reload nothing is armed or written by the old instance", async () => {
  const { rt, store, fd, say, check, user } = await setup();
  await say(1);
  const timers = (rt as unknown as { spawnChecks: Map<string, unknown> }).spawnChecks;
  expect(timers.size).toBe(1);
  rt.dispose();
  expect(timers.size).toBe(0);
  fd.spawnTicketAt = new Date(Date.now() - 121_000).toISOString();
  await check();
  // Still as the old instance left it: the new one settles it at its start.
  expect(user(1).delivery).toBe("uncertain");
  expect(timers.size).toBe(0);
  expect(store.require("s").agent.frontDesk.spawnTicket).not.toBeNull();
});

test("a start-up reconcile keeps looking for a spawn that is still in doubt", async () => {
  const { rt, store, fd, say } = await setup();
  await say(1);
  const timers = (rt as unknown as { spawnChecks: Map<string, unknown> }).spawnChecks;
  for (const t of timers.values()) clearTimeout(t as ReturnType<typeof setTimeout>);
  timers.clear();
  await store.run("s", () => rt.reconcile("s", true));
  expect(fd.spawnTicket).not.toBeNull();
  expect(timers.size).toBe(1);
});

// The same for a worker: a spawn with no HTTP status leaves the task "starting".
// Only a plugin start settled it; until then it held a worker slot and Stop,
// Retry and Close refused it.
test("a task left starting by a spawn of unknown outcome is settled by the scheduled reconcile", async () => {
  const { rt, store, world } = await setup({ desk: true });
  world.status = "idle";
  const old = new Date(Date.now() - 10 * 60_000).toISOString();
  const task = {
    ref: "t_ccccc1",
    title: "Work",
    kind: "text",
    state: "starting",
    threadId: null,
    spawnTicket: "tk_1",
    spawnTicketAt: old,
    projectId: "proj_personal",
    environmentId: null,
    hostId: null,
    provider: "claude-code",
    model: "w",
    modelLabel: "w",
    reasoning: null,
    where: { mode: "scratch" },
    sources: [],
    attachments: [],
    authorised: [],
    wake: false,
    wakeDelivery: null,
    brief: "x",
    lastInstruction: null,
    revision: 1,
    eventCursor: 0,
    needsYou: null,
    result: null,
    stoppedByPlugin: false,
    createdAt: old,
    startedAt: old,
    finishedAt: null,
    closedAt: null,
  } as unknown as Task;
  store.require("s").tasks.tasks.push(task);
  expect(rt.liveCount("s")).toBe(1);
  // What the 10-minute schedule runs.
  await store.run("s", () => rt.reconcile("s", false));
  expect(task.state).toBe("failed");
  expect(task.spawnTicket).toBeNull();
  expect(rt.liveCount("s")).toBe(0);
  const card = store
    .view("s")
    .find((e): e is TaskEntry => e.kind === "task" && e.task === task.ref && e.event === "failed");
  expect(card?.text).toBe("could not start");
});

test("a task whose thread appears by its ticket is attached by the scheduled reconcile", async () => {
  const { rt, store, world } = await setup({ desk: true });
  world.status = "idle";
  const now = new Date().toISOString();
  const task = {
    ref: "t_ccccc2",
    title: "Work",
    kind: "text",
    state: "starting",
    threadId: null,
    spawnTicket: "tk_2",
    spawnTicketAt: now,
    projectId: "proj_personal",
    environmentId: null,
    hostId: null,
    provider: "claude-code",
    model: "w",
    modelLabel: "w",
    reasoning: null,
    where: { mode: "scratch" },
    sources: [],
    attachments: [],
    authorised: [],
    wake: false,
    wakeDelivery: null,
    brief: "x",
    lastInstruction: null,
    revision: 1,
    eventCursor: 0,
    needsYou: null,
    result: null,
    stoppedByPlugin: false,
    createdAt: now,
    startedAt: now,
    finishedAt: null,
    closedAt: null,
  } as unknown as Task;
  store.require("s").tasks.tasks.push(task);
  world.own = [{ threadId: "thr_w9", metadata: { ticket: "tk_2", role: "worker" } }];
  await store.run("s", () => rt.reconcile("s", false));
  expect(task.threadId).toBe("thr_w9");
  expect(task.spawnTicket).toBeNull();
});

test("a reload while the ticket lookup runs: the old instance changes nothing", async () => {
  const { rt, store, world, fd, say, check, user } = await setup();
  await say(1);
  const ticket = fd.spawnTicket;
  fd.spawnTicketAt = new Date(Date.now() - 121_000).toISOString();
  // The lookup is in flight when the plugin is reloaded.
  const list = (rt.sdk.threads as unknown as { list: (a: unknown) => Promise<unknown[]> }).list;
  (rt.sdk.threads as unknown as { list: unknown }).list = async (a: unknown) => {
    rt.dispose();
    return list(a);
  };
  world.own = [];
  await check();
  expect(fd.spawnTicket).toBe(ticket);
  expect(user(1).delivery).toBe("uncertain");
  expect(store.require("s").agent.frontDesk.threadId).toBeNull();
});

test("a held wake waits while the spawn is in doubt and is given up once it is", async () => {
  const { store, fd, say, check } = await setup();
  await say(1);
  const task = question("t_ddddd1", {
    delivery: "pending",
    held: true,
    heldAt: new Date().toISOString(),
  });
  delete (task.needsYou as { wakeKey?: string }).wakeKey;
  store.require("s").tasks.tasks = [task];
  await check();
  // Still in doubt: nothing is given up.
  expect(task.wakeDelivery?.held).toBe(true);
  expect(shownQuestions(store)).toEqual([]);
  fd.spawnTicketAt = new Date(Date.now() - 121_000).toISOString();
  await check();
  expect(task.wakeDelivery?.delivery).toBe("failed");
  expect(shownQuestions(store)).toEqual(["Какой банк?"]);
});
