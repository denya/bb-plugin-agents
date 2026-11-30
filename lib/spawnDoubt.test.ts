// A front-desk spawn whose outcome is unknown (a network error, a timeout, a
// 5xx) leaves the message "checking delivery…". It must not stay there: the
// thread is looked up by its ticket, and once the ticket is given up the
// message turns "failed" with Retry (principle 3: a visible failure).

import { afterEach, expect, test } from "bun:test";
import { fakeRuntime } from "./fakes.ts";
import type { Runtime } from "./runtime.ts";
import type { UserEntry } from "./types.ts";

const live: Runtime[] = [];
afterEach(() => {
  for (const rt of live.splice(0)) rt.dispose();
});

const key = (n: number) => `ck_${String(n).padStart(16, "0")}`;

/** An agent with no front desk yet; `spawn` fails with no HTTP status until told otherwise. */
async function setup() {
  const world = {
    spawnWorks: false,
    spawns: 0,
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
      spawn: async () => {
        world.spawns += 1;
        if (!world.spawnWorks) throw new Error("socket hang up");
        return { id: `thr_new${world.spawns}` };
      },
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
  fd.threadId = null;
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
