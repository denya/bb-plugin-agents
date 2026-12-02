// A worker asks another of the user's agents itself (`bb agents ask`), and the
// answer comes back into its own thread: no front desk relays it. The ask is
// always data (tainted), so it never carries approvals one agent further.

import { expect, test } from "bun:test";
import { moreCommands } from "./cliMore.ts";
import { delegateOfTurn, mayCheckApproval, requesterOfTurn, userSourceOfTurn } from "./delegate.ts";
import {
  ask,
  drainReturns,
  exchangeRefusal,
  requestTimers,
  returnFor,
  setReturnScheduler,
  workerSent,
} from "./exchange.ts";
import { fakeRuntime, startTurn } from "./fakes.ts";
import { newAgentJson } from "./store.ts";
import type { Task, UserEntry } from "./types.ts";

type Rt = Awaited<ReturnType<typeof fakeRuntime>>["rt"];
const DEV = "dev-wa";
const SEC = "security-wa";
const LEAD = "lead-wa";
const OUT = "movers-wa";

async function world() {
  const sends: { threadId: string; text: string }[] = [];
  const { rt } = await fakeRuntime({
    send: async (a: { threadId: string; input: { text?: string }[] }) => {
      sends.push({ threadId: a.threadId, text: a.input[0]?.text ?? "" });
      return { delivery: "sent", messageSequence: 1 };
    },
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
  return { rt, sends };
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

const users = (rt: Rt, slug: string) =>
  rt.store.view(slug).filter((e): e is UserEntry => e.kind === "user");

/** Security answers the ask that is its running turn. */
async function secAnswers(rt: Rt, text: string) {
  const inSec = users(rt, SEC).at(-1) as UserEntry;
  startTurn(rt.store.require(SEC).agent.frontDesk, inSec.id);
  await rt.store.run(SEC, () => returnFor(rt, SEC, { kind: "answer", text, turnId: "t1" }));
  await drainReturns(rt);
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
  await drainReturns(rt);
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
  await drainReturns(rt);
  expect(sends.filter((s) => s.threadId === task.threadId)).toHaveLength(0);
  review.state = "done";
  await rt.store.run(SEC, () =>
    returnFor(rt, SEC, { kind: "result", task: review, text: "Security OK on main." }),
  );
  await drainReturns(rt);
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
  await drainReturns(rt);
  const toWorker = sends.filter((x) => x.threadId === task.threadId);
  expect(toWorker).toHaveLength(1);
  expect(toWorker[0]?.text).toContain("Your ask came back");
  expect(users(rt, DEV)).toHaveLength(0);
});

test("taint is kept: even a delegate's worker gets no delegate, requester or user grade", async () => {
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

test("refusals: routine work, ended work, the agent that asked for the work", async () => {
  const { rt } = await world();
  const run = worker(rt, DEV, { fromRoutine: true } as Partial<Task>);
  expect(await ask(rt, DEV, { agent: SEC, request: "x" }, { worker: run })).toMatchObject({
    refused: expect.stringContaining("routine run"),
  });
  const ended = { ...run, fromRoutine: undefined, state: "closed" } as unknown as Task;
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
