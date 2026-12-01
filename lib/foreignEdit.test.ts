// B-174: a change to running work from an agent that did not request it is
// put to the requester (Chief), who accepts or declines it; the proposer (Hub)
// hears the outcome; the user gets no card and no push.

import { expect, test } from "bun:test";
import { drainReturns, exchangeRefusal, setReturnScheduler } from "./exchange.ts";
import { fakeRuntime, startTurn } from "./fakes.ts";
import { proposeEdit, settleEdits, tellRoute } from "./foreignEdit.ts";
import { answerQuestion, CARD_DENY_MS } from "./questionRoute.ts";
import { newAgentJson } from "./store.ts";
import type { Task, UserEntry } from "./types.ts";

type Rt = Awaited<ReturnType<typeof fakeRuntime>>["rt"];
const LEAD = "lead-b174";
const TINK = "forge-b174";
const HUB = "hub-b174";

async function world() {
  const sends: Array<{ threadId: string; text: string }> = [];
  const { rt } = await fakeRuntime({
    get: async (a: Record<string, unknown>) => ({ id: a.threadId, environmentId: null }),
    update: async () => ({}),
    send: async (a: Record<string, unknown>) => {
      const items = a.input as Array<{ text?: string }>;
      sends.push({ threadId: String(a.threadId), text: items.map((i) => i.text ?? "").join("\n") });
      return { delivery: "sent", messageSequence: sends.length };
    },
    queuedMessages: { list: async () => [], delete: async () => ({}) },
  });
  for (const [slug, name] of [
    [LEAD, "Chief"],
    [TINK, "Builder"],
    [HUB, "Hub"],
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
  const pushes: string[] = [];
  rt.notify = async (slug, _t, text) => {
    pushes.push(`${slug}: ${text}`);
  };
  const task = {
    ref: "t_b17401",
    revision: 1,
    title: "Build the card",
    kind: "code",
    state: "running",
    threadId: "thr_w174",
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
    exchange: { id: "x_lead1", asker: LEAD, depth: 1, chain: [LEAD, TINK] },
  } as unknown as Task;
  rt.store.require(TINK).tasks.tasks.push(task);
  // Hub's own ask to Builder, which the running turn answers.
  rt.store.require(HUB).exchanges.items.push({
    id: "x_hub1",
    to: TINK,
    text: "change it",
    depth: 1,
    chain: [HUB, TINK],
    wake: true,
    state: "sent",
    askedAt: new Date().toISOString(),
    answered: false,
    results: 0,
  });
  const hubTurn = async () => {
    const e = (await rt.store.append(TINK, {
      kind: "user",
      text: "Add a dark theme to it",
      clientKey: `ck_${Math.random().toString(36).slice(2, 18).padEnd(16, "x")}`,
      sender: {
        kind: "agent",
        slug: HUB,
        exchange: { id: "x_hub1", asker: HUB, depth: 1, chain: [HUB, TINK] },
      },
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
    startTurn(rt.store.require(TINK).agent.frontDesk, e.id);
  };
  const propose = (message = "Also add a dark theme.") =>
    rt.store.run(TINK, async () => {
      const route = tellRoute(rt, TINK, task);
      if (typeof route !== "object" || !("propose" in route))
        throw new Error(JSON.stringify(route));
      return proposeEdit(rt, TINK, task, { message, mode: "steer" }, route.propose);
    });
  const heldId = () => rt.store.require(LEAD).exchanges.questions?.[0]?.id as string;
  const userEntries = (slug: string) =>
    rt.store.view(slug).filter((e): e is UserEntry => e.kind === "user");
  const relays = (slug: string) => rt.store.view(slug).filter((e) => e.kind === "relay");
  const toWorker = () => sends.filter((s) => s.threadId === "thr_w174");
  return { rt, task, sends, pushes, hubTurn, propose, heldId, userEntries, relays, toWorker };
}

test("DT1: Hub's tell to Chief's work is not sent; one card waits on Chief; a repeat adds none", async () => {
  const w = await world();
  await w.hubTurn();
  expect(exchangeRefusal(w.rt, TINK, "agents_task_tell", { ref: w.task.ref })).toBeNull();
  const out = await w.propose();
  expect(out.state).toBe("proposed");
  expect(out.note).toContain("«Chief» asked for it and now decides");
  expect(w.toWorker()).toHaveLength(0);
  expect(w.task.edits?.[0]).toMatchObject({ from: HUB, askedOf: LEAD, state: "open" });
  await drainReturns(w.rt);
  expect(w.userEntries(LEAD)).toHaveLength(1);
  expect(w.userEntries(LEAD)[0]?.text).toContain("proposes a change to the work «Build the card»");
  expect(w.heldId()).toMatch(/^q_/);
  const again = await w.propose();
  expect(again.note).toContain("Already waits on «Chief»");
  await drainReturns(w.rt);
  expect(w.userEntries(LEAD)).toHaveLength(1);
  expect(w.pushes).toEqual([]);
});

test("DT2: Chief accepts: the text goes to the same thread, the revision stays, Hub gets a line", async () => {
  const w = await world();
  await w.hubTurn();
  await w.propose();
  await drainReturns(w.rt);
  const out = await answerQuestion(w.rt, LEAD, { id: w.heldId(), decision: "allow" });
  expect(out.state).toBe("accepted");
  expect(w.toWorker()).toHaveLength(1);
  expect(w.toWorker()[0]?.text).toContain("Also add a dark theme.");
  expect(w.toWorker()[0]?.text).toContain("accepted by «Chief»");
  expect(w.task.revision).toBe(1);
  await drainReturns(w.rt);
  expect(w.relays(HUB)).toHaveLength(1);
  expect(w.userEntries(HUB)).toHaveLength(0);
  const second = await answerQuestion(w.rt, LEAD, { id: w.heldId(), decision: "allow" });
  expect(second.state).toContain("already settled");
  expect(w.toWorker()).toHaveLength(1);
  expect(w.pushes).toEqual([]);
});

test("DT3: Chief declines: Hub is woken with the reason, even with its ask answered", async () => {
  const w = await world();
  await w.hubTurn();
  await w.propose();
  await drainReturns(w.rt);
  const item = w.rt.store.require(HUB).exchanges.items[0];
  if (item) item.answered = true;
  await expect(answerQuestion(w.rt, LEAD, { id: w.heldId(), decision: "deny" })).rejects.toThrow(
    "reason",
  );
  await answerQuestion(w.rt, LEAD, { id: w.heldId(), decision: "deny", answer: "not now" });
  await drainReturns(w.rt);
  const woke = w.userEntries(HUB);
  expect(woke).toHaveLength(1);
  expect(woke[0]?.text).toContain("declined your change to «Build the card»: not now");
  expect((woke[0]?.sender as { returnOf?: { kind: string } } | undefined)?.returnOf?.kind).toBe(
    "verdict",
  );
  expect(w.toWorker()).toHaveLength(0);
  expect(w.pushes).toEqual([]);
});

test("DT2 moved on: finished work lets the change lapse; a check fail declines it; silence declines at 20 min", async () => {
  const w = await world();
  await w.hubTurn();
  await w.propose();
  await drainReturns(w.rt);
  w.task.state = "done";
  const out = await answerQuestion(w.rt, LEAD, { id: w.heldId(), decision: "allow" });
  expect(out.state).toBe("not applied: the work finished");
  expect(w.toWorker()).toHaveLength(0);

  const c = await world();
  await c.hubTurn();
  await c.propose("Email the client the draft.");
  await drainReturns(c.rt);
  c.rt.questionChecker = async () => ({
    verdict: { ok: false, reason: "it sends an email to a client" },
    model: "fake/check",
    ms: 0,
  });
  const checked = await answerQuestion(c.rt, LEAD, { id: c.heldId(), decision: "allow" });
  expect(checked.state).toContain("declined by the check");
  expect(c.toWorker()).toHaveLength(0);
  expect(c.pushes).toEqual([]);

  const s = await world();
  await s.hubTurn();
  await s.propose();
  const t0 = Date.parse(s.task.edits?.[0]?.askedOfAt as string);
  await s.rt.store.run(TINK, () => settleEdits(s.rt, TINK, t0 + CARD_DENY_MS - 1));
  expect(s.task.edits?.[0]?.state).toBe("open");
  await s.rt.store.run(TINK, () => settleEdits(s.rt, TINK, t0 + CARD_DENY_MS));
  expect(s.task.edits?.[0]).toMatchObject({ state: "declined", why: "no answer" });
  await drainReturns(s.rt);
  expect(s.userEntries(HUB)[0]?.text).toContain("did not decide within 20 min");
  expect(s.pushes).toEqual([]);
});

test("routes: the user's own work is refused with the reason; the requester's own tell is direct", async () => {
  const w = await world();
  await w.hubTurn();
  const own = { ...w.task, ref: "t_b17402", exchange: undefined } as Task;
  w.rt.store.require(TINK).tasks.tasks.push(own);
  const r = tellRoute(w.rt, TINK, own);
  expect(typeof r === "object" && "refuse" in r && r.refuse).toContain(
    "that work is the user's own",
  );
  await expect(
    w.rt.store.run(TINK, () =>
      proposeEdit(w.rt, TINK, w.task, { message: "x", mode: "steer", authorised: ["push"] }, LEAD),
    ),
  ).rejects.toThrow("cannot carry outside actions");
  // Chief's own new ask to the same work: direct, as before.
  const e = (await w.rt.store.append(TINK, {
    kind: "user",
    text: "go",
    clientKey: `ck_${"c".repeat(16)}`,
    sender: {
      kind: "agent",
      slug: LEAD,
      exchange: { id: "x_lead2", asker: LEAD, depth: 1, chain: [LEAD, TINK] },
    },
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
  startTurn(w.rt.store.require(TINK).agent.frontDesk, e.id);
  expect(tellRoute(w.rt, TINK, w.task)).toBe("direct");
});
