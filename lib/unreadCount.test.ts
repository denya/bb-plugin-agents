// The agents list shows how many messages wait unread in each agent's chat:
// summarize() carries the count, and reading takes it down.

import { expect, setSystemTime, test } from "bun:test";
import { fakeRuntime } from "./fakes.ts";
import { markAllRead, markRead, summarize } from "./ops.ts";
import type { Task } from "./types.ts";

test("agent replies count; the user's own messages do not; reading clears them", async () => {
  const { rt } = await fakeRuntime({});
  await rt.append("s", { kind: "agent", text: "One." });
  expect(summarize(rt, "s").lastLine).toBe("One.");
  await rt.append("s", { kind: "agent", text: "Two." });
  await rt.append("s", { kind: "agent", text: "Three." });
  expect(summarize(rt, "s")).toMatchObject({
    unread: true,
    unreadCount: 3,
    lastLine: "Three.",
    lastAt: rt.store.view("s").at(-1)?.ts,
  });
  const ids = rt.store.view("s").map((e) => e.id);
  await markRead(rt, "s", ids.slice(0, 2));
  expect(summarize(rt, "s")).toMatchObject({ unread: true, unreadCount: 1 });
  await markRead(rt, "s", ids);
  expect(summarize(rt, "s")).toMatchObject({ unread: false, unreadCount: 0 });
});

test("«Mark as read» clears every unread entry at once, including a gap (B-095)", async () => {
  const { rt } = await fakeRuntime({});
  await rt.append("s", { kind: "agent", text: "One." });
  await rt.append("s", { kind: "agent", text: "Two." });
  await rt.append("s", { kind: "agent", text: "Three." });
  const ids = rt.store.view("s").map((e) => e.id);
  // The newest is read on its own, so the first two stay unread below it.
  await markRead(rt, "s", ids.slice(2));
  expect(summarize(rt, "s")).toMatchObject({ unread: true, unreadCount: 2 });
  await markAllRead(rt, "s");
  expect(summarize(rt, "s")).toMatchObject({ unread: false, unreadCount: 0 });
  expect(rt.store.require("s").agent.readAhead ?? []).toEqual([]);
  // A later reply is unread again.
  await rt.append("s", { kind: "agent", text: "Four." });
  expect(summarize(rt, "s")).toMatchObject({ unread: true, unreadCount: 1 });
});

test("«Mark as read» on an empty or read chat changes nothing", async () => {
  const { rt } = await fakeRuntime({});
  await markAllRead(rt, "s");
  expect(rt.store.require("s").agent.readCursor).toBe(null);
  await rt.append("s", { kind: "agent", text: "One." });
  await markAllRead(rt, "s");
  const cursor = rt.store.require("s").agent.readCursor;
  await markAllRead(rt, "s");
  expect(rt.store.require("s").agent.readCursor).toBe(cursor);
});

test("AGT-429: a peer result and the last owner reply have separate dates and unread effects", async () => {
  const { rt, store } = await fakeRuntime({});
  const summary = () => summarize(rt, "s");
  const work = {
    kind: "task",
    task: "t_work",
    title: "Check records",
    model: "",
    thread: null,
  } as const;
  const running = store.require("s").tasks.tasks;
  const replyAt = "2026-12-03T10:29:00.000Z";
  const completedAt = "2026-12-07T18:54:00.000Z";
  const newReplyAt = "2026-12-08T10:00:00.000Z";
  try {
    expect(summary()).toMatchObject({
      lastAt: null,
      lastWorkCompletedAt: null,
      unread: false,
      unreadCount: 0,
    });
    running.push({ ref: work.task, title: work.title, state: "running" } as Task);
    expect(summary()).toMatchObject({
      lastAt: null,
      lastWorkCompletedAt: null,
      lastLine: "Working on Check records",
    });
    setSystemTime(new Date(replyAt));
    await rt.append("s", { ...work, event: "result", returnedTo: "Lead", text: "First result" });
    expect(summary()).toMatchObject({
      lastAt: null,
      lastWorkCompletedAt: replyAt,
      lastLine: "Working on Check records",
      unreadCount: 0,
    });
    await rt.append("s", { kind: "agent", text: "My reply to you." });
    await markAllRead(rt, "s");
    setSystemTime(new Date(completedAt));
    await rt.append("s", { ...work, event: "review", returnedTo: "Lead", text: "Reviewed." });
    setSystemTime(new Date(newReplyAt));
    await rt.append("s", { ...work, event: "started", returnedTo: "Lead", text: "Starting" });
    await rt.append("s", { ...work, event: "failed", returnedTo: "Lead", text: "Could not start" });
    await rt.append("s", { ...work, event: "needs_you", returnedTo: "Lead", text: "Which date?" });
    await rt.append("s", {
      ...work,
      event: "result",
      returnedTo: "Lead",
      text: '[[silent]]\n::task{key="EX-42"}\n\nDETAILS:\nTechnical notes',
    });
    await rt.append("s", { kind: "agent", answers: "lead", text: "An answer for the lead." });
    await rt.append("s", {
      kind: "relay",
      dir: "in",
      peer: "lead",
      text: "Incoming result.",
      result: true,
      title: null,
      exchange: "fixture",
    });

    expect(summary()).toMatchObject({
      lastAt: replyAt,
      lastWorkCompletedAt: completedAt,
      lastLine: "My reply to you.",
      unreadCount: 0,
    });
    await rt.append("s", { kind: "agent", text: "A newer personal reply." });
    const updated = {
      lastAt: newReplyAt,
      lastWorkCompletedAt: completedAt,
      lastLine: "A newer personal reply.",
    };
    expect(summary()).toMatchObject({ ...updated, unreadCount: 1 });
    await markAllRead(rt, "s");
    expect(summary()).toMatchObject({ ...updated, unreadCount: 0 });
  } finally {
    setSystemTime();
  }
});
