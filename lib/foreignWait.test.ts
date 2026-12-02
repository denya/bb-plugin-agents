// Red alerts: another thread's message waits while the front desk answers the user.

import { expect, test } from "bun:test";
import { fakeRuntime, startTurn } from "./fakes.ts";
import { newAgentJson } from "./store.ts";
import type { UserEntry } from "./types.ts";

async function world() {
  const { rt } = await fakeRuntime({});
  await rt.store.create(newAgentJson({ slug: "s", name: "S" }), "Rules.");
  const fd = rt.store.require("s").agent.frontDesk;
  fd.threadId = "thr_fd";
  rt.roles.set("thr_fd", { slug: "s", role: "front-desk" } as never);
  const say = async (sender: UserEntry["sender"], ts = new Date().toISOString()) =>
    (await rt.store.append("s", {
      kind: "user",
      text: "Привет",
      clientKey: `ck_${Math.random().toString(36).slice(2, 18).padEnd(16, "x")}`,
      sender,
      replyTo: null,
      attachments: [],
      delivery: "sent",
      queuedMessageId: null,
      messageSequence: 1,
      intentSeq: 0,
      stateRange: null,
      historyFor: null,
      tasksHash: null,
      ts,
    } as never)) as UserEntry;
  return { rt, fd, say };
}

test("a foreign message waits while the desk answers the user, and goes when the turn ends", async () => {
  const { rt, fd, say } = await world();
  const own = rt.bb.pluginId;
  // Idle: everything goes.
  expect(rt.foreignDispatchWait("thr_fd", null)).toBeNull();
  const e = await say({ kind: "user" });
  startTurn(fd, e.id);
  expect(rt.foreignDispatchWait("thr_fd", null)).toContain("answering the user");
  expect(rt.foreignDispatchWait("thr_fd", "other-plugin")).toContain("answering the user");
  // The plugin's own sends and other threads are never held.
  expect(rt.foreignDispatchWait("thr_fd", own)).toBeNull();
  expect(rt.foreignDispatchWait("thr_worker", null)).toBeNull();
  // The turn ends: the waiting message goes on its next attempt.
  fd.turnEntryId = null;
  expect(rt.foreignDispatchWait("thr_fd", null)).toBeNull();
});

test("a wake's or another agent's turn does not hold anything; a stale turn mark does not either", async () => {
  const { fd, rt, say } = await world();
  const fromAgent = await say({
    kind: "agent",
    slug: "x",
    exchange: { id: "x_1", asker: "x", depth: 1, chain: ["x", "s"] },
  });
  startTurn(fd, fromAgent.id);
  expect(rt.foreignDispatchWait("thr_fd", null)).toBeNull();
  const old = await say({ kind: "user" });
  await rt.store.patch("s", old.id, { ts: new Date(Date.now() - 2 * 3_600_000).toISOString() });
  startTurn(fd, old.id);
  expect(rt.foreignDispatchWait("thr_fd", null)).toBeNull();
});
