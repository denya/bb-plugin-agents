// A standing order (`chain`) goes on by itself. The 01.12 stop: work another
// agent asked for, started without a wake, ended its run with a result
// («everything left needs decisions») and nothing took the next item for
// 1.5 h. With `chain` the plugin sends the same worker on; a run that
// finished nothing backs off (30 min, 2 h) and then pauses; stop ends it.

import { expect, test } from "bun:test";
import { CHAIN_BACKOFF_MS, CHAIN_BRIEF_LINE, chainAfterRun, newChain } from "./chain.ts";
import { drainReturns, setReturnScheduler } from "./exchange.ts";
import { fakeRuntime } from "./fakes.ts";
import { reportProgress } from "./progress.ts";
import { newAgentJson } from "./store.ts";
import { stopTask, tellTask } from "./tasks.ts";
import type { TurnOutcome } from "./turns.ts";
import type { Task, UserEntry } from "./types.ts";

type Rt = Awaited<ReturnType<typeof fakeRuntime>>["rt"];
type Outcome = (slug: string, task: Task, o: TurnOutcome) => Promise<void>;
const LEAD = "lead-chain";
const BUILDER = "forge-chain";

async function world(opts: { chain: boolean }) {
  const sends: Array<{ threadId: string; text: string }> = [];
  const { rt } = await fakeRuntime({
    get: async (a: Record<string, unknown>) => ({
      id: a.threadId,
      environmentId: "env_x",
      status: "idle",
    }),
    send: async (a: { threadId: string; input: Array<{ text?: string }> }) => {
      sends.push({ threadId: a.threadId, text: a.input[0]?.text ?? "" });
      return { delivery: "sent", messageSequence: sends.length };
    },
    update: async () => ({}),
    wait: async () => ({}),
    stop: async () => ({}),
    queuedMessages: { list: async () => [], delete: async () => ({}) },
  });
  for (const [slug, name] of [
    [LEAD, "Lead"],
    [BUILDER, "Forge"],
  ] as const)
    await rt.store.create(newAgentJson({ slug, name }), "Rules.");
  rt.store.require(BUILDER).agent.frontDesk.threadId = "thr_fd_builder";
  setReturnScheduler(() => undefined);
  const deskTurns: string[] = [];
  rt.sendWake = async (_slug: string, t: Task) => {
    deskTurns.push(t.ref);
  };
  rt.chatSend = (async (
    slug: string,
    input: { text: string; sender: UserEntry["sender"]; clientKey: string },
  ) =>
    rt.store.run(slug, async () =>
      rt.store.append(slug, {
        kind: "user",
        text: input.text,
        clientKey: input.clientKey,
        sender: input.sender,
        replyTo: null,
        attachments: [],
        delivery: "sent",
        queuedMessageId: null,
        messageSequence: 1,
        intentSeq: 0,
        stateRange: null,
        historyFor: null,
        tasksHash: null,
      }),
    )) as unknown as Rt["chatSend"];
  const task = {
    ref: "t_chain1",
    revision: 6,
    title: "Backlog one after another",
    kind: "code",
    state: "running",
    threadId: "thr_worker",
    environmentId: "env_x",
    eventCursor: 0,
    // As on 01.12: restarted «in continuous mode» without a wake.
    wake: false,
    pick: null,
    brief: "b",
    model: "w",
    modelLabel: "W",
    provider: "claude-code",
    reasoning: null,
    authorised: ["push main"],
    sources: [],
    attachments: [],
    where: { mode: "scratch" },
    needsYou: null,
    result: null,
    createdAt: new Date().toISOString(),
    exchange: { id: "x_chain1", asker: LEAD, depth: 1, chain: [LEAD, BUILDER], origin: "user" },
    ...(opts.chain ? { chain: newChain({}) } : {}),
  } as unknown as Task;
  rt.store.require(BUILDER).tasks.tasks.push(task);
  rt.roles.set("thr_worker", { slug: BUILDER, role: "worker", ref: task.ref });
  rt.store.require(LEAD).exchanges.items.push({
    id: "x_chain1",
    to: BUILDER,
    text: "work continuously",
    depth: 1,
    chain: [LEAD, BUILDER],
    wake: true,
    state: "sent",
    askedAt: new Date().toISOString(),
    results: 0,
    due: Date.now() + 1_800_000,
    root: "x_fixture",
    visited: [],
  });
  await rt.store.saveTasks(BUILDER);
  const onOutcome = (rt as unknown as { onWorkerOutcome: Outcome }).onWorkerOutcome.bind(rt);
  let turn = 0;
  const ends = (text: string) =>
    rt.store.run(BUILDER, () =>
      onOutcome(BUILDER, task, {
        turnId: `u${++turn}`,
        status: "completed",
        text,
        error: null,
        seq: 5 + turn,
        ranMs: 1,
      } as TurnOutcome),
    );
  const progress = (line: string, at: number) =>
    rt.store.run(BUILDER, () => reportProgress(rt, BUILDER, task, line, at));
  const leadLines = async () => {
    await drainReturns(rt);
    const view = rt.store.view(LEAD);
    return {
      results: view.filter((e) => e.kind === "user").length,
      relays: view.filter((e) => e.kind === "relay").length,
    };
  };
  const goOns = () => sends.filter((s) => s.threadId === "thr_worker" && /Go on/.test(s.text));
  return { rt, task, sends, deskTurns, ends, progress, leadLines, goOns };
}

const FINAL =
  "STATUS: done\nDid everything possible without new decisions: 14 releases. The rest waits on decisions, so I end the run.";

test("reproduces 01.12: without a standing order the run's result ends the chain; nobody takes the next item", async () => {
  const w = await world({ chain: false });
  await w.progress("B-168 step 3 shipped in v0.2.61", Date.now());
  await w.ends(FINAL);
  expect(w.task.state).toBe("done");
  expect(w.goOns()).toHaveLength(0);
  expect(w.deskTurns).toEqual([]);
});

test("with a standing order a run with finished items goes straight on in the same thread, keeping grants and asker", async () => {
  const w = await world({ chain: true });
  await w.progress("B-168 step 3 shipped in v0.2.61", Date.now());
  await w.ends(FINAL);
  expect(w.goOns()).toHaveLength(1);
  expect(w.goOns()[0]?.text).toContain("run 2");
  expect(w.task.state).toBe("running");
  expect(w.task.revision).toBe(7);
  expect(w.task.authorised).toEqual(["push main"]);
  expect(w.task.exchange?.asker).toBe(LEAD);
  // No front-desk turn, and the asker gets lines without a turn of its own.
  expect(w.deskTurns).toEqual([]);
  const lead = await w.leadLines();
  expect(lead.results).toBe(0);
  expect(lead.relays).toBe(2);
});

test("a run that finished nothing backs off 30 min, then 2 h, then pauses and tells the asker once", async () => {
  const w = await world({ chain: true });
  const t0 = Date.now();
  await w.ends(FINAL);
  // Not at once: no hot loop.
  expect(w.goOns()).toHaveLength(0);
  expect(w.task.chain?.idle).toBe(1);
  expect(Date.parse(w.task.chain?.nextAt as string) - t0).toBeGreaterThanOrEqual(
    CHAIN_BACKOFF_MS[0],
  );
  expect((await w.leadLines()).results).toBe(1);
  await w.rt.store.run(BUILDER, () => w.rt.watchTasks(BUILDER, t0 + 29 * 60_000));
  expect(w.goOns()).toHaveLength(0);
  await w.rt.store.run(BUILDER, () => w.rt.watchTasks(BUILDER, t0 + 31 * 60_000));
  expect(w.goOns()).toHaveLength(1);
  expect(w.goOns()[0]?.text).toContain("finished no item");
  expect(w.task.state).toBe("running");
  await w.ends(FINAL);
  expect(w.task.chain?.idle).toBe(2);
  const second = Date.parse(w.task.chain?.nextAt as string) - Date.now();
  expect(Math.round(second / 60_000)).toBe(120);
  await w.rt.store.run(BUILDER, () => w.rt.watchTasks(BUILDER, Date.now() + 121 * 60_000));
  expect(w.goOns()).toHaveLength(2);
  await w.ends(FINAL);
  expect(w.task.chain?.pausedAt).toBeTruthy();
  expect(w.task.state).toBe("done");
  const notices = w.rt.store.view(BUILDER).filter((e) => e.kind === "notice");
  expect(JSON.stringify(notices)).toContain("standing order is paused");
  await w.rt.store.run(BUILDER, () => w.rt.watchTasks(BUILDER, Date.now() + 10 * 3_600_000));
  expect(w.goOns()).toHaveLength(2);
});

test("a run with progress after an idle one resets the backoff", () => {
  const task = { state: "done", progress: { count: 0, lastAt: null }, chain: newChain({}) };
  const t = task as unknown as Task;
  expect(chainAfterRun(t)?.kind).toBe("later");
  task.progress.count = 2;
  expect(chainAfterRun(t)?.kind).toBe("now");
  expect(t.chain?.idle).toBe(0);
  expect(chainAfterRun({ ...t, state: "failed" } as Task)).toBeNull();
});

test("stop ends the standing order, also while it waits between runs", async () => {
  const w = await world({ chain: true });
  await w.ends(FINAL);
  expect(w.task.chain?.nextAt).toBeTruthy();
  await w.rt.store.run(BUILDER, () => stopTask(w.rt, BUILDER, w.task.ref));
  expect(w.task.chain).toBeNull();
  await w.rt.store.run(BUILDER, () => w.rt.watchTasks(BUILDER, Date.now() + 3 * 3_600_000));
  expect(w.goOns()).toHaveLength(0);
});

test("a follow-up with chain on starts or resumes the order and carries its rule; chain off ends it", async () => {
  const w = await world({ chain: false });
  await w.ends(FINAL);
  await w.rt.store.run(BUILDER, () =>
    tellTask(w.rt, BUILDER, {
      ref: w.task.ref,
      message: "Work continuously",
      mode: "queue",
      chain: true,
    }),
  );
  expect(w.task.chain?.runs).toBe(0);
  expect(w.sends.at(-1)?.text).toContain(CHAIN_BRIEF_LINE);
  await w.progress("item 1 done", Date.now());
  await w.ends(FINAL);
  expect(w.goOns()).toHaveLength(1);
  await w.rt.store.run(BUILDER, () =>
    tellTask(w.rt, BUILDER, {
      ref: w.task.ref,
      message: "Finish this one",
      mode: "queue",
      chain: false,
    }),
  );
  expect(w.task.chain).toBeNull();
});
