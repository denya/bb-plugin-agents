// Input the plugin did not send never acts
// with the user's authority. Event shapes are the ones recorded live on BB
// 0.50.1: a `bb thread tell` request has no originPluginId; one sent while
// a turn runs is steered into it (no new turn/started).

import { expect, test } from "bun:test";
import { fakeRuntime, startTurn, userTurn } from "./fakes.ts";
import { remember, rememberArgs } from "./tasks.ts";
import { mixedTurn, runningTurn, solicitedTurn } from "./turns.ts";

// A request without the plugin's origin is a `bb thread tell` from another
// thread (sender set, BB's prefix), unless `system` marks BB's own continue.
const req = (seq: number, origin: string | null, system = false) => ({
  seq,
  type: "client/turn/requested",
  scope: { kind: "thread" },
  data: {
    originPluginId: origin,
    requestId: `creq_${seq}`,
    senderThreadId: origin || system ? null : "thr_other",
    input: [
      {
        type: "text",
        text: origin || system ? "Please continue." : "[bb message from thread:thr_other]\n\nhi",
      },
    ],
  },
});
const started = (seq: number, turnId: string) => ({
  seq,
  type: "turn/started",
  scope: { kind: "turn", turnId },
  data: {},
});
const done = (seq: number, turnId: string) => ({
  seq,
  type: "turn/completed",
  scope: { kind: "turn", turnId },
  data: { status: "completed" },
});

test("turns started or steered by foreign input are unsolicited", () => {
  const rows = [
    req(27, null), // bb thread tell while idle
    started(31, "t1"),
    done(47, "t1"),
    req(48, "agents"), // the plugin's dispatch
    started(49, "t2"),
    req(51, null), // bb thread tell steered into t2
    done(72, "t2"),
    req(73, "agents"),
    started(74, "t3"),
  ];
  expect(solicitedTurn(rows, "t1")).toBe(false);
  expect(mixedTurn(rows, "t1")).toBe(false);
  expect(solicitedTurn(rows, "t2")).toBe(false);
  expect(mixedTurn(rows, "t2")).toBe(true);
  expect(solicitedTurn(rows, "t3")).toBe(true);
  // Another plugin's message is foreign even without a sender.
  const other = {
    ...req(4, null, true),
    data: { ...req(4, null, true).data, originPluginId: "side-chat" },
  };
  expect(solicitedTurn([other, started(5, "t9")], "t9")).toBe(false);
  // BB's own "Please continue." after a failed turn is not foreign.
  const cont = [
    req(1, "agents"),
    started(2, "t1"),
    done(3, "t1"),
    req(4, null, true),
    started(5, "t2"),
  ];
  expect(solicitedTurn(cont, "t2")).toBe(true);
  expect(runningTurn(rows)).toBe("t3");
  expect(runningTurn(rows.slice(0, 7))).toBe(null);
});

async function guarded(rows: unknown[], turnEntryId: string | null) {
  const { rt } = await fakeRuntime({
    events: { list: async () => [...rows].reverse() },
  });
  startTurn(rt.store.require("s").agent.frontDesk, turnEntryId);
  return rt.solicitedNow("s");
}

test("changing tools are allowed only in a turn the plugin dispatched", async () => {
  const ours = [req(1, "agents"), started(2, "t1")];
  const theirs = [req(1, null), started(2, "t1")];
  const steered = [req(1, "agents"), started(2, "t1"), req(3, null)];
  expect(await guarded(ours, "c_000001")).toBe(true);
  expect(await guarded(ours, null)).toBe(false);
  expect(await guarded(theirs, "c_000001")).toBe(false);
  expect(await guarded(steered, "c_000001")).toBe(false);
  expect(await guarded([...ours, done(3, "t1")], "c_000001")).toBe(false);
});

test("agents_remember writes notes.json; duplicates and bad calls change nothing", async () => {
  const { rt, store } = await fakeRuntime({});
  await userTurn(store);
  const add = await remember(
    rt,
    "s",
    rememberArgs({ target: "note", op: "add", text: "Пиши коротко." }),
  );
  expect(add.id).toMatch(/^n_[a-z0-9]{6}$/);
  const again = await remember(
    rt,
    "s",
    rememberArgs({ target: "note", op: "add", text: "  пиши коротко. " }),
  );
  expect(again.id).toBe(add.id);
  expect(rt.store.require("s").notes.notes).toHaveLength(1);
  const secret = await remember(
    rt,
    "s",
    rememberArgs({ target: "note", op: "add", text: "IBAN ES9121000418450200051332" }),
  );
  expect(secret.refused).toBeDefined();
  expect(() => rememberArgs({ target: "note", op: "remove" })).toThrow(/id/);
  expect(() => rememberArgs({ target: "working", op: "add", text: "x" })).toThrow();
  await remember(rt, "s", rememberArgs({ target: "note", op: "remove", id: add.id }));
  expect(rt.store.require("s").notes.notes).toHaveLength(0);
  await remember(
    rt,
    "s",
    rememberArgs({ target: "working", op: "append", text: "Счёт: ждём выписку" }),
  );
  expect(await rt.store.readFileText("s", "state")).toContain("ждём выписку");
});

test("sandbox agents never send push notifications", async () => {
  const calls: unknown[] = [];
  const { rt } = await fakeRuntime(
    {},
    { plugins: { callRpc: async (a: unknown) => calls.push(a) } },
  );
  rt.settings = { ...rt.settings, notifyResults: true, notifyNeedsYou: true };
  const task = { title: "T" } as Parameters<typeof rt.notify>[1];
  await rt.notify("s", task, "done", "result");
  expect(calls).toHaveLength(1);
  await rt.store.create(
    { ...rt.store.require("s").agent, slug: "sandbox-x", name: "Sandbox X" },
    "",
  );
  await rt.notify("sandbox-x", task, "done", "result");
  await rt.notify("sandbox-x", task, "approve", "needs_you");
  expect(calls).toHaveLength(1);
});
