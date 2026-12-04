// The agents list shows how many messages wait unread in each agent's chat:
// summarize() carries the count, and reading takes it down.

import { expect, test } from "bun:test";
import { fakeRuntime } from "./fakes.ts";
import { markAllRead, markRead, summarize } from "./ops.ts";

test("an empty chat has nothing unread", async () => {
  const { rt } = await fakeRuntime({});
  expect(summarize(rt, "s")).toMatchObject({ unread: false, unreadCount: 0 });
});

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
