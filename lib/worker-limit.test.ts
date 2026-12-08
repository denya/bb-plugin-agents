// AGT-308 (D-041): the user's own messages never wait for a worker slot; work an
// agent, a routine or a wake starts waits over the agent's limit, and so does an
// agent's follow-up to idle work (held on the task, sent once a slot frees).
import { expect, test } from "bun:test";
import { fakeRuntime, startTurn, userTurn } from "./fakes.ts";
import { limitFromSetting, migrateAgent } from "./migrate.ts";
import { updateAgent } from "./ops.ts";
import { workerLimit } from "./runtime.ts";
import { Store } from "./store.ts";
import { answerWorkQuestion, HELD_NOTE, startTask, tellTask } from "./tasks.ts";
import type { Task } from "./types.ts";

const catalog = {
  providers: {
    list: async () => [],
    models: async () => ({
      models: [{ id: "w", model: "w", displayName: "W", isDefault: true }],
      modelLoadError: null,
    }),
  },
};

async function world(limit = 1) {
  const sends: Array<{ threadId: string; text: string }> = [];
  let spawned = 0;
  const f = await fakeRuntime(
    {
      spawn: async () => ({ id: `thr_new${++spawned}` }),
      get: async ({ threadId }: { threadId: string }) => ({
        id: threadId,
        status: "idle",
        projectId: "proj_personal",
        environmentId: null,
      }),
      send: async (x: { threadId: string; input: Array<{ text?: string }> }) => {
        sends.push({ threadId: x.threadId, text: x.input[0]?.text ?? "" });
        return {};
      },
      update: async () => ({}),
    },
    catalog,
  );
  f.rt.settings = { ...f.rt.settings, maxWorkers: limit };
  return { ...f, sends };
}

const start = (title: string) => ({
  title,
  brief: `Do ${title}.`,
  kind: "other" as const,
  where: { mode: "scratch" as const },
});

function task(ref: string, state: Task["state"], threadId: string | null): Task {
  const now = new Date().toISOString();
  return {
    ref,
    title: ref,
    kind: "other",
    state,
    threadId,
    spawnTicket: null,
    spawnTicketAt: null,
    projectId: "proj_personal",
    environmentId: null,
    hostId: null,
    provider: "w",
    model: "w",
    modelLabel: "W",
    reasoning: null,
    turn: null,
    where: { mode: "scratch" },
    sources: [],
    attachments: [],
    authorised: [],
    wake: false,
    wakeDelivery: null,
    brief: "x",
    lastInstruction: null,
    revision: 1,
    eventCursor: 0,
    needsYou: null,
    result: null,
    stoppedByPlugin: false,
    createdAt: now,
    startedAt: now,
    finishedAt: state === "done" ? now : null,
    closedAt: null,
  } as Task;
}

async function agentTurn(w: Awaited<ReturnType<typeof world>>) {
  const e = await w.store.append("s", {
    kind: "user",
    text: "Please look again.",
    clientKey: `ck_${Math.random().toString(36).slice(2, 18).padEnd(16, "0")}`,
    sender: {
      kind: "agent",
      slug: "peer",
      exchange: { id: "x_aaaaaa", asker: "peer", depth: 1, chain: ["peer", "s"], origin: "agent" },
    },
    replyTo: null,
    attachments: [],
    delivery: "sent",
    queuedMessageId: null,
    messageSequence: 2,
    intentSeq: null,
    stateRange: null,
    historyFor: null,
    tasksHash: null,
  } as never);
  startTurn(w.store.require("s").agent.frontDesk, e?.id ?? null);
}

test("the user's messages start work at once whatever the limit: 5 in a row over a limit of 1", async () => {
  const w = await world(1);
  w.store.require("s").tasks.tasks.push(task("t_busy01", "running", "thr_busy"));
  await userTurn(w.store, "s", "five things at once");
  for (let i = 0; i < 5; i++)
    expect((await startTask(w.rt, "s", start(`job ${i}`))).state).toBe("starting");
  expect(w.store.view("s").filter((e) => e.kind === "task" && e.event === "queued")).toHaveLength(
    0,
  );
});

test("an agent's ask and a wake at the limit queue; a freed slot starts them", async () => {
  const w = await world(1);
  const busy = task("t_busy01", "running", "thr_busy");
  w.store.require("s").tasks.tasks.push(busy);
  await agentTurn(w);
  expect((await startTask(w.rt, "s", start("asked"))).state).toBe("queued");
  startTurn(w.store.require("s").agent.frontDesk, "wake:t_busy01:1");
  expect((await startTask(w.rt, "s", start("woken"))).state).toBe("queued");
  busy.state = "done";
  await w.rt.drain("s");
  const states = w.store.require("s").tasks.tasks.map((t) => t.state);
  expect(states.filter((s) => s === "starting")).toHaveLength(1);
});

test("an agent's follow-up to idle work at the limit is held, survives a reload, and is sent once", async () => {
  const w = await world(1);
  const busy = task("t_busy01", "running", "thr_busy");
  const idle = task("t_idle01", "done", "thr_idle");
  w.store.require("s").tasks.tasks.push(busy, idle);
  await agentTurn(w);
  const out = await tellTask(w.rt, "s", {
    ref: idle.ref,
    message: "Check the date.",
    mode: "queue",
  });
  expect(out.note).toBe(HELD_NOTE);
  await tellTask(w.rt, "s", { ref: idle.ref, message: "And the place, please.", mode: "queue" });
  expect(w.sends).toHaveLength(0);
  expect(idle.state).toBe("done");
  expect(idle.pendingTell?.text).toContain("Check the date.");
  expect(idle.pendingTell?.text).toContain("And the place, please.");
  expect(idle.pendingTell?.from).toBe("peer");
  // A reload keeps it.
  const again = new Store(w.store.root);
  await again.loadAll();
  const kept = again.require("s").tasks.tasks.find((t) => t.ref === idle.ref);
  expect(kept?.pendingTell?.text).toContain("And the place, please.");
  // A slot frees: drain sends both in one message, once.
  busy.state = "done";
  await w.rt.drain("s");
  await w.rt.drain("s");
  expect(w.sends).toHaveLength(1);
  expect(w.sends[0]?.threadId).toBe("thr_idle");
  expect(w.sends[0]?.text).toContain("Check the date.");
  expect(idle.pendingTell ?? null).toBeNull();
  expect(idle.state).toBe("running");
});

test("below the limit an agent's follow-up revives at once; the user's never waits and carries a held one", async () => {
  const w = await world(2);
  const idle = task("t_idle01", "done", "thr_idle");
  w.store.require("s").tasks.tasks.push(idle);
  await agentTurn(w);
  await tellTask(w.rt, "s", { ref: idle.ref, message: "Go on.", mode: "queue" });
  expect(w.sends).toHaveLength(1);
  expect(idle.state).toBe("running");
  // At the limit: an agent's answer to a waiting question is held; the user's follow-up sends it.
  const w2 = await world(1);
  const busy = task("t_busy01", "running", "thr_busy");
  const asks = task("t_asks01", "needs_you", "thr_asks");
  asks.needsYou = { type: "question", text: "Which date?" } as Task["needsYou"];
  w2.store.require("s").tasks.tasks.push(busy, asks);
  await answerWorkQuestion(w2.rt, "s", asks, "Answer from «Peer»: the 5th.");
  expect(w2.sends).toHaveLength(0);
  expect(asks.pendingTell?.text).toContain("the 5th");
  await userTurn(w2.store, "s", "go on with it");
  await tellTask(w2.rt, "s", { ref: asks.ref, message: "Use the 5th.", mode: "queue" });
  expect(w2.sends).toHaveLength(1);
  expect(w2.sends[0]?.text).toContain("Held while workers were busy:");
  expect(w2.sends[0]?.text).toContain("the 5th");
  expect(asks.pendingTell ?? null).toBeNull();
});

test("the per-agent limit: migrated once from the old setting, then the agent's value decides", async () => {
  expect(limitFromSetting("lead=5, other=3", "lead")).toBe(5);
  expect(limitFromSetting("lead=11", "lead")).toBeNull();
  for (const entries of ["lead=0", "junk", "other=4", ""])
    expect(workerLimit({ maxWorkers: 2, maxWorkersByAgent: entries }, "lead")).toBe(2);
  expect(limitFromSetting("other=1, lead = 3", "lead")).toBe(3);
  expect(workerLimit({ maxWorkers: 2, maxWorkersByAgent: "s=4" }, "s")).toBe(4);
  expect(workerLimit({ maxWorkers: 2, maxWorkersByAgent: "s=4" }, "s", null)).toBe(2);
  expect(workerLimit({ maxWorkers: 2, maxWorkersByAgent: "s=4" }, "s", 7)).toBe(7);
  const w = await world(1);
  const a = w.store.require("s").agent;
  delete a.maxWorkers;
  await migrateAgent(w.store, "s", 1, { hindsightConfigured: false, maxWorkersByAgent: "s=5" });
  expect(a.maxWorkers as number | null | undefined).toBe(5);
  a.maxWorkers = 2;
  await migrateAgent(w.store, "s", 1, { hindsightConfigured: false, maxWorkersByAgent: "s=5" });
  expect(a.maxWorkers).toBe(2);
  expect(w.rt.maxWorkersFor("s")).toBe(2);
});

test("a routine wake and a probe wake at the limit both queue (risk check: neither reads as the user's turn)", async () => {
  for (const probe of [false, true]) {
    const w = await world(1);
    const tasks = w.store.require("s").tasks.tasks;
    tasks.push(task("t_busy01", "running", "thr_busy"));
    const run = task("t_run001", "done", "thr_run");
    run.routine = {
      id: "r_aaaaaa",
      run: "run1",
      rev: 1,
      title: "Family chat",
      report: "always",
      ...(probe ? { probe: true as const } : {}),
    } as Task["routine"];
    tasks.push(run);
    startTurn(w.store.require("s").agent.frontDesk, "wake:t_run001:1");
    expect((await startTask(w.rt, "s", start(probe ? "from probe" : "from routine"))).state).toBe(
      "queued",
    );
  }
});

test("the agent's limit set in Settings is kept on disk and starts waiting work when raised", async () => {
  const w = await world(1);
  w.store.require("s").tasks.tasks.push(task("t_busy01", "running", "thr_busy"));
  startTurn(w.store.require("s").agent.frontDesk, null);
  expect((await startTask(w.rt, "s", start("waits"))).state).toBe("queued");
  const sum = await updateAgent(w.rt, { slug: "s", maxWorkers: 3 });
  expect(sum.maxWorkers).toBe(3);
  expect(sum.workerLimit).toBe(3);
  expect(w.store.require("s").tasks.tasks.filter((t) => t.state === "starting")).toHaveLength(1);
  const again = new Store(w.store.root);
  await again.loadAll();
  expect(again.require("s").agent.maxWorkers).toBe(3);
  await updateAgent(w.rt, { slug: "s", maxWorkers: null });
  expect(w.rt.maxWorkersFor("s")).toBe(1);
});
