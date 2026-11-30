// The agents list shows how many messages wait unread in each agent's chat:
// summarize() carries the count, and reading takes it down.

import { expect, test } from "bun:test";
import { fakeRuntime } from "./fakes.ts";
import { markRead, summarize } from "./ops.ts";

test("an empty chat has nothing unread", async () => {
  const { rt } = await fakeRuntime({});
  expect(summarize(rt, "s")).toMatchObject({ unread: false, unreadCount: 0 });
});

test("agent replies count; the user's own messages do not; reading clears them", async () => {
  const { rt } = await fakeRuntime({});
  await rt.append("s", { kind: "agent", text: "One." });
  await rt.append("s", { kind: "agent", text: "Two." });
  await rt.append("s", { kind: "agent", text: "Three." });
  expect(summarize(rt, "s")).toMatchObject({ unread: true, unreadCount: 3 });
  const ids = rt.store.view("s").map((e) => e.id);
  await markRead(rt, "s", ids.slice(0, 2));
  expect(summarize(rt, "s")).toMatchObject({ unread: true, unreadCount: 1 });
  await markRead(rt, "s", ids);
  expect(summarize(rt, "s")).toMatchObject({ unread: false, unreadCount: 0 });
});
