import { expect, test } from "bun:test";
import { fakeRuntime, userTurn } from "./fakes.ts";
import { routeInteraction, trackRoute } from "./route.ts";
import { Runtime } from "./runtime.ts";
import { APPROVAL_WAIT_MS, expireApprovals } from "./tasks.ts";
import type { Task, TaskRoutine } from "./types.ts";

function events(turnId: string, text: string, status = "completed") {
  const scope = { kind: "turn", turnId };
  return [
    {
      seq: 1,
      type: "client/turn/requested",
      scope: { kind: "thread" },
      data: { originPluginId: "agents", target: { kind: "new-turn" }, input: [] },
    },
    { seq: 2, type: "turn/started", scope, data: {} },
    { seq: 3, type: "item/completed", scope, data: { item: { type: "agentMessage", text } } },
    { seq: 4, type: "turn/completed", scope, data: { status } },
  ];
}

const run = (cause: TaskRoutine["cause"]): TaskRoutine => ({
  id: "rt_test",
  run: "rr_test",
  rev: 1,
  title: "Check",
  report: "always",
  cause,
});

async function setup(over: Partial<Task> = {}) {
  const pushes: { body: string; threadId?: string }[] = [];
  const { rt, store } = await fakeRuntime(
    {
      send: async () => ({ delivery: "sent", messageSequence: 1 }),
      interactions: { list: async () => [] },
      queuedMessages: { list: async () => [] },
      stop: async () => {},
      wait: async () => {},
    },
    {
      plugins: {
        callRpc: async ({ method, input }: { method: string; input: (typeof pushes)[number] }) => {
          if (method === "notifications.capabilities")
            throw Object.assign(new Error(), { code: "unknown_method" });
          if (method === "notifications.send") pushes.push(input);
          return { ok: true, channels: ["mobile"] };
        },
      },
    },
  );
  rt.settings.notifyResults = rt.settings.notifyNeedsYou = true;
  const task = {
    ref: "t_sample",
    title: "Check",
    state: "running",
    threadId: "thr_work",
    revision: 1,
    eventCursor: 0,
    wake: false,
    createdAt: new Date().toISOString(),
    ...over,
  } as Task;
  store.require("s").tasks.tasks.push(task);
  if (task.threadId) rt.roles.set(task.threadId, { slug: "s", role: "worker", ref: task.ref });
  const worker = (text: string) =>
    rt.processThread("s", "thr_work", undefined, events("work", text));
  const desk = (text: string) => rt.processThread("s", "thr_fd", undefined, events("desk", text));
  return { rt, store, pushes, task, worker, desk };
}

test("[S1] keep probe-triggered and other automatic results and reviews push once", async () => {
  for (const over of [
    { routine: run("catch-up") },
    { routine: run("thread") },
    { routine: run("cli") },
    { routine: { ...run("probe"), probe: true as const } },
    { fromRoutine: true as const },
  ]) {
    for (const text of ["STATUS: done\nReady.", "Ready."]) {
      const { rt, store, worker, pushes } = await setup(over);
      await worker(text);
      await worker(text);
      expect(store.view("s")).toContainEqual(
        expect.objectContaining({
          kind: "task",
          text: "Ready.",
          event: text === "Ready." ? "review" : "result",
        }),
      );
      expect(pushes).toHaveLength(1);
      expect(pushes[0]).toMatchObject({ body: "Ready.", threadId: "thr_fd" });
      rt.dispose();
    }
  }
});

test("[S1] keep a scheduled result pushes once after a desk reply, silence or recovery", async () => {
  for (const reply of ["Ready.", "[[silent]]", null]) {
    const { rt, store, worker, desk, pushes } = await setup({
      routine: run("schedule"),
      wake: true,
    });
    await worker("STATUS: done\nComplete.");
    expect(pushes).toEqual([]);
    const card = store.view("s").find((e) => e.kind === "task" && e.event === "result");
    expect(card).toMatchObject({ compact: "pending" });
    if (reply) await desk(reply);
    else await rt.releasePendingCards();
    expect(store.entry("s", card!.id)).toMatchObject({ event: "result", text: "Complete." });
    expect(store.entry("s", card!.id)).not.toMatchObject({ compact: "pending" });
    expect(pushes).toHaveLength(1);
    expect(pushes[0]?.threadId).toBe("thr_fd");
    rt.dispose();
  }
});

test("[S1] keep an automatic exchange pushes its owner summary once after a quiet internal result", async () => {
  const exchange = {
    id: "x_check",
    asker: "s",
    depth: 1,
    chain: ["s", "peer"],
    origin: "routine" as const,
  };
  const { rt, store, worker, desk, pushes } = await setup({ exchange, wake: true });
  store.require("s").exchanges.items.push({
    ...exchange,
    to: "peer",
    state: "resolved",
    resolution: "done",
    askedAt: new Date().toISOString(),
    text: "Check",
    due: 0,
    results: 1,
    wake: true,
    root: exchange.id,
    visited: [],
  });
  await worker("STATUS: done\nComplete.");
  expect(pushes).toHaveLength(0);
  await desk("Ready.");
  expect(store.view("s")).toContainEqual(
    expect.objectContaining({ kind: "agent", text: "Ready." }),
  );
  expect(pushes).toHaveLength(1);
  expect(pushes[0]).toMatchObject({ body: "Ready.", threadId: "thr_fd" });
  rt.dispose();
});

test("[S1] keep a requested run sends its result once to the desk thread", async () => {
  for (const cause of ["panel", "manual"] as const) {
    const { rt, worker, pushes } = await setup({ routine: run(cause) });
    await worker("STATUS: done\nReady.");
    await worker("STATUS: done\nReady.");
    expect(pushes).toHaveLength(1);
    expect(pushes).toMatchObject([{ body: "Ready.", threadId: "thr_fd" }]);
    rt.dispose();
  }
});

test("[S1] keep an owner question during an automatic run still reaches the owner", async () => {
  const { rt, worker, pushes } = await setup({ routine: run("schedule") });
  await worker("STATUS: question\nWhich version?");
  expect(pushes).toHaveLength(1);
  expect(pushes).toMatchObject([{ body: "Which version?", threadId: "thr_fd" }]);
  rt.dispose();
});

test("[S1] keep a failed owner request still sends one actionable failure", async () => {
  const { rt, store, task, worker, pushes } = await setup();
  task.turn = await userTurn(store);
  await worker("STATUS: failed\nMissing input.");
  await worker("STATUS: failed\nMissing input.");
  expect(store.view("s").at(-1)).toMatchObject({
    event: "failed",
    text: expect.stringContaining("Retry"),
  });
  expect(pushes).toHaveLength(1);
  expect(pushes).toMatchObject([{ threadId: "thr_fd", body: "Didn't work out: “Check”" }]);
  rt.dispose();
});

test("[S1] keep a late direct answer still reaches the owner", async () => {
  const { rt, store, desk, pushes } = await setup();
  const id = await userTurn(store);
  await store.patch("s", id, { ts: new Date(Date.now() - Runtime.LATE_REPLY_MS).toISOString() });
  await desk("Ready.");
  expect(pushes).toHaveLength(1);
  expect(pushes).toMatchObject([{ body: "Ready.", threadId: "thr_fd" }]);
  rt.dispose();
});

test("[S1] keep an expired approval only an agent was asked still pushes its stop once", async () => {
  const { rt, task, store, pushes } = await setup({
    state: "needs_you",
    needsYou: {
      type: "approval",
      interactionId: "int_a",
      askedOf: "peer",
      text: "Continue?",
      since: new Date(Date.now() - APPROVAL_WAIT_MS).toISOString(),
    },
  });
  await expireApprovals(rt, "s");
  expect(task.state).toBe("stopped");
  expect(store.view("s").some((e) => e.kind === "notice" && e.text.includes("unanswered"))).toBe(
    true,
  );
  await expireApprovals(rt, "s");
  expect(pushes).toMatchObject([{ threadId: "thr_fd", body: "Stopped: “Check”" }]);
  expect(pushes).toHaveLength(1);
  rt.dispose();
});

test("[S1] keep a stopped owner request after approval expiry still offers a retry", async () => {
  const { rt, task, store, pushes } = await setup({
    state: "needs_you",
    needsYou: {
      type: "approval",
      interactionId: "int_a",
      text: "Continue?",
      since: new Date(Date.now() - APPROVAL_WAIT_MS).toISOString(),
    },
  });
  task.turn = await userTurn(store);
  await expireApprovals(rt, "s");
  expect(task.state).toBe("stopped");
  expect(store.view("s").some((e) => e.kind === "notice" && e.text.includes("Retry"))).toBe(true);
  expect(pushes).toHaveLength(1);
  expect(pushes).toMatchObject([{ threadId: "thr_fd", body: "Stopped: “Check”" }]);
  rt.dispose();
});

test("[S2] red changing the wording of a pending question does not ask twice", async () => {
  const { rt, task, pushes } = await setup({
    state: "needs_you",
    needsYou: { type: "question", questionId: "q_first", text: "Continue?", interactionId: null },
  });
  await rt.notify("s", task, "Continue?", "needs_you");
  await rt.notify("s", task, "Proceed?", "needs_you");
  expect(pushes.map((p) => p.body)).toEqual(["Continue?"]);
  rt.dispose();
});

test("[S2] red two approvals with identical wording need two decisions", async () => {
  const { rt, task, pushes } = await setup({ state: "needs_you" });
  for (const interactionId of ["int_a", "int_b"]) {
    task.needsYou = { type: "approval", interactionId, text: "Continue?" };
    await rt.notify("s", task, "Continue?", "needs_you");
  }
  expect(pushes.map((p) => p.body)).toEqual(["Continue?", "Continue?"]);
  rt.dispose();
});

test("[S2] red a revised preview of the same delivered result does not buzz twice", async () => {
  const { rt, worker, task, pushes } = await setup();
  await worker("STATUS: done\nReady.");
  await rt.notify("s", task, "Complete.", "result");
  expect(pushes.map((p) => p.body)).toEqual(["Ready."]);
  rt.dispose();
});

type Level = "all" | "input-only" | "muted" | "inherit";

async function routed(
  event: "completed" | "failed" | "approval",
  own: Level,
  options: { hidden?: boolean; cap?: Level; offline?: boolean; child?: boolean } = {},
) {
  const threadId = "thr_target";
  const { rt, store, task, pushes } = await setup({
    threadId: null,
    route: {
      threadId,
      title: "Check",
      rule: "confirmed",
      key: null,
      typed: true,
      input: [],
      head: "",
      footer: "",
      held: false,
      teach: false,
      intentSeq: 0,
      queuedMessageId: null,
      deliverySeq: 1,
      requestSeq: 1,
      requestId: null,
      turnId: "bound",
    },
  });
  const rows = events("bound", "Ready.", event);
  task.turn = await userTurn(store);
  Object.assign(rt.sdk.threads, {
    get: async ({ threadId: id }: { threadId: string }) => ({
      id,
      status: event === "failed" ? "error" : event === "completed" ? "idle" : "waiting",
      visibility: options.hidden || id !== threadId ? "hidden" : "visible",
      archivedAt: null,
      deletedAt: null,
      parentThreadId: options.child ? "thr_parent" : null,
    }),
    events: { list: async () => rows },
  });
  const call = rt.sdk.plugins.callRpc.bind(rt.sdk.plugins);
  const writes: string[] = [];
  Object.assign(rt.sdk.plugins, {
    getSettings: async () => ({
      ok: true,
      values: { defaultLevel: "all", childLevel: "input-only" },
    }),
    callRpc: async (args: Parameters<typeof call>[0]) => {
      if (args.method === "threadNotifications.set") writes.push(args.method);
      if (args.method !== "threadNotifications.list") return call(args);
      if (options.offline) throw new Error("unavailable");
      const ancestorCap = options.cap ? { threadId: "thr_parent", level: options.cap } : null;
      const listed = own !== "inherit" || ancestorCap;
      return { threads: listed ? { [threadId]: { own, ancestorCap } } : {} };
    },
  });
  if (event === "approval") {
    await routeInteraction(rt, "s", task, {
      id: "int_routed",
      turnId: "bound",
      status: "pending",
      payload: { kind: "approval", subject: { kind: "command", command: "ls" } },
    } as unknown as Parameters<typeof routeInteraction>[3]);
  } else await trackRoute(rt, "s", task);
  expect(store.view("s").at(-1)).toMatchObject({
    event: event === "approval" ? "needs_you" : event === "completed" ? "result" : "failed",
    link: { threadId },
  });
  expect(writes).toEqual([]);
  rt.dispose();
  return pushes.map((p) => p.threadId);
}

test("[S3] keep routed events outside BB coverage still reach the owner", async () => {
  expect(await routed("completed", "input-only")).toEqual(["thr_fd"]);
  expect(await routed("completed", "inherit", { child: true })).toEqual(["thr_fd"]);
  expect(await routed("completed", "all", { hidden: true })).toEqual(["thr_fd"]);
  expect(await routed("approval", "all", { cap: "muted", child: true })).toEqual(["thr_fd"]);
  expect(await routed("completed", "all", { cap: "input-only", child: true })).toEqual(["thr_fd"]);
  expect(await routed("approval", "inherit", { offline: true })).toEqual(["thr_fd"]);
  expect(await routed("failed", "muted")).toEqual(["thr_fd"]);
});

test("[S4] keep a confirmed missing desk still delivers the question without a thread", async () => {
  const { rt, worker, pushes } = await setup({ routine: run("schedule") });
  const call = rt.sdk.plugins.callRpc.bind(rt.sdk.plugins);
  Object.assign(rt.sdk.plugins, {
    callRpc: async (args: Parameters<typeof call>[0]) => {
      if (args.method === "notifications.send" && (args.input as { threadId?: string }).threadId)
        throw Object.assign(new Error(), { code: "thread_not_found" });
      return call(args);
    },
  });
  await worker("STATUS: question\nWhich version?");
  expect(pushes).toHaveLength(1);
  expect(pushes[0]).not.toHaveProperty("threadId");
  expect(pushes[0]?.body).toBe("Which version?");
  rt.dispose();
});
