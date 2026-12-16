import { expect, setSystemTime, test } from "bun:test";
import { fakeRuntime } from "./fakes.ts";
import { chatList } from "./ops.ts";
import { newAgentJson } from "./store.ts";
import type { Task } from "./types.ts";

test("chat.list opens a window around an old entry and reports what is beyond it", async () => {
  const { rt } = await fakeRuntime({});
  for (let i = 0; i < 8; i++)
    await rt.store.append("s", { kind: "notice", level: "info", text: `n${i}`, eventKey: `k${i}` });
  const all = rt.store.view("s");
  const target = all[1]?.id as string;
  const win = chatList(rt, { slug: "s", around: target, limit: 4 });
  expect(win.entries.some((e) => e.id === target)).toBe(true);
  expect(win.entries.length).toBe(4);
  expect(win.hasMore).toBe(false);
  expect(win.hasNewer).toBe(true);
  const newest = chatList(rt, { slug: "s", limit: 6 });
  expect(newest.entries.some((e) => e.id === target)).toBe(false);
  expect(newest.hasMore).toBe(true);
});

test("a window reaches on to the entry at the far edge of what they see", async () => {
  const { rt } = await fakeRuntime({});
  for (let i = 0; i < 12; i++)
    await rt.store.append("s", { kind: "notice", level: "info", text: `n${i}`, eventKey: `k${i}` });
  const all = rt.store.view("s").map((e) => e.id);
  const ids = (around: number, keep?: string) =>
    chatList(rt, { slug: "s", around: all[around], keep, limit: 4 }).entries.map((e) => e.id);
  expect(ids(4)).toEqual(all.slice(2, 6));
  expect(ids(4, all[9])).toEqual(all.slice(2, 10));
  expect(ids(8, all[3])).toEqual(all.slice(3, 10));
  // Already in the window, or not in the chat: the window is as before.
  expect(ids(4, all[5])).toEqual(all.slice(2, 6));
  expect(ids(4, "c_999999")).toEqual(all.slice(2, 6));
});

test("an old timeout is hidden only when the card result and earlier completion are recorded", async () => {
  const { rt } = await fakeRuntime({});
  await rt.store.create(newAgentJson({ slug: "forge", name: "Forge" }), "");
  const exchange = { id: "x_example", asker: "s", depth: 1, chain: ["s", "forge"] };
  const started = Date.parse("2026-01-01T10:00:00Z");
  const expired = started + 24 * 60 * 60_000;
  const task = {
    exchange,
    boardCard: "AGT-310",
    createdAt: new Date(started - 1000).toISOString(),
    finishedAt: new Date(started).toISOString(),
    state: "done",
  } as Task;
  rt.store.require("forge").tasks.tasks.push(task);
  const user = {
    kind: "user" as const,
    replyTo: null,
    attachments: [],
    delivery: "sent" as const,
    queuedMessageId: null,
    messageSequence: null,
    intentSeq: null,
    stateRange: null,
    historyFor: null,
    tasksHash: null,
  };
  const sender = { kind: "agent" as const, slug: "forge", exchange };
  const text = "Not done: «Review». «Forge» its work has run 24 h; the request is closed.";
  try {
    setSystemTime(started);
    const result = await rt.store.append("s", {
      ...user,
      clientKey: "card-result",
      text: "Card AGT-310: comment by «Forge», verdict ok. Look: bb tasks show AGT-310.",
      sender: {
        ...sender,
        ping: "card:forge>s#AGT-310",
        returnOf: { kind: "result", title: null },
      },
    });
    if (!result) throw new Error("Missing card result");
    setSystemTime(expired);
    const notice = await rt.store.append("s", {
      kind: "notice",
      level: "info",
      text,
      eventKey: "x_example:returned",
    });
    const wake = await rt.store.append("s", {
      ...user,
      clientKey: "card-timeout",
      text,
      sender: { ...sender, returnOf: { kind: "returned", title: null } },
    });
    if (!notice || !wake) throw new Error("Missing historical return");
    expect(chatList(rt, { slug: "s", limit: 1 }).entries.map((e) => e.id)).toEqual([result.id]);
    expect(rt.store.view("s").map((e) => e.id)).toEqual([result.id, notice.id, wake.id]);

    // A genuinely late completion must not erase the original timeout.
    task.finishedAt = new Date(expired + 1000).toISOString();
    expect(chatList(rt, { slug: "s", limit: 3 }).entries.map((e) => e.id)).toEqual([
      result.id,
      notice.id,
      wake.id,
    ]);
  } finally {
    setSystemTime();
  }
});

test("AGT-564: every page has the chat's language and knows a newer result beyond it", async () => {
  const { rt } = await fakeRuntime({});
  const user = {
    kind: "user" as const,
    replyTo: null,
    attachments: [],
    delivery: "sent" as const,
    queuedMessageId: null,
    messageSequence: null,
    intentSeq: null,
    stateRange: null,
    historyFor: null,
    tasksHash: null,
  };
  await rt.store.append("s", {
    ...user,
    clientKey: "mine",
    text: "Почему не сработало?",
    sender: { kind: "user" },
  });
  const result = (n: number) =>
    rt.store.append("s", {
      ...user,
      clientKey: `r${n}`,
      text: `approval: run cd the folder and check this ${n}`,
      sender: {
        kind: "agent",
        slug: "forge",
        exchange: { id: "x_1", asker: "s", depth: 1, chain: ["s", "forge"], origin: "user" },
        returnOf: { kind: "result", title: "Cause" },
      },
    });
  const first = await result(1);
  const second = await result(2);
  const older = chatList(rt, { slug: "s", before: second?.id, limit: 1 });
  expect(older.entries.map((e) => [e.id, e.superseded])).toEqual([[first?.id as string, true]]);
  const newest = chatList(rt, { slug: "s", limit: 1 });
  expect(newest.entries[0]?.superseded).toBeUndefined();
  expect([older.language, newest.language]).toEqual(["Russian", "Russian"]);
  // The mark is the page's own: the stored entry does not change.
  expect(rt.store.view("s").some((e) => e.superseded)).toBe(false);
});
