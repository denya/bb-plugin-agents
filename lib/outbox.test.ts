// Regression test for "two messages back to back get one answer": each
// message must reach the front desk on its own turn, in order.
import { expect, test } from "bun:test";
import { fakeRuntime, tick, waitFor } from "./fakes.ts";
import type { UserEntry } from "./types.ts";

test("messages sent in a row while the front desk works go as one turn", async () => {
  let status = "idle";
  const sent: string[] = [];
  const { rt, store } = await fakeRuntime({
    get: async () => ({ id: "thr_fd", status, queuedMessageCount: 0 }),
    send: async (args: { input: Array<{ text: string; visibility?: string }> }) => {
      sent.push(
        args.input
          .filter((i) => !i.visibility)
          .map((i) => i.text)
          .join(""),
      );
      status = "active";
      return { ok: true, delivery: "sent", messageSequence: sent.length };
    },
  });
  const say = (n: number) =>
    rt.chatSend("s", {
      clientKey: `ck_${String(n).padStart(16, "0")}`,
      text: `m${n}`,
      attachments: [],
      replyTo: null,
      sender: { kind: "user" },
    });

  await say(1);
  await say(2);
  await say(3);
  expect(sent).toEqual(["m1"]);
  const held = store.view("s").filter((e): e is UserEntry => e.kind === "user" && e.held === true);
  expect(held.map((e) => [e.text, e.delivery])).toEqual([
    ["m2", "queued"],
    ["m3", "queued"],
  ]);

  const settle = async () => {
    status = "idle";
    rt.onThreadSettled({ id: "thr_fd" } as never);
    await store.run("s", async () => undefined);
  };
  await settle();
  expect(sent).toEqual(["m1", "m2\n\nm3"]);
  await settle();
  expect(sent).toEqual(["m1", "m2\n\nm3"]);
  const users = store.view("s").filter((e): e is UserEntry => e.kind === "user");
  expect(users.map((e) => [e.text, e.delivery, e.held ?? false])).toEqual([
    ["m1", "sent", false],
    ["m2", "sent", false],
    ["m3", "sent", false],
  ]);
});

const key = (n: number) => `ck_${String(n).padStart(16, "0")}`;
const textOf = (args: { input: Array<{ text: string; visibility?: string }> }) =>
  args.input
    .filter((i) => !i.visibility)
    .map((i) => i.text)
    .join("");

test("a held message that starts a replacement front desk is sent once", async () => {
  let status = "idle";
  const sent: string[] = [];
  const spawned: string[] = [];
  const { rt, store } = await fakeRuntime({
    get: async () => ({ id: "thr_fd", status, queuedMessageCount: 0 }),
    send: async (args: { input: Array<{ text: string; visibility?: string }> }) => {
      sent.push(textOf(args));
      status = "active";
      return { ok: true, delivery: "sent", messageSequence: sent.length };
    },
    spawn: async (args: { input: Array<{ text: string; visibility?: string }> }) => {
      spawned.push(textOf(args));
      return { id: "thr_fd2" };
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
  await say(2); // held behind m1
  rt.onThreadGone({ id: "thr_fd" } as never); // the front desk is deleted meanwhile
  await store.run("s", () => rt.drainOutbox("s"));
  expect(spawned).toEqual(["m2"]);
  status = "idle";
  rt.onThreadSettled({ id: "thr_fd2" } as never);
  await store.run("s", async () => undefined);
  expect([...sent, ...spawned]).toEqual(["m1", "m2"]);
});

test("a cancelled queued row or a missed idle does not stall the outbox", async () => {
  let delivery: "queued" | "sent" = "queued";
  const sent: string[] = [];
  const { rt, store } = await fakeRuntime({
    get: async () => ({ id: "thr_fd", status: "idle", queuedMessageCount: 0 }),
    send: async (args: { input: Array<{ text: string; visibility?: string }> }) => {
      sent.push(textOf(args));
      return delivery === "queued"
        ? { ok: true, delivery: "queued", queuedMessage: { id: `qm${sent.length}` } }
        : { ok: true, delivery: "sent", messageSequence: sent.length };
    },
    queuedMessages: { list: async () => [] },
    interactions: { list: async () => [] },
  });
  const say = (n: number) =>
    rt.chatSend("s", {
      clientKey: key(n),
      text: `m${n}`,
      attachments: [],
      replyTo: null,
      sender: { kind: "user" },
    });
  await say(1); // goes to BB's queue
  await say(2); // held: the plugin is waiting on m1
  expect(sent).toEqual(["m1"]);
  rt.onQueueEvent("cancelled", {
    id: "qm1",
    threadId: "thr_fd",
    content: [],
    updatedAt: 1,
  } as never);
  await store.run("s", async () => undefined);
  expect(sent).toEqual(["m1", "m2"]);

  delivery = "sent";
  await say(3); // held behind m2; no thread.idle will come
  expect(sent).toEqual(["m1", "m2"]);
  await store.run("s", () => rt.reconcile("s", false));
  expect(sent).toEqual(["m1", "m2", "m3"]);
});

test("cancelling an earlier row keeps the current turn's outbox wait", async () => {
  const sent: string[] = [];
  const { rt, store } = await fakeRuntime({
    get: async () => ({ id: "thr_fd", status: "idle", queuedMessageCount: 0 }),
    send: async (args: { input: Array<{ text: string; visibility?: string }> }) => {
      sent.push(textOf(args));
      return { ok: true, delivery: "queued", queuedMessage: { id: `qm${sent.length}` } };
    },
    queuedMessages: { list: async () => [] },
    interactions: { list: async () => [] },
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
  const current = store.view("s").find((e): e is UserEntry => e.kind === "user" && e.text === "m2");
  if (!current) throw new Error("expected the current message");
  await store.patch("s", current.id, { delivery: "sent", held: false });
  store.require("s").agent.frontDesk.turnEntryId = current.id;
  await say(3);
  rt.onQueueEvent("cancelled", {
    id: "qm1",
    threadId: "thr_fd",
    content: [],
    updatedAt: 1,
  } as never);
  await store.run("s", async () => undefined);
  expect(store.require("s").agent.frontDesk.turnEntryId).toBe(current.id);
  expect(sent).toEqual(["m1"]);
  expect(store.view("s").find((e) => e.kind === "user" && e.text === "m3")).toMatchObject({
    held: true,
  });
});

test("a settle without a new turn still clears the working line", async () => {
  const { rt, store, signals } = await fakeRuntime({
    get: async () => ({ id: "thr_fd", status: "idle", queuedMessageCount: 0 }),
  });
  rt.working.add("s");
  rt.onThreadSettled({ id: "thr_fd" } as never);
  await store.run("s", async () => undefined);
  expect(rt.working.has("s")).toBe(false);
  expect(signals).toContainEqual({ slug: "s", what: "front-desk-idle" });
});

test("a cancelled queued message leaves no running turn behind", async () => {
  const { rt, store } = await fakeRuntime({
    get: async () => ({ id: "thr_fd", status: "idle", queuedMessageCount: 0 }),
    send: async () => ({ ok: true, delivery: "queued", queuedMessage: { id: "qm1" } }),
    queuedMessages: { list: async () => [] },
    interactions: { list: async () => [] },
  });
  await rt.chatSend("s", {
    clientKey: key(1),
    text: "m1",
    attachments: [],
    replyTo: null,
    sender: { kind: "user" },
  });
  expect(store.require("s").agent.frontDesk.turnEntryId).not.toBeNull();
  rt.onQueueEvent("cancelled", {
    id: "qm1",
    threadId: "thr_fd",
    content: [],
    updatedAt: 1,
  } as never);
  await store.run("s", async () => undefined);
  expect(store.require("s").agent.frontDesk.turnEntryId).toBeNull();
});

test("the user's messages wait for the next one and go to the front desk as one turn", async () => {
  const sent: string[] = [];
  const inputs: Array<Array<{ text: string }>> = [];
  const { rt, store } = await fakeRuntime({
    get: async () => ({ id: "thr_fd", status: "idle", queuedMessageCount: 0 }),
    send: async (args: { input: Array<{ text: string; visibility?: string }> }) => {
      sent.push(textOf(args));
      inputs.push(args.input);
      return { ok: true, delivery: "sent", messageSequence: sent.length };
    },
  });
  rt.holdMs = 40;
  rt.holdFilesMs = 80;
  const shot = (n: number) =>
    rt.chatSend("s", {
      clientKey: key(n),
      text: "",
      attachments: [
        { type: "localImage", path: `/tmp/s${n}.png`, name: `s${n}.png`, mimeType: "image/png" },
      ],
      replyTo: null,
      sender: { kind: "user" },
    });
  await shot(1);
  await shot(2);
  await shot(3);
  await rt.chatSend("s", {
    clientKey: key(4),
    text: "внеси",
    attachments: [],
    replyTo: null,
    sender: { kind: "user" },
  });
  expect(sent).toEqual([]);
  await waitFor(() => !rt.timers.has("hold", "s"));
  await store.run("s", async () => undefined);
  expect(sent).toEqual(["внеси"]);
  const all = inputs[0]?.map((i) => i.text).join("\n") ?? "";
  for (const n of [1, 2, 3, 4]) expect(all).toContain(key(n));
  expect(all).toContain("s1.png");
  expect(all).toContain("s3.png");
  const users = store.view("s").filter((e): e is UserEntry => e.kind === "user");
  expect(users.map((e) => [e.delivery, e.held ?? false])).toEqual(
    Array.from({ length: 4 }, () => ["sent", false]),
  );
});

test("a disposed runtime (plugin reloaded) leaves held messages alone", async () => {
  const sent: string[] = [];
  const { rt, store } = await fakeRuntime({
    get: async () => ({ id: "thr_fd", status: "idle", queuedMessageCount: 0 }),
    send: async (args: { input: Array<{ text: string; visibility?: string }> }) => {
      sent.push(textOf(args));
      return { ok: true, delivery: "sent", messageSequence: sent.length };
    },
  });
  rt.holdMs = 30;
  await rt.chatSend("s", {
    clientKey: key(1),
    text: "hello",
    attachments: [],
    replyTo: null,
    sender: { kind: "user" },
  });
  rt.dispose();
  await tick(80);
  await store.run("s", () => rt.drainOutbox("s"));
  expect(sent).toEqual([]);
  const user = store.view("s").find((e): e is UserEntry => e.kind === "user");
  expect([user?.delivery, user?.held]).toEqual(["queued", true]);
});
