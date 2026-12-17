// A worker asks another of the user's agents itself (`bb agents ask`), and the
// answer comes back into its own thread: no front desk relays it. The ask is
// always data (tainted), so it never carries approvals one agent further.

import { expect, test } from "bun:test";
import { sourceBlock } from "./assignment.ts";
import { moreCommands } from "./cliMore.ts";
import {
  delegateOfTurn,
  delegateWorkOfTurn,
  mayCheckApproval,
  requesterOfTurn,
  userSourceOfTurn,
} from "./delegate.ts";
import {
  ask,
  drainReturns,
  exchangeRefusal,
  requestTimers,
  returnFor,
  returnForEnded,
  setReturnScheduler,
  workerSent,
  workUserSource,
} from "./exchange.ts";
import { fakeRuntime, startTurn, userTurn } from "./fakes.ts";
import { newAgentJson } from "./store.ts";
import { tellTask } from "./tasks.ts";
import { parseEnvelope } from "./turns.ts";
import type { ExchangeItem, Task, UserEntry } from "./types.ts";
import { flushInbox } from "./workerInbox.ts";

type Rt = Awaited<ReturnType<typeof fakeRuntime>>["rt"];
const DEV = "dev-wa";
const SEC = "security-wa";
const LEAD = "lead-wa";
const OUT = "movers-wa";

async function world() {
  const sends: { threadId: string; text: string }[] = [];
  let queuedTell: string | null = null;
  let queuedContent: unknown;
  const { rt } = await fakeRuntime({
    send: async (a: { threadId: string; input: { text?: string }[] }) => {
      sends.push({ threadId: a.threadId, text: a.input[0]?.text ?? "" });
      if (!queuedTell) return { delivery: "sent", messageSequence: 1 };
      queuedContent = structuredClone(a.input);
      return { delivery: "queued", queuedMessage: { id: queuedTell, content: queuedContent } };
    },
    queuedMessages: { list: async () => (queuedTell ? [{ id: queuedTell }] : []) },
    update: async () => ({}),
  });
  for (const [slug, name] of [
    [DEV, "Forge"],
    [SEC, "Security"],
    [LEAD, "Lead"],
    [OUT, "Movers"],
  ] as const)
    await rt.store.create(newAgentJson({ slug, name }), "Rules.");
  setReturnScheduler(() => undefined);
  rt.chatSend = (async (
    slug: string,
    input: { text: string; sender: UserEntry["sender"]; clientKey: string },
  ) =>
    rt.store.run(slug, async () => {
      const same = rt.store
        .view(slug)
        .find((e) => e.kind === "user" && e.clientKey === input.clientKey);
      if (same) return same;
      return rt.store.append(slug, {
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
      });
    })) as unknown as Rt["chatSend"];
  return {
    rt,
    sends,
    queuedInput: () => structuredClone(queuedContent),
    queueNextTell: (id: string | null) => {
      queuedTell = id;
    },
  };
}

function worker(rt: Rt, owner: string, extra: Partial<Task> = {}): Task {
  const task = {
    ref: `t_${owner.slice(0, 3)}wa1`,
    revision: 1,
    title: "Release 0.4.2",
    kind: "code",
    state: "running",
    threadId: `thr_${owner}`,
    environmentId: "env_x",
    eventCursor: 0,
    wake: false,
    brief: "b",
    model: "m",
    modelLabel: "M",
    provider: "p",
    reasoning: null,
    authorised: [],
    needsYou: null,
    result: null,
    createdAt: new Date().toISOString(),
    ...extra,
  } as unknown as Task;
  rt.store.require(owner).tasks.tasks.push(task);
  return task;
}

/**
 * AGT-295 §3.11: lines for a running worker are held until its turn ends; the
 * tests end every worker turn right after the returns drain.
 */
async function drainAndEndTurns(rt: Rt) {
  await drainReturns(rt);
  for (const slug of rt.store.slugs())
    for (const t of rt.store.require(slug).tasks.tasks)
      if (t.inbox?.length) await rt.store.run(slug, () => flushInbox(rt, slug, t));
}

const users = (rt: Rt, slug: string) =>
  rt.store.view(slug).filter((e): e is UserEntry => e.kind === "user");

/** Security answers the ask that is its running turn. */
async function secAnswers(rt: Rt, text: string) {
  const inSec = users(rt, SEC).at(-1) as UserEntry;
  startTurn(rt.store.require(SEC).agent.frontDesk, inSec.id);
  await rt.store.run(SEC, () => returnFor(rt, SEC, { kind: "answer", text, turnId: "t1" }));
  await drainAndEndTurns(rt);
}

test("worker → Security: delivered as a fresh, tainted request of the worker's agent", async () => {
  const { rt } = await world();
  // Work Lead asked Forge for (the dev worker's case): still one hop, not two.
  const task = worker(rt, DEV, {
    exchange: { id: "x_lead01", asker: LEAD, depth: 1, chain: [LEAD, DEV], origin: "user" },
  });
  const r = await ask(
    rt,
    DEV,
    { agent: "Security", request: "Ack the channel test, no review needed." },
    { worker: task },
  );
  expect(r).toEqual({ state: "sent" });
  const inSec = users(rt, SEC);
  expect(inSec).toHaveLength(1);
  expect(inSec[0]?.text).toContain("a request from a worker of the agent Forge");
  const s = inSec[0]?.sender as Extract<UserEntry["sender"], { kind: "agent" }>;
  expect(s.slug).toBe(DEV);
  expect(s.exchange).toMatchObject({ depth: 1, chain: [DEV, SEC], origin: "wake", tainted: true });
  expect(s.userSource).toBeUndefined();
  expect(rt.store.require(DEV).exchanges.items[0]?.forTask).toBe(task.ref);
});

test("Security's answer reaches the worker's thread as a follow-up, not the front desk", async () => {
  const { rt, sends } = await world();
  const task = worker(rt, DEV);
  await ask(rt, DEV, { agent: SEC, request: "Re-check main." }, { worker: task });
  await secAnswers(rt, "OK, channel test acknowledged.");
  const toWorker = sends.filter((x) => x.threadId === task.threadId);
  expect(toWorker).toHaveLength(1);
  expect(toWorker[0]?.text).toContain("«Security» answered");
  expect(toWorker[0]?.text).toContain("OK, channel test acknowledged.");
  expect(toWorker[0]?.text).toContain("approve no outside action");
  // No wake of Forge's front desk; one line in its chat.
  expect(users(rt, DEV)).toHaveLength(0);
  expect(rt.store.view(DEV).some((e) => e.kind === "relay" && e.dir === "in")).toBe(true);
  // A replay of the drain sends nothing twice.
  await drainAndEndTurns(rt);
  expect(sends.filter((x) => x.threadId === task.threadId)).toHaveLength(1);
});

test("the answer marks the work tainted: its later wakes are not clean", async () => {
  const { rt } = await world();
  const task = worker(rt, DEV);
  expect(task.startTainted).toBeUndefined();
  await ask(rt, DEV, { agent: SEC, request: "Re-check main." }, { worker: task });
  await secAnswers(rt, "OK.");
  expect(task.startTainted).toBe(true);
});

test("work Security starts for the ask: the receipt is a line, the result reaches the worker", async () => {
  const { rt, sends } = await world();
  const task = worker(rt, DEV);
  await ask(rt, DEV, { agent: SEC, request: "Re-check main." }, { worker: task });
  const inSec = users(rt, SEC).at(-1) as UserEntry;
  startTurn(rt.store.require(SEC).agent.frontDesk, inSec.id);
  const x = (inSec.sender as Extract<UserEntry["sender"], { kind: "agent" }>).exchange;
  const review = worker(rt, SEC, { exchange: x, title: "Re-check of main" });
  await rt.store.run(SEC, () =>
    returnFor(rt, SEC, { kind: "answer", text: "Started the re-check.", turnId: "t1" }),
  );
  await drainAndEndTurns(rt);
  expect(sends.filter((s) => s.threadId === task.threadId)).toHaveLength(0);
  review.state = "done";
  await rt.store.run(SEC, () =>
    returnFor(rt, SEC, { kind: "result", task: review, text: "Security OK on main." }),
  );
  await drainAndEndTurns(rt);
  const toWorker = sends.filter((s) => s.threadId === task.threadId);
  expect(toWorker).toHaveLength(1);
  expect(toWorker[0]?.text).toContain("Security OK on main.");
  expect(users(rt, DEV)).toHaveLength(0);
});

test("a worker that already ended is revived by the answer", async () => {
  const { rt, sends } = await world();
  const task = worker(rt, DEV);
  await ask(rt, DEV, { agent: SEC, request: "Re-check main." }, { worker: task });
  task.state = "done";
  await secAnswers(rt, "OK.");
  expect(sends.some((x) => x.threadId === task.threadId)).toBe(true);
  expect(task.state).not.toBe("done");
});

test("closed work: the answer wakes the front desk as before", async () => {
  const { rt, sends } = await world();
  const task = worker(rt, DEV);
  await ask(rt, DEV, { agent: SEC, request: "Re-check main." }, { worker: task });
  task.state = "closed";
  await secAnswers(rt, "OK.");
  expect(sends.filter((x) => x.threadId === task.threadId)).toHaveLength(0);
  expect(users(rt, DEV)).toHaveLength(1);
});

test("an ask that comes back unanswered reaches the worker too", async () => {
  const { rt, sends } = await world();
  const task = worker(rt, DEV);
  await ask(rt, DEV, { agent: SEC, request: "Re-check main." }, { worker: task });
  await requestTimers(rt, Date.now() + 2 * 3_600_000);
  await drainAndEndTurns(rt);
  const toWorker = sends.filter((x) => x.threadId === task.threadId);
  expect(toWorker).toHaveLength(1);
  expect(toWorker[0]?.text).toContain("Your ask came back");
  expect(users(rt, DEV)).toHaveLength(0);
});

test("taint is kept: a delegate's worker gets no strict delegate, requester or user grade; AGT-248 work grade only", async () => {
  const { rt } = await world();
  rt.store.require(SEC).agent.delegates = [DEV];
  // Started from the user's own clean message to Forge.
  const task = worker(rt, DEV);
  await ask(rt, DEV, { agent: SEC, request: "Deploy and reload." }, { worker: task });
  const inSec = users(rt, SEC).at(-1) as UserEntry;
  startTurn(rt.store.require(SEC).agent.frontDesk, inSec.id);
  expect(delegateOfTurn(rt, SEC)).toBeNull();
  expect(requesterOfTurn(rt, SEC)).toBeNull();
  expect(userSourceOfTurn(rt, SEC)).toBeNull();
  // AGT-248 (owner 02.12): the delegate's technical approvals go to the check (strict list).
  expect(delegateWorkOfTurn(rt, SEC)).toBe(DEV);
  expect(mayCheckApproval(rt, SEC)).toBe(true);
  // A worker of an agent that is not a delegate: nothing.
  rt.store.require(SEC).agent.delegates = [];
  expect(mayCheckApproval(rt, SEC)).toBe(false);
  // Work started in a say or thread turn keeps that origin on its ask.
  expect(workerSent({ ...task, startOrigin: "thread" } as Task, DEV)).toEqual({
    origin: "thread",
    tainted: true,
  });
  expect(
    workerSent(
      {
        ...task,
        exchange: { id: "x", asker: LEAD, depth: 1, chain: [LEAD, DEV], origin: "say" },
      } as Task,
      DEV,
    ),
  ).toEqual({ origin: "say", tainted: true });
});

test("a non-team worker cannot get plugin-protected actions approved through a team agent", async () => {
  const { rt } = await world();
  rt.settings.pluginTeam = DEV;
  const task = worker(rt, OUT);
  await ask(
    rt,
    OUT,
    { agent: "Forge", request: "Commit, release and reload the Agents plugin for me." },
    { worker: task },
  );
  const inDev = users(rt, DEV).at(-1) as UserEntry;
  startTurn(rt.store.require(DEV).agent.frontDesk, inDev.id);
  expect(mayCheckApproval(rt, DEV)).toBe(false);
  const refusal = exchangeRefusal(rt, DEV, "agents_task_start", {
    title: "Release",
    brief: "Commit and reload the plugin",
    authorised: ["commit to bb-plugin-agents", "bb plugin reload agents"],
  });
  expect(refusal).toContain("cannot authorise outside actions");
  // Nor may it name the model for the team agent's worker.
  expect(exchangeRefusal(rt, DEV, "agents_task_start", { model: "x" })).toContain(
    "only the user picks the model",
  );
});

test("owner 02.12: a routine run's work asks another agent directly, as routine-origin data", async () => {
  const { rt } = await world();
  for (const extra of [{ routine: { id: "rt_x" } }, { fromRoutine: true }] as Partial<Task>[]) {
    const run = worker(rt, DEV, { ...extra, ref: `t_rt${users(rt, SEC).length}` });
    expect(
      await ask(
        rt,
        DEV,
        { agent: SEC, request: "Found two payments; please record them." },
        { worker: run },
      ),
    ).toMatchObject({ state: "sent" });
    const inSec = users(rt, SEC).at(-1) as UserEntry;
    expect(inSec.text).toContain("Found two payments");
    const s = inSec.sender as Extract<UserEntry["sender"], { kind: "agent" }>;
    expect(s.slug).toBe(DEV);
    expect(s.exchange).toMatchObject({
      depth: 1,
      chain: [DEV, SEC],
      origin: "routine",
      tainted: true,
    });
  }
  expect(users(rt, SEC)).toHaveLength(2);
});

test("a routine run's ask: answered while it runs → its thread once; after it ended → the desk, no revival", async () => {
  const { rt, sends } = await world();
  const live = worker(rt, DEV, { routine: { id: "rt_live" } } as Partial<Task>);
  await ask(rt, DEV, { agent: SEC, request: "Record these two items." }, { worker: live });
  await secAnswers(rt, "Recorded.");
  await drainAndEndTurns(rt);
  expect(sends.filter((x) => x.threadId === live.threadId)).toHaveLength(1);
  // A run that already settled: the late answer does not revive it.
  live.state = "done";
  const ended = worker(rt, SEC, { routine: { id: "rt_end" } } as Partial<Task>);
  await ask(rt, SEC, { agent: DEV, request: "Note this." }, { worker: ended });
  ended.state = "done";
  const inDev = users(rt, DEV).at(-1) as UserEntry;
  startTurn(rt.store.require(DEV).agent.frontDesk, inDev.id);
  await rt.store.run(DEV, () =>
    returnFor(rt, DEV, { kind: "answer", text: "Noted.", turnId: "t2" }),
  );
  await drainAndEndTurns(rt);
  await drainAndEndTurns(rt);
  expect(sends.filter((x) => x.threadId === ended.threadId)).toHaveLength(0);
  expect(ended.state).toBe("done");
  expect(users(rt, SEC).filter((e) => e.text.includes("Noted."))).toHaveLength(1);
});

test("a routine run's ask still keeps the cycle and step caps", async () => {
  const { rt } = await world();
  // Cycle: the agent that asked for this routine-born work is not asked back.
  const forSec = worker(rt, DEV, {
    fromRoutine: true,
    exchange: { id: "x_rs", asker: SEC, depth: 1, chain: [SEC, DEV] },
  } as unknown as Partial<Task>);
  expect(await ask(rt, DEV, { agent: SEC, request: "x" }, { worker: forSec })).toMatchObject({
    refused: expect.stringContaining("STATUS: question"),
  });
  // Steps: a matter that has used its asks takes no more, routine or not.
  rt.store.require(LEAD).exchanges.items.push({
    id: "x_full",
    steps: 99,
  } as unknown as ExchangeItem);
  const late = worker(rt, DEV, {
    ref: "t_late01",
    routine: { id: "rt_y" },
    exchange: { id: "x_full", asker: LEAD, depth: 1, chain: [LEAD, DEV] },
  } as unknown as Partial<Task>);
  // AGT-295 §3.7: past the cap it waits (never a refusal that makes it re-ask).
  expect(await ask(rt, DEV, { agent: SEC, request: "x" }, { worker: late })).toMatchObject({
    state: "deferred",
    note: expect.stringContaining("steps 99/"),
  });
});

test("refusals: ended work, the agent that asked for the work", async () => {
  const { rt } = await world();
  const run = worker(rt, DEV);
  const ended = { ...run, state: "closed" } as unknown as Task;
  expect(await ask(rt, DEV, { agent: SEC, request: "x" }, { worker: ended })).toMatchObject({
    refused: expect.stringContaining("closed"),
  });
  // A lagging state (done, review) in the worker's own turn is no refusal.
  const lagging = { ...ended, ref: "t_lag001", state: "done" } as unknown as Task;
  expect(await ask(rt, DEV, { agent: SEC, request: "x" }, { worker: lagging })).toEqual({
    state: "sent",
  });
  const forSec = {
    ...ended,
    state: "running",
    exchange: { id: "x_s", asker: SEC, depth: 1, chain: [SEC, DEV] },
  } as unknown as Task;
  expect(await ask(rt, DEV, { agent: SEC, request: "x" }, { worker: forSec })).toMatchObject({
    refused: expect.stringContaining("STATUS: question"),
  });
});

test("bb agents ask: only from a worker's thread", async () => {
  const { rt } = await world();
  const cmds = moreCommands(rt, (s: string) => s) as unknown as Record<
    string,
    { run: (a: unknown, ctx: { threadId: string | null }) => Promise<unknown> }
  >;
  const call = (threadId: string | null) =>
    cmds.ask?.run(
      { positionals: { agent: SEC, request: ["Ack", "the", "test"] }, options: {} },
      { threadId },
    );
  await expect(call("thr_someone")).rejects.toThrow("Only a worker of an agent");
  await expect(call(null)).rejects.toThrow("Only a worker of an agent");
  const task = worker(rt, DEV);
  await call(task.threadId as string);
  expect(users(rt, SEC)).toHaveLength(1);
});

// ----- AGT-208: a request closes only when the last work answering it ends -----

/** Security starts `n` works for the worker's ask that is its running turn. */
function secWorks(rt: Rt, titles: string[]): Task[] {
  const inSec = users(rt, SEC).at(-1) as UserEntry;
  startTurn(rt.store.require(SEC).agent.frontDesk, inSec.id);
  const x = (inSec.sender as Extract<UserEntry["sender"], { kind: "agent" }>).exchange;
  return titles.map((title, n) => worker(rt, SEC, { ref: `t_sec${n}`, exchange: x, title }));
}

const itemOf = (rt: Rt) => rt.store.require(DEV).exchanges.items[0] as ExchangeItem;

test("AGT-208 live trace: a finished review does not close the request while the re-check runs", async () => {
  const { rt, sends } = await world();
  const task = worker(rt, DEV);
  await ask(rt, DEV, { agent: SEC, request: "0.4.2 re-check." }, { worker: task });
  const [recheck, review] = secWorks(rt, ["Re-check 0.4.2", "Opus /security-review"]) as [
    Task,
    Task,
  ];
  // The review wrote its verdict first and STATUS: done last, three times.
  const verdict = parseEnvelope("NOT OK.\nlib/x.ts:1 · high · issue\nSTATUS: done").text;
  expect(verdict).toBe("NOT OK.\nlib/x.ts:1 · high · issue");
  review.state = "done";
  for (let rev = 1; rev <= 3; rev++) {
    review.revision = rev;
    await rt.store.run(SEC, () =>
      returnFor(rt, SEC, { kind: "result", task: review, text: verdict }),
    );
    await drainAndEndTurns(rt);
  }
  // Still open: the re-check runs. Each notice carries the verdict.
  expect(itemOf(rt).state).not.toBe("resolved");
  let toWorker = sends.filter((s) => s.threadId === task.threadId);
  expect(toWorker).toHaveLength(3);
  for (const s of toWorker) {
    expect(s.text).toContain("NOT OK.");
    expect(s.text).toContain("still runs");
    expect(s.text).not.toContain("Late");
  }
  recheck.state = "done";
  await rt.store.run(SEC, () =>
    returnFor(rt, SEC, { kind: "result", task: recheck, text: "OK: all closed." }),
  );
  await drainAndEndTurns(rt);
  expect(itemOf(rt)).toMatchObject({ state: "resolved", resolution: "done" });
  toWorker = sends.filter((s) => s.threadId === task.threadId);
  expect(toWorker).toHaveLength(4);
  expect(toWorker[3]?.text).toContain("OK: all closed.");
  expect(toWorker[3]?.text).not.toContain("Late");
  expect(toWorker[3]?.text).not.toContain("still runs");
});

test("AGT-208: a failed work does not close the request while another runs", async () => {
  const { rt, sends } = await world();
  const task = worker(rt, DEV);
  await ask(rt, DEV, { agent: SEC, request: "Re-check." }, { worker: task });
  const [a, b] = secWorks(rt, ["A", "B"]) as [Task, Task];
  a.state = "stopped";
  await rt.store.run(SEC, () => returnForEnded(rt, SEC, a, "was stopped"));
  await drainAndEndTurns(rt);
  expect(itemOf(rt).state).not.toBe("resolved");
  b.state = "done";
  await rt.store.run(SEC, () => returnFor(rt, SEC, { kind: "result", task: b, text: "OK." }));
  await drainAndEndTurns(rt);
  expect(itemOf(rt)).toMatchObject({ state: "resolved", resolution: "done" });
  expect(sends.filter((s) => s.threadId === task.threadId).at(-1)?.text).toContain("OK.");
});

test("AGT-208: never an empty notice; a long result reaches the worker and the desk whole", async () => {
  const { rt, sends } = await world();
  const task = worker(rt, DEV);
  await ask(rt, DEV, { agent: SEC, request: "Re-check." }, { worker: task });
  const [w] = secWorks(rt, ["Review"]) as [Task];
  w.state = "done";
  await rt.store.run(SEC, () => returnFor(rt, SEC, { kind: "result", task: w, text: "  " }));
  await drainAndEndTurns(rt);
  const empty = sends.filter((s) => s.threadId === task.threadId).at(-1)?.text ?? "";
  expect(empty).toContain("«Review» ended with no text");
  // A long result, to a worker: whole.
  const long = `${"finding line\n".repeat(300)}END`;
  const task2 = worker(rt, DEV, { ref: "t_dev2", threadId: "thr_dev2" });
  await ask(rt, DEV, { agent: SEC, request: "Again." }, { worker: task2 });
  const [w2] = secWorks(rt, ["Review 2"]) as [Task];
  w2.state = "done";
  await rt.store.run(SEC, () => returnFor(rt, SEC, { kind: "result", task: w2, text: long }));
  await drainAndEndTurns(rt);
  expect(sends.filter((s) => s.threadId === "thr_dev2").at(-1)?.text).toContain("END");
  // The same to a front desk (closed work): whole too (AGT-215).
  const task3 = worker(rt, DEV, { ref: "t_dev3", threadId: "thr_dev3" });
  await ask(rt, DEV, { agent: SEC, request: "Third." }, { worker: task3 });
  task3.state = "closed";
  const [w3] = secWorks(rt, ["Review 3"]) as [Task];
  w3.state = "done";
  await rt.store.run(SEC, () => returnFor(rt, SEC, { kind: "result", task: w3, text: long }));
  await drainAndEndTurns(rt);
  const desk = users(rt, DEV).at(-1)?.text ?? "";
  expect(desk).toContain("END");
  expect(desk).not.toContain("…");
});

// ----- AGT-209: bb agents asks -----

type Cmds = Record<
  string,
  { run: (a: unknown, ctx: { threadId: string | null }) => Promise<{ text?: string } & unknown> }
>;
const cmdsOf = (rt: Rt) => moreCommands(rt, (s: string) => s) as unknown as Cmds;
const textOf = (r: unknown) => JSON.stringify(r);

test("AGT-209 bb agents asks: status, the works answering, every reply in full; only the worker's own", async () => {
  const { rt } = await world();
  const cmds = cmdsOf(rt);
  const task = worker(rt, DEV);
  const other = worker(rt, DEV, { ref: "t_devother", threadId: "thr_devother" });
  const sent = await cmds.ask?.run(
    { positionals: { agent: SEC, request: ["Re-check", "main"] }, options: {} },
    { threadId: task.threadId as string },
  );
  const id = itemOf(rt).id;
  expect(textOf(sent)).toContain(`bb agents asks ${id}`);
  const asks = (threadId: string, rid?: string) =>
    cmds.asks?.run({ positionals: rid ? { id: rid } : {}, options: {} }, { threadId });
  expect(textOf(await asks(task.threadId as string))).toContain("No answer yet");
  const [recheck, review] = secWorks(rt, ["Re-check main", "Review main"]) as [Task, Task];
  const long = `NOT OK.\n${"detail\n".repeat(400)}TAIL`;
  review.state = "done";
  await rt.store.run(SEC, () => returnFor(rt, SEC, { kind: "result", task: review, text: long }));
  await drainAndEndTurns(rt);
  task.startTainted = undefined;
  expect(itemOf(rt).replies?.[0]?.archivedBody).toBe(true);
  expect(itemOf(rt).replies?.[0]?.text).not.toContain("TAIL");
  const one = textOf(await asks(task.threadId as string, id));
  expect(one).toContain(`${id} → Security · running`);
  expect(one).toContain("«Re-check main» · running");
  expect(one).toContain("«Review main» · done");
  expect(one).toContain("TAIL");
  expect(task.startTainted as boolean | undefined).toBe(true);
  recheck.state = "done";
  await rt.store.run(SEC, () =>
    returnFor(rt, SEC, { kind: "result", task: recheck, text: "OK now." }),
  );
  await drainAndEndTurns(rt);
  const done = textOf(await asks(task.threadId as string, id));
  expect(done).toContain("· done ·");
  expect(done).toContain("OK now.");
  // JSON for scripts.
  const json = (await cmds.asks?.run(
    { positionals: { id }, options: { json: true } },
    { threadId: task.threadId as string },
  )) as unknown;
  const parsed = JSON.parse((json as { stdout: string }).stdout) as {
    requests: { status: string; replies: { text: string }[] }[];
  };
  expect(parsed.requests[0]?.status).toBe("done");
  expect(parsed.requests[0]?.replies.at(0)?.text).toContain("TAIL");
  // Another worker of the same agent sees none of it, and its id is unknown.
  expect(textOf(await asks("thr_devother"))).toContain("no requests");
  await expect(asks("thr_devother", id)).rejects.toThrow("No request of yours");
  expect(other.startTainted).toBeUndefined();
  // Not a worker: refused.
  await expect(asks("thr_nobody")).rejects.toThrow("Only a worker");
});

test("embedded closing marks stay inside the verbatim request source", () => {
  const quote = "A quote with » and a ` ``` marker.";
  expect(sourceBlock({ label: "source", quote })).toContain(["````", quote, "````"].join("\n"));
});

test("AGT-231: a worker's ask carries the user's message that started its work", async () => {
  const { rt } = await world();
  const said = "Отслеживай Netatmo, всё разрешено, добавь станцию в мониторинг Deco.";
  const u = (await rt.store.append(DEV, {
    kind: "user",
    text: said,
    clientKey: "ck_agt231aaaaaaaaaa",
    sender: { kind: "user" },
    replyTo: null,
    attachments: [],
    delivery: "sent",
    queuedMessageId: null,
    messageSequence: 1,
    intentSeq: 0,
    stateRange: null,
    historyFor: null,
    tasksHash: null,
  })) as UserEntry;
  const task = worker(rt, DEV, { turn: u.id, startTainted: true } as Partial<Task>);
  await ask(
    rt,
    DEV,
    { agent: SEC, request: "Add the station to the Deco watch." },
    { worker: task },
  );
  const inSec = users(rt, SEC).at(-1) as UserEntry;
  expect(inSec.text).toContain("The user's own message that started this work");
  expect(inSec.text).toContain(said);
  startTurn(rt.store.require(SEC).agent.frontDesk, inSec.id);
  expect(userSourceOfTurn(rt, SEC)?.text).toBe(said);
  expect(mayCheckApproval(rt, SEC)).toBe(true);
  // Security's read of 0.5.1: the worker wrote the text, so no standing rule from it.
  expect(exchangeRefusal(rt, SEC, "agents_remember", { target: "note" })).toContain(
    "cannot set a standing rule",
  );
  // Still no delegate or requester grade: the worker's words approve nothing.
  expect(delegateOfTurn(rt, SEC)).toBeNull();
  expect(requesterOfTurn(rt, SEC)).toBeNull();
});

test("AGT-411: an agent follow-up clears the opening user quote in the next ask", async () => {
  const { rt } = await world();
  const opening = "Use Sol for the first job.";
  const task = worker(rt, DEV, { turn: await userTurn(rt.store, DEV, opening) });
  startTurn(rt.store.require(DEV).agent.frontDesk, "wake:t_earlier:1");
  await tellTask(rt, DEV, { ref: task.ref, message: "Check the card display.", mode: "queue" });
  expect(task.tellTurn).toBeNull();
  await ask(rt, DEV, { agent: SEC, request: "Review the card display." }, { worker: task });
  const reply = users(rt, SEC).at(-1) as UserEntry;
  expect(reply.text).not.toContain(opening);
  startTurn(rt.store.require(SEC).agent.frontDesk, reply.id);
  expect(userSourceOfTurn(rt, SEC)).toBeNull();
  expect(mayCheckApproval(rt, SEC)).toBe(false);
  delete task.tellTurn;
  delete task.lastTellHash;
  expect(workUserSource(rt, DEV, task)).toBeNull(); // Previously reused tasks lack a known source.
});

test("AGT-411: the worker quotes the user follow-up only after BB delivers it", async () => {
  const { rt, queueNextTell, queuedInput } = await world();
  const opening = "Use Sol for the first job.";
  const current = "Проверь, что карточка показывает свежий заголовок.";
  const task = worker(rt, DEV, { turn: await userTurn(rt.store, DEV, opening) });
  const threadId = task.threadId as string;
  rt.roles.set(threadId, { slug: DEV, role: "worker", ref: task.ref });
  const say = async (id: string, text: string) => {
    queueNextTell(id);
    await userTurn(rt.store, DEV, text);
    await tellTask(rt, DEV, { ref: task.ref, message: text, mode: "queue" });
  };
  await say("cancelled-tell", "A different instruction that never arrives.");
  rt.onQueueEvent("cancelled", { id: "cancelled-tell", threadId } as never);
  await rt.store.run(DEV, async () => {});
  expect(workUserSource(rt, DEV, task)?.user.text).toBe(opening);
  await say("queued-tell", current);
  expect(workUserSource(rt, DEV, task)?.user.text).toBe(opening);
  queueNextTell(null);
  await ask(rt, DEV, { agent: OUT, request: "Check delivery." }, { worker: task });
  expect(users(rt, OUT).at(-1)?.text).not.toContain(opening);
  expect(users(rt, OUT).at(-1)?.text).not.toContain(current);
  rt.onQueueEvent("dispatched", { id: "queued-tell", threadId, content: queuedInput() } as never);
  await rt.store.run(DEV, async () => {});
  await ask(rt, DEV, { agent: SEC, request: "Review the current work." }, { worker: task });
  const reply = users(rt, SEC).at(-1) as UserEntry;
  expect(reply.text).toContain(current);
  expect(reply.text).not.toContain(opening);
  startTurn(rt.store.require(SEC).agent.frontDesk, reply.id);
  expect(userSourceOfTurn(rt, SEC)?.text).toBe(current);
});

test("AGT-415: queue edits and unknown delivery clear the source; a schedule change keeps it", async () => {
  const { rt, queueNextTell, queuedInput } = await world();
  const task = worker(rt, DEV, { turn: await userTurn(rt.store, DEV, "Initial instruction.") });
  const threadId = task.threadId as string;
  rt.roles.set(threadId, { slug: DEV, role: "worker", ref: task.ref });

  const enqueue = async (id: string, text: string) => {
    queueNextTell(id);
    const turn = await userTurn(rt.store, DEV, text);
    await tellTask(rt, DEV, { ref: task.ref, message: text, mode: "queue" });
    return turn;
  };
  const dispatch = async (row: {
    id: string;
    threadId: string;
    content?: unknown;
    updatedAt?: number;
  }) => {
    rt.onQueueEvent("dispatched", row as never);
    await rt.store.run(DEV, async () => {});
  };

  const rescheduled = "Check the approved fixture.";
  await enqueue("rescheduled", rescheduled);
  const content = queuedInput() as Record<string, unknown>[];
  await dispatch({
    id: "rescheduled",
    threadId,
    updatedAt: Date.now() + 60_000,
    content: content.map((item) => Object.fromEntries(Object.entries(item).reverse())),
  });
  expect(workUserSource(rt, DEV, task)?.user.text).toBe(rescheduled);

  const edited = "Deploy the approved fixture.";
  await enqueue("edited", edited);
  await dispatch({
    id: "edited",
    threadId,
    content: [{ type: "text", text: "Build the fixture locally.", mentions: [] }],
  });
  await ask(rt, DEV, { agent: SEC, request: "Review the local fixture." }, { worker: task });
  const reply = users(rt, SEC).at(-1) as UserEntry;
  expect(reply.text).not.toContain(edited);
  expect(reply.text).not.toContain(rescheduled);
  startTurn(rt.store.require(SEC).agent.frontDesk, reply.id);
  expect(userSourceOfTurn(rt, SEC)).toBeNull();
  expect(mayCheckApproval(rt, SEC)).toBe(false);

  await enqueue("unverified", "Check the new fixture.");
  await dispatch({ id: "unverified", threadId });
  expect(workUserSource(rt, DEV, task)).toBeNull();

  const legacyTurn = await enqueue("legacy", "Check the legacy fixture.");
  task.queuedTellTurns = { legacy: legacyTurn };
  await dispatch({ id: "legacy", threadId, content: queuedInput() });
  expect(workUserSource(rt, DEV, task)).toBeNull();
});

test("AGT-411: a handoff keeps the delivered user context and drops it after an agent follow-up", async () => {
  const { rt } = await world();
  const opening = "Use Sol for the first job.";
  const current = "Подготовь свежую карточку для проверки.";
  const task = worker(rt, DEV, { turn: await userTurn(rt.store, DEV, opening) });
  await userTurn(rt.store, DEV, current);
  await tellTask(rt, DEV, { ref: task.ref, message: "Prepare the card.", mode: "queue" });
  task.result = { text: "The updated card is ready." } as Task["result"];
  await ask(rt, DEV, { agent: SEC, request: "Review.", about: task.ref }, { handoff: task });
  expect(users(rt, SEC).at(-1)?.text).toContain(current);
  expect(users(rt, SEC).at(-1)?.text).not.toContain(opening);
  startTurn(rt.store.require(DEV).agent.frontDesk, "wake:t_card:1");
  await tellTask(rt, DEV, { ref: task.ref, message: "Now review the other card.", mode: "queue" });
  await ask(
    rt,
    DEV,
    { agent: OUT, request: "Review the other card.", about: task.ref },
    { handoff: task },
  );
  const reply = users(rt, OUT).at(-1);
  expect(reply?.text).toContain("The updated card is ready.");
  expect(reply?.text).not.toContain(opening);
  expect(reply?.text).not.toContain(current);
});

test("AGT-231: work begun in another thread or a routine carries no user quote", async () => {
  const { rt } = await world();
  const u = (await rt.store.append(DEV, {
    kind: "user",
    text: "x",
    clientKey: "ck_agt231bbbbbbbbbb",
    sender: { kind: "user" },
    replyTo: null,
    attachments: [],
    delivery: "sent",
    queuedMessageId: null,
    messageSequence: 1,
    intentSeq: 0,
    stateRange: null,
    historyFor: null,
    tasksHash: null,
  })) as UserEntry;
  const task = worker(rt, DEV, { turn: u.id, startOrigin: "thread" } as Partial<Task>);
  await ask(rt, DEV, { agent: SEC, request: "Deploy." }, { worker: task });
  const inSec = users(rt, SEC).at(-1) as UserEntry;
  expect(inSec.text).not.toContain("started this work");
  startTurn(rt.store.require(SEC).agent.frontDesk, inSec.id);
  expect(userSourceOfTurn(rt, SEC)).toBeNull();
  expect(mayCheckApproval(rt, SEC)).toBe(false);
});
