// The "waiting on you" mark (lib/waiting.ts) on a fake runtime: it clears
// when the question is read, answered or dismissed, and the avatar dot agrees.

import { expect, test } from "bun:test";
import { activityOf } from "./bindings.ts";
import { fakeRuntime, tick, waitFor } from "./fakes.ts";
import { markRead, summarize, tasksList } from "./ops.ts";
import type { Runtime } from "./runtime.ts";
import { dismissNeeds } from "./tasks.ts";
import type { NeedsYou, Task, TaskEntry } from "./types.ts";
import {
  latestTaskEntry,
  needsCardLive,
  type WaitingItem,
  waitingKey,
  waitingLabel,
  withoutHidden,
} from "./waiting.ts";

type ThreadDto = Parameters<Runtime["onThreadActive"]>[0];

const now = "2026-11-30T10:00:00.000Z";

function addTask(rt: Runtime, ref: string, needsYou: NeedsYou): Task {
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

test("a question in the work is a plain message: no mark, the task still waits", async () => {
  const { rt } = await fakeRuntime({});
  const t = addTask(rt, "t_aaaaaa", question());
  const id = await ask(rt, t, "k1");
  expect(counts(rt)).toEqual({ pill: 0, dot: 0 });
  expect(summarize(rt, "s").waiting).toEqual([]);
  const entry = rt.store.view("s").find((e) => e.id === id) as TaskEntry;
  const view = tasksList(rt, "s").find((v) => v.ref === t.ref);
  expect(needsCardLive(entry, view, latestTaskEntry(rt.store.view("s"), t.ref))).toBe(false);
  expect(t.state).toBe("needs_you");
});

test("a question card clears on read; a choice card waits until tapped (AGT-498)", async () => {
  const { rt } = await fakeRuntime({});
  const t = addTask(rt, "t_bbbbbb", { ...question(), interactionId: "int_card" });
  const id = await ask(rt, t, "k1");
  expect(counts(rt)).toEqual({ pill: 1, dot: 1 });
  expect(waitingLabel(summarize(rt, "s").waiting)).toContain("a question from «Work t_bbbbbb»");
  await markRead(rt, "s", [id]);
  expect(counts(rt)).toEqual({ pill: 0, dot: 0 });
  // AGT-498: an open choice card waits on the user until it is tapped.
  {
    const { rt } = await fakeRuntime({});
    const choice = {
      id: "c_abcdefghij",
      question: "Turn on Actions?",
      options: [{ label: "Yes" }, { label: "No" }],
      state: "open" as const,
    };
    await rt.append("s", { kind: "agent", text: "Turn on Actions?", choice });
    const id = rt.store.view("s").at(-1)?.id as string;
    expect(counts(rt)).toEqual({ pill: 1, dot: 1 });
    const [item] = summarize(rt, "s").waiting;
    expect(item).toMatchObject({ type: "choice", entryId: id, ref: "choice:c_abcdefghij" });
    expect(waitingLabel(summarize(rt, "s").waiting)).toContain("a choice «Turn on Actions?»");
    // Reading the message does not clear it: only a tap or a typed answer does.
    await markRead(rt, "s", [id]);
    expect(counts(rt)).toEqual({ pill: 1, dot: 1 });
    await rt.store.patch("s", id, {
      choice: { ...choice, state: "chosen", chosen: { option: 0, at: now } },
    });
    expect(counts(rt)).toEqual({ pill: 0, dot: 0 });
  }
});

test("answering it in the worker's thread revives the work", async () => {
  const { rt, store } = await fakeRuntime({});
  const t = addTask(rt, "t_cccccc", question());
  await ask(rt, t, "k1");
  rt.roles.set("thr_t_cccccc", { slug: "s", role: "worker", ref: "t_cccccc" });
  rt.onThreadActive({ id: "thr_t_cccccc" } as ThreadDto);
  await store.run("s", async () => {});
  expect(t.state).toBe("running");
  expect(counts(rt)).toEqual({ pill: 0, dot: 0 });
});

test("dismiss takes the mark off; the next approval shows again", async () => {
  const { rt } = await fakeRuntime({});
  const t = addTask(rt, "t_dddddd", { type: "approval", text: "Run ls?", interactionId: "i1" });
  await ask(rt, t, "k1");
  await rt.store.run("s", () => dismissNeeds(rt, "s", "t_dddddd"));
  expect(counts(rt)).toEqual({ pill: 0, dot: 0 });
  expect(t.state).toBe("needs_you");
  t.needsYou = { type: "approval", text: "Run git?", interactionId: "i2" };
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

// ----- B-044: Dismiss and the cards; the mark clears from the thread's own state ---------------

test("the bar names what is asked, so a new approval does not look like the old one", async () => {
  const { rt } = await fakeRuntime({});
  addTask(rt, "t_ffffff", {
    type: "approval",
    text: "approval: run `git show`",
    interactionId: "i1",
  });
  expect(summarize(rt, "s").waiting[0]?.text).toBe("approval: run `git show`");
});

test("a waiting card is yellow only while its task still waits on it", async () => {
  const { rt } = await fakeRuntime({});
  const t = addTask(rt, "t_gggggg", { type: "approval", text: "Run ls?", interactionId: "i1" });
  const first = await ask(rt, t, "k1");
  const card = (id: string) => {
    const entries = rt.store.view("s");
    const entry = entries.find((e) => e.id === id) as TaskEntry;
    const view = tasksList(rt, "s").find((v) => v.ref === t.ref);
    return needsCardLive(entry, view, latestTaskEntry(entries, t.ref));
  };
  expect(card(first)).toBe(true);
  // Dismiss takes the colour off the card too, not only the bar above it.
  await rt.store.run("s", () => dismissNeeds(rt, "s", t.ref));
  expect(card(first)).toBe(false);
  // A second approval: the new card waits, the old one does not.
  t.needsYou = { type: "approval", text: "Run git?", interactionId: "i2" };
  const second = await ask(rt, t, "k2");
  expect(card(first)).toBe(false);
  expect(card(second)).toBe(true);
  // Answered in the thread: the task runs again and no card waits.
  t.state = "running";
  t.needsYou = null;
  expect(card(second)).toBe(false);
});

test("an approval answered between two thread events still clears (no dropped re-check)", async () => {
  let pending = true;
  const { rt, store } = await fakeRuntime({
    interactions: {
      list: async () => (pending ? [{ id: "i1", status: "pending" }] : []),
    },
  });
  rt.interactionCheckMs = 30;
  const t = addTask(rt, "t_hhhhhh", { type: "approval", text: "Run ls?", interactionId: "i1" });
  rt.roles.set("thr_t_hhhhhh", { slug: "s", role: "worker", ref: t.ref });
  rt.onThreadEvents({ id: "thr_t_hhhhhh" } as ThreadDto);
  await store.run("s", async () => {});
  expect(t.state).toBe("needs_you");
  // The answer lands, and its event comes inside the throttle window.
  pending = false;
  rt.onThreadEvents({ id: "thr_t_hhhhhh" } as ThreadDto);
  // The trailing check at the end of the throttle window.
  await waitFor(() => rt.timers.count() === 0);
  await store.run("s", async () => {});
  expect(t.state).toBe("running");
  expect(counts(rt)).toEqual({ pill: 0, dot: 0 });
});

test("a question answered in the worker's thread clears even when thread.active was missed", async () => {
  const { rt, store } = await fakeRuntime({
    events: {
      list: async ({ afterSeq }: { afterSeq?: number }) =>
        (afterSeq ?? 0) < 12 ? [{ seq: 12, type: "client/turn/requested", data: {} }] : [],
    },
    interactions: { list: async () => [] },
  });
  const t = addTask(rt, "t_iiiiii", question());
  t.eventCursor = 10;
  await ask(rt, t, "k1");
  rt.roles.set("thr_t_iiiiii", { slug: "s", role: "worker", ref: t.ref });
  // Only the events signal arrives (as after a restart or a lost event).
  rt.onThreadEvents({ id: "thr_t_iiiiii" } as ThreadDto);
  await store.run("s", async () => {});
  expect(t.state).toBe("running");
  expect(t.needsYou).toBeNull();
  // The same transition as thread.active: a new revision, fresh times.
  expect(t.revision).toBe(2);
  expect(t.startedAt).not.toBe(now);
  expect(t.finishedAt).toBeNull();
  // thread.active arriving after it changes nothing more.
  rt.onThreadActive({ id: "thr_t_iiiiii" } as ThreadDto);
  await store.run("s", async () => {});
  expect(t.revision).toBe(2);
});

test("a question with no message after it in the thread keeps waiting", async () => {
  const { rt, store } = await fakeRuntime({
    events: { list: async () => [] },
    interactions: { list: async () => [] },
  });
  const t = addTask(rt, "t_jjjjjj", question());
  t.eventCursor = 10;
  await ask(rt, t, "k1");
  await store.run("s", () => rt.checkInteractions("s"));
  expect(t.state).toBe("needs_you");
});

test("the front desk's approval notice loses its Open once the turn is over", async () => {
  const { rt, store } = await fakeRuntime({});
  await rt.append("s", {
    kind: "notice",
    level: "info",
    text: "The agent is waiting for your approval.",
    action: "open-front-desk-interaction",
    eventKey: "pint_1:needs_you",
  });
  rt.onThreadSettled({ id: "thr_fd" } as ThreadDto);
  await store.run("s", async () => {});
  const notice = rt.store.view("s").find((e) => e.kind === "notice");
  expect(notice?.kind === "notice" && notice.settled).toBe(true);
});

test("Dismiss waits behind the agent's queue; the bar hides it at once on the click", async () => {
  const { rt, store } = await fakeRuntime({});
  const t = addTask(rt, "t_kkkkkk", { type: "approval", text: "Run ls?", interactionId: "i1" });
  await ask(rt, t, "k1");
  // Other work of the agent holds its queue (a send check can take up to 45 s).
  let release = () => {};
  const busy = store.run("s", () => new Promise<void>((r) => (release = r)));
  let done = false;
  const dismissed = store.run("s", () => dismissNeeds(rt, "s", t.ref)).then(() => (done = true));
  await tick(30);
  expect(done).toBe(false);
  expect(counts(rt)).toEqual({ pill: 1, dot: 1 });
  // What the page shows meanwhile: the clicked item is gone right away.
  const items = summarize(rt, "s").waiting;
  const hidden = new Set([waitingKey(items[0] as WaitingItem)]);
  expect(withoutHidden(items, hidden)).toEqual([]);
  release();
  await busy;
  await dismissed;
  expect(counts(rt)).toEqual({ pill: 0, dot: 0 });
  // A later approval of the same task is a new item: the old click does not hide it.
  t.needsYou = { type: "approval", text: "Run git?", interactionId: "i2" };
  await ask(rt, t, "k2");
  expect(withoutHidden(summarize(rt, "s").waiting, hidden)).toHaveLength(1);
});

test("an unanswered question in the work: «asks you» and its text for the agent's row, read or not; gone once the work moves on (B-126)", async () => {
  const { rt } = await fakeRuntime({});
  const t = addTask(rt, "t_bbbbbb", question("Draft the December budget with   the new rent?"));
  const id = await ask(rt, t, "k1");
  let s = summarize(rt, "s");
  expect(s.asks).toBe(1);
  expect(s.askLine).toBe("Draft the December budget with the new rent?");
  // Still no yellow mark.
  expect(s.needsYou).toBe(0);
  await markRead(rt, "s", [id]);
  expect(summarize(rt, "s").asks).toBe(1);
  t.state = "running";
  t.needsYou = null;
  s = summarize(rt, "s");
  expect(s.asks).toBe(0);
  expect(s.askLine).toBeNull();
});

test("an approval is not an «asks you»: it keeps its own mark", async () => {
  const { rt } = await fakeRuntime({});
  addTask(rt, "t_cccccc", {
    type: "approval",
    text: "git push",
    interactionId: "int_1",
  } as NeedsYou);
  expect(summarize(rt, "s").asks).toBe(0);
});
