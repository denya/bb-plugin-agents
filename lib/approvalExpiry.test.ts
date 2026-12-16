// B-051: a worker blocked on an approval does not hold a slot unseen. Dismissing
// the approval stops it; an approval left unanswered for APPROVAL_WAIT_MS stops it
// and shows the stop.

import { expect, test } from "bun:test";
import { fakeRuntime } from "./fakes.ts";
import type { Runtime } from "./runtime.ts";
import { newAgentJson } from "./store.ts";
import { APPROVAL_WAIT_MS, dismissNeeds, expireApprovals, stopTask } from "./tasks.ts";
import type { NeedsYou, NoticeEntry, Task } from "./types.ts";

const HOUR = 3_600_000;

function addTask(rt: Runtime, ref: string, needsYou: NeedsYou, startedAt: string): Task {
  const task = {
    ref,
    title: `Work ${ref}`,
    kind: "text",
    where: { mode: "scratch" },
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
    createdAt: startedAt,
    startedAt,
    finishedAt: null,
    closedAt: null,
  } as unknown as Task;
  rt.store.require("s").tasks.tasks.push(task);
  return task;
}

async function runtime() {
  const stopped: string[] = [];
  const { rt, store } = await fakeRuntime({
    queuedMessages: { list: async () => [], delete: async () => undefined },
    stop: async ({ threadId }: { threadId: string }) => {
      stopped.push(threadId);
    },
    wait: async () => undefined,
  });
  return { rt, store, stopped };
}

const stopNotice = (rt: Runtime, title: string) =>
  rt.store
    .view("s")
    .find((e): e is NoticeEntry => e.kind === "notice" && e.text.includes(`«${title}»`));

test("dismissing an approval stops the worker and frees its slot", async () => {
  const { rt, store, stopped } = await runtime();
  const t = addTask(
    rt,
    "t_aaaaaa",
    { type: "approval", text: "run git show", interactionId: "pint_1" },
    new Date().toISOString(),
  );
  expect(rt.liveCount("s")).toBe(1);
  await store.run("s", () => dismissNeeds(rt, "s", t.ref));
  expect(stopped).toEqual(["thr_t_aaaaaa"]);
  expect(t.state).toBe("stopped");
  expect(rt.liveCount("s")).toBe(0);
  expect(stopNotice(rt, t.title)?.text).toContain("dismissed");
});

test("dismissing a question keeps the task as it is", async () => {
  const { rt, store, stopped } = await runtime();
  const t = addTask(
    rt,
    "t_bbbbbb",
    { type: "question", text: "Which year?", interactionId: null },
    new Date().toISOString(),
  );
  await store.run("s", () => dismissNeeds(rt, "s", t.ref));
  expect(stopped).toEqual([]);
  expect(t.state).toBe("needs_you");
  expect(t.needsYou?.dismissedAt).toBeTruthy();
});

test("an approval unanswered past the timeout is stopped and shown; a fresh one waits", async () => {
  const { rt, store, stopped } = await runtime();
  const now = Date.now();
  const old = addTask(
    rt,
    "t_cccccc",
    {
      type: "approval",
      text: "approval: run `git show --stat 2f40ce4`",
      interactionId: "pint_old",
      since: new Date(now - APPROVAL_WAIT_MS - 60_000).toISOString(),
    },
    new Date(now - 3 * HOUR).toISOString(),
  );
  const fresh = addTask(
    rt,
    "t_dddddd",
    {
      type: "approval",
      text: "run ls",
      interactionId: "pint_new",
      since: new Date(now - 10 * 60_000).toISOString(),
    },
    new Date(now - 3 * HOUR).toISOString(),
  );
  await store.run("s", () => expireApprovals(rt, "s", now));
  expect(stopped).toEqual(["thr_t_cccccc"]);
  expect(old.state).toBe("stopped");
  expect(stopNotice(rt, old.title)?.text).toContain("unanswered");
  expect(stopNotice(rt, old.title)?.text).toContain("git show");
  expect(fresh.state).toBe("needs_you");
});

test("rows from before B-051 (no `since`) start the clock when first seen, not at the task start", async () => {
  const { rt, store, stopped } = await runtime();
  const now = Date.now();
  // A fresh approval on a task that has run for 3 h: not stopped at the first reconcile.
  const fresh = addTask(
    rt,
    "t_ffffff",
    { type: "approval", text: "run ls", interactionId: "pint_f" },
    new Date(now - 3 * HOUR).toISOString(),
  );
  // A card dismissed hours ago and still live: its clock starts at the dismissal.
  const dismissed = addTask(
    rt,
    "t_eeeeee",
    {
      type: "approval",
      text: "approval: run git",
      interactionId: "pint_i2",
      dismissedAt: new Date(now - APPROVAL_WAIT_MS - 60_000).toISOString(),
    },
    new Date(now - 3 * HOUR).toISOString(),
  );
  expect(rt.liveCount("s")).toBe(2);
  await store.run("s", () => expireApprovals(rt, "s", now));
  expect(fresh.state).toBe("needs_you");
  expect(fresh.needsYou?.since).toBe(new Date(now).toISOString());
  expect(stopped).toEqual(["thr_t_eeeeee"]);
  expect(dismissed.state).toBe("stopped");
  expect(rt.liveCount("s")).toBe(1);
  await store.run("s", () => expireApprovals(rt, "s", now + APPROVAL_WAIT_MS));
  expect(fresh.state).toBe("stopped");
});

// B-110: the plugin's own stop on an approval is marked, so a routine run that
// ends this way counts as failed; a Stop pressed by the user leaves no mark.
test("a stop for a dismissed or expired approval is marked on the task", async () => {
  const { rt, store } = await runtime();
  const now = Date.now();
  const dismissed = addTask(
    rt,
    "t_cccccc",
    { type: "approval", text: "run git show", interactionId: "pint_3" },
    new Date(now).toISOString(),
  );
  await store.run("s", () => dismissNeeds(rt, "s", dismissed.ref));
  expect(dismissed.state).toBe("stopped");
  expect(dismissed.stoppedFor).toBe("approval");
  const expired = addTask(
    rt,
    "t_dddddd",
    {
      type: "approval",
      text: "run git log",
      interactionId: "pint_4",
      since: new Date(now - APPROVAL_WAIT_MS - HOUR).toISOString(),
    },
    new Date(now - 3 * HOUR).toISOString(),
  );
  await store.run("s", () => expireApprovals(rt, "s", now));
  expect(expired.state).toBe("stopped");
  expect(expired.stoppedFor).toBe("approval");
});

test("the mark does not outlive a stop that failed, a retry, or the user's own Stop", async () => {
  // The stop fails: the work is still there, unmarked.
  const failing = await fakeRuntime({
    queuedMessages: { list: async () => [], delete: async () => undefined },
    stop: async () => {
      throw new Error("socket hang up");
    },
    wait: async () => undefined,
  });
  const a = addTask(
    failing.rt,
    "t_eeeeee",
    { type: "approval", text: "run git show", interactionId: "pint_5" },
    new Date().toISOString(),
  );
  await failing.store.run("s", () => dismissNeeds(failing.rt, "s", a.ref));
  expect(a.state).not.toBe("stopped");
  expect(a.stoppedFor).toBeUndefined();

  // The user's own Stop leaves no mark.
  const { rt, store } = await runtime();
  const b = addTask(
    rt,
    "t_ffffff",
    { type: "approval", text: "run git show", interactionId: "pint_6" },
    new Date().toISOString(),
  );
  await store.run("s", () => stopTask(rt, "s", b.ref));
  expect(b.state).toBe("stopped");
  expect(b.stoppedFor).toBeUndefined();

  // A stop for an approval, then the work starts again: the mark is gone.
  const c = addTask(
    rt,
    "t_gggggg",
    { type: "approval", text: "run git log", interactionId: "pint_7" },
    new Date().toISOString(),
  );
  await store.run("s", () => dismissNeeds(rt, "s", c.ref));
  expect(c.stoppedFor).toBe("approval");
  await (
    rt as unknown as { startNewRevision(slug: string, task: Task): Promise<void> }
  ).startNewRevision("s", c);
  expect(c.state).toBe("running");
  expect(c.stoppedFor).toBeUndefined();
});

// B-134: the expiry stop deleted every queued row of the worker's thread, the
// user's own words with them.
async function runtimeWithQueue() {
  type Row = {
    id: string;
    origin: string | null;
    originPluginId: string | null;
    content: unknown[];
  };
  const rows: Row[] = [
    {
      id: "q_user",
      origin: "app",
      originPluginId: null,
      content: [
        { type: "text", text: "\nAlso check the March invoice\nand the April one", mentions: [] },
      ],
    },
    {
      id: "q_plugin",
      origin: "plugin",
      originPluginId: "agents",
      content: [{ type: "text", text: "Follow-up from the desk", mentions: [] }],
    },
  ];
  const { rt, store } = await fakeRuntime({
    queuedMessages: {
      list: async () => [...rows],
      delete: async ({ queuedMessageId }: { queuedMessageId: string }) => {
        rows.splice(
          rows.findIndex((r) => r.id === queuedMessageId),
          1,
        );
      },
    },
    stop: async () => undefined,
    wait: async () => undefined,
  });
  return { rt, store, rows };
}

test("the 2-hour expiry stop keeps the user's queued message and names it; the plugin's row goes", async () => {
  const { rt, store, rows } = await runtimeWithQueue();
  const now = Date.now();
  const t = addTask(
    rt,
    "t_qqqqqq",
    {
      type: "approval",
      text: "run git push",
      interactionId: "pint_q",
      since: new Date(now).toISOString(),
    },
    new Date(now).toISOString(),
  );
  await store.run("s", () => expireApprovals(rt, "s", now + APPROVAL_WAIT_MS - 60_000));
  expect(t.state).toBe("needs_you");
  await store.run("s", () => expireApprovals(rt, "s", now + APPROVAL_WAIT_MS));
  expect(t.state).toBe("stopped");
  expect(rows.map((r) => r.id)).toEqual(["q_user"]);
  const text = stopNotice(rt, t.title)?.text ?? "";
  expect(text).toContain("2 h unanswered");
  expect(text).toContain("«Also check the March invoice»");
  expect(text).not.toContain("Follow-up from the desk");
});

test("a Stop the user asked for still clears the thread's queue", async () => {
  const { rt, store, rows } = await runtimeWithQueue();
  const t = addTask(
    rt,
    "t_rrrrrr",
    { type: "approval", text: "run git push", interactionId: "pint_r" },
    new Date().toISOString(),
  );
  await store.run("s", () => stopTask(rt, "s", t.ref));
  expect(t.state).toBe("stopped");
  expect(rows).toEqual([]);
});

test("B-122: a stop that gets 404 (thread gone) ends the task as stopped and frees the slot", async () => {
  const { rt, store } = await fakeRuntime({
    queuedMessages: { list: async () => [], delete: async () => undefined },
    stop: async () => {
      throw Object.assign(new Error("Thread not found"), { status: 404 });
    },
    wait: async () => {
      throw new Error("must not wait on a gone thread");
    },
  });
  const t = addTask(
    rt,
    "t_gone01",
    { type: "approval", text: "run git show", interactionId: "pint_g" },
    new Date(Date.now() - 3 * HOUR).toISOString(),
  );
  await store.run("s", () => dismissNeeds(rt, "s", t.ref));
  expect(t.state).toBe("stopped");
  expect(stopNotice(rt, t.title)).toBeDefined();
  // Expiry finds nothing left to stop.
  await store.run("s", () => expireApprovals(rt, "s", Date.now() + 3 * HOUR));
  expect(rt.store.require("s").tasks.tasks.filter((x) => x.state === "needs_you")).toHaveLength(0);
});

test("AGT-564: the asking agent is told who stopped the work", async () => {
  const { rt, store } = await runtimeWithQueue();
  await store.create(newAgentJson({ slug: "hub", name: "Hub" }), "");
  // Delivery runs on its own queue and empties the outbox: note each return as it is saved.
  const saved = new Map<string, unknown>();
  const save = store.saveExchanges.bind(store);
  store.saveExchanges = async (slug: string) => {
    for (const r of store.require(slug).exchanges.outbox ?? []) saved.set(r.exchange, r.ended);
    await save(slug);
  };
  const ended = async (ref: string, stop: (ref: string) => Promise<unknown>) => {
    const t = addTask(
      rt,
      ref,
      { type: "approval", text: "run git push", interactionId: `pint_${ref}` },
      new Date().toISOString(),
    );
    t.exchange = { id: `x_${ref}`, asker: "hub", depth: 1, chain: ["hub", "s"] };
    await store.run("s", () => stop(ref));
    expect(t.state).toBe("stopped");
    return saved.get(`x_${ref}`);
  };
  expect(await ended("t_user01", (r) => stopTask(rt, "s", r, { byUser: true }))).toEqual({
    how: "stopped",
    byUser: true,
  });
  expect(await ended("t_dism01", (r) => dismissNeeds(rt, "s", r))).toEqual({
    how: "stopped",
    byUser: true,
  });
  expect(await ended("t_desk01", (r) => stopTask(rt, "s", r))).toEqual({ how: "stopped" });
});
