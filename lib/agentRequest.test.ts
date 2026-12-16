// B-144: technical work one agent asks another for runs without the user and
// comes back to the asker through the exchange return: no push to the user's
// phone for its result, review or question, and no message into an agent's
// own thread. A question only the user can answer still pushes once.

import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { delegateBriefLine } from "./delegate.ts";
import { drainReturns, exchangeBriefLine, setReturnScheduler } from "./exchange.ts";
import { fakeBanCheck, fakeRuntime, startTurn } from "./fakes.ts";
import {
  answerQuestion,
  CARD_DENY_MS,
  escalateQuestions,
  heldQuestionLines,
} from "./questionRoute.ts";
import { newAgentJson } from "./store.ts";
import type { TurnOutcome } from "./turns.ts";
import type { Task, TaskEntry, UserEntry } from "./types.ts";
import { unreadSummary } from "./unread.ts";

type Rt = Awaited<ReturnType<typeof fakeRuntime>>["rt"];
const w_roles = (rt: Rt, t: Task) =>
  rt.roles.set(t.threadId as string, { slug: BUILDER, role: "worker", ref: t.ref });
type Outcome = (slug: string, task: Task, o: TurnOutcome) => Promise<void>;

// Not sandbox agents: those never push, and this test counts pushes.
const LEAD = "lead-b144";
const BUILDER = "forge-b144";

async function world() {
  const pushes: string[] = [];
  const sends: string[] = [];
  const resolves: Array<Record<string, unknown>> = [];
  const { rt } = await fakeRuntime(
    {
      get: async (a: Record<string, unknown>) => ({ id: a.threadId, environmentId: null }),
      send: async (a: Record<string, unknown>) => {
        sends.push(String(a.threadId));
        return { delivery: "sent", messageSequence: sends.length };
      },
      interactions: {
        list: async () => [],
        resolve: async (a: Record<string, unknown>) => {
          resolves.push(a);
          return {};
        },
        get: async () => {
          throw new Error("not in this fake");
        },
      },
      queuedMessages: { list: async () => [], delete: async () => ({}) },
    },
    {
      plugins: {
        callRpc: async (a: { method: string; input: { body: string } }) => {
          if (a.method === "notifications.send") pushes.push(a.input.body);
          return { ok: true };
        },
      },
    },
  );
  rt.settings.notifyResults = true;
  rt.settings.notifyNeedsYou = true;
  for (const [slug, name] of [
    [LEAD, "Lead"],
    [BUILDER, "Forge"],
  ] as const)
    await rt.store.create(newAgentJson({ slug, name }), "Rules.");
  setReturnScheduler(() => undefined);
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
  const onOutcome = (rt as unknown as { onWorkerOutcome: Outcome }).onWorkerOutcome.bind(rt);
  let n = 0;
  const work = async (asker: string) => {
    n += 1;
    const ref = `t_b144a${n}`;
    const t = {
      ref,
      revision: 1,
      title: `Build ${n}`,
      kind: "scratch",
      state: "running",
      threadId: `thr_${ref}`,
      environmentId: "env_x",
      eventCursor: 0,
      wake: false,
      pick: null,
      brief: "b",
      model: "m",
      modelLabel: "M",
      provider: "p",
      reasoning: null,
      authorised: [],
      needsYou: null,
      result: null,
      createdAt: new Date().toISOString(),
      exchange: { id: `x_${ref}`, asker, depth: 1, chain: [asker, BUILDER], origin: "routine" },
    } as unknown as Task;
    if (asker === BUILDER) t.exchange = undefined;
    rt.store.require(BUILDER).tasks.tasks.push(t);
    rt.store.require(LEAD).exchanges.items.push({
      id: `x_${ref}`,
      to: BUILDER,
      text: "build",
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
    return t;
  };
  const ends = (t: Task, text: string) =>
    rt.store.run(BUILDER, () =>
      onOutcome(BUILDER, t, {
        turnId: `u${Math.random()}`,
        status: "completed",
        text,
        error: null,
        seq: 5,
        ranMs: 1,
      } as TurnOutcome),
    );
  const fromForge = () =>
    rt.store
      .view(LEAD)
      .filter((e): e is UserEntry => e.kind === "user" && e.sender.kind === "agent");
  /** A provider approval card opens in the worker's thread of `t`. */
  const card = async (t: Task, id: string, command: string) => {
    w_roles(rt, t);
    rt.onInteractionPending(
      { id: t.threadId } as never,
      {
        id,
        status: "pending",
        origin: { kind: "provider", providerId: "claude-code" },
        payload: {
          kind: "approval",
          availableDecisions: ["allow_once", "deny"],
          reason: null,
          subject: { kind: "command", command, cwd: null, itemId: "i1", actions: [] },
        },
      } as never,
    );
    await rt.store.run(BUILDER, async () => undefined);
  };
  return { rt, pushes, sends, resolves, work, ends, card, fromForge };
}

test("B-144: Lead's technical request to Forge: result, review and question go to Lead, zero pushes", async () => {
  const w = await world();
  // A result.
  const a = await w.work(LEAD);
  await w.ends(a, "STATUS: done\nBuilt and reloaded.");
  // An unclassified reply (review).
  const b = await w.work(LEAD);
  await w.ends(b, "Built, I think.");
  // A technical question.
  const c = await w.work(LEAD);
  await w.ends(c, "STATUS: question\nWhich branch: main or b144?");
  await drainReturns(w.rt);
  expect(w.pushes).toEqual([]);
  // Nothing was sent into Lead's own thread; everything came back as returns.
  expect(w.sends).toEqual([]);
  const back = w
    .fromForge()
    .map((e) => (e.sender.kind === "agent" ? e.sender.returnOf?.kind : null));
  expect(back).toEqual(["result", "result", "question"]);
  expect(c.needsYou?.askedOf).toBe(LEAD);
  // Forge's chat keeps the cards, but nothing there is unread for the user.
  const cards = w.rt.store
    .view(BUILDER)
    .filter((e): e is TaskEntry => e.kind === "task" && e.event !== "needs_you");
  expect(cards.map((e) => [e.event, e.returnedTo])).toEqual([
    ["result", "Lead"],
    ["review", "Lead"],
  ]);
  expect(unreadSummary(w.rt.store.view(BUILDER), { cursor: null, ahead: [] }).count).toBe(0);
});

test("AGT-523: archiving the asker does not turn its result into a user notification", async () => {
  const w = await world();
  w.rt.store.require(LEAD).agent.archivedAt = new Date().toISOString();
  const a = await w.work(LEAD);
  await w.ends(a, "STATUS: done\nBuilt.");
  expect(w.pushes).toHaveLength(0);
  expect(unreadSummary(w.rt.store.view(BUILDER), { cursor: null, ahead: [] }).count).toBe(0);
});

test("B-144: Forge's own work still pushes its result to the user", async () => {
  const w = await world();
  const own = await w.work(BUILDER);
  await w.ends(own, "STATUS: done\nDone.");
  expect(w.pushes).toHaveLength(1);
});

test("B-144: the brief of agent-requested work says the result goes back by itself", () => {
  const line = exchangeBriefLine("Lead");
  expect(line).toContain("Your result goes back to «Lead» by itself; do not message its thread.");
  expect(line).toContain("answers and approvals count for technical steps");
  expect(line).not.toContain("wait for them");
  // Lead is Forge's delegate: its brief line says the same.
  expect(delegateBriefLine("Lead")).toContain("Your result goes back to «Lead» by itself");
  expect(delegateBriefLine("Lead", false)).toContain("Your result goes back to «Lead» by itself");
});

test("B-144 / W5: an approval card in Lead-requested work goes to Lead, zero pushes; Lead's allow resolves it", async () => {
  const w = await world();
  const t = await w.work(LEAD);
  // Not routine-born: B-209 hole 2 (ADR-0043) keeps a push of such work from agents.
  (t.exchange as { origin?: string }).origin = "agent";
  await w.card(t, "int_a1", "git push origin main");
  expect(w.pushes).toEqual([]);
  expect(t.state).toBe("needs_you");
  expect(t.needsYou).toMatchObject({ type: "approval", interactionId: "int_a1", askedOf: LEAD });
  await drainReturns(w.rt);
  const q = w.fromForge().at(-1);
  expect(q?.sender.kind === "agent" && q.sender.returnOf?.kind).toBe("question");
  expect(q?.text).toContain('decision: "allow" or "deny"');
  // Nothing unread for the user in Forge's chat.
  expect(unreadSummary(w.rt.store.view(BUILDER), { cursor: null, ahead: [] }).count).toBe(0);
  // Lead decides it from the question's turn.
  startTurn(w.rt.store.require(LEAD).agent.frontDesk, q?.id ?? null);
  const id = t.needsYou?.questionId as string;
  await expect(answerQuestion(w.rt, LEAD, { id, answer: "ok" })).rejects.toThrow("allow");
  expect(await answerQuestion(w.rt, LEAD, { id, decision: "allow", answer: "own repo" })).toEqual({
    state: "answered",
  });
  expect(w.resolves).toEqual([
    {
      threadId: t.threadId,
      interactionId: "int_a1",
      resolution: { decision: "allow_once", grantedPermissions: null },
    },
  ]);
  expect(t.state).toBe("running");
  expect(w.pushes).toEqual([]);
  // A second answer finds it settled.
  expect((await answerQuestion(w.rt, LEAD, { id, decision: "deny" })).state).toStartWith(
    "already settled",
  );
});

test("B-144 / W5: a worker that also ends with a question behind a routed card pushes nothing", async () => {
  const w = await world();
  const t = await w.work(LEAD);
  await w.card(t, "int_q1", "git push origin main");
  // The card still waits in the thread.
  w.rt.sdk.threads.interactions.list = (async () => [{ id: "int_q1", status: "pending" }]) as never;
  await w.ends(t, "STATUS: question\nMay I push to main?");
  expect(w.pushes).toEqual([]);
  expect(t.needsYou).toMatchObject({ interactionId: "int_q1", askedOf: LEAD });
  expect(unreadSummary(w.rt.store.view(BUILDER), { cursor: null, ahead: [] }).count).toBe(0);
});

test("B-144 / W5: a card about money goes to the user once; Lead's allow is refused", async () => {
  const w = await world();
  const t = await w.work(LEAD);
  await w.card(t, "int_m1", "stripe pay --amount 120");
  expect(w.pushes).toEqual([]);
  await drainReturns(w.rt);
  startTurn(w.rt.store.require(LEAD).agent.frontDesk, w.fromForge().at(-1)?.id ?? null);
  const r = await answerQuestion(w.rt, LEAD, {
    id: t.needsYou?.questionId as string,
    decision: "allow",
  });
  expect(r.state).toStartWith("refused: only the user answers this");
  expect(w.resolves).toEqual([]);
  // AGT-504: an Allow / Deny card at the front desk (Lead), one push there.
  await drainReturns(w.rt);
  expect(w.pushes).toHaveLength(1);
  expect(w.rt.store.require(LEAD).exchanges.choices?.[0]?.options.map((o) => o.label)).toEqual([
    "Allow",
    "Deny",
  ]);
  expect(t.needsYou?.ownerOnly).toBe(true);
  // AGT-471 (D-090): a later turn of the user's own does not reopen the card for Lead.
  const u = (await w.rt.store.append(LEAD, {
    kind: "user",
    text: "sure, go ahead with it",
    clientKey: "ck_d090cardturn001",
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
  startTurn(w.rt.store.require(LEAD).agent.frontDesk, u.id);
  await expect(
    answerQuestion(w.rt, LEAD, { id: t.needsYou?.questionId as string, decision: "allow" }),
  ).rejects.toThrow("Only the user decides this approval");
  expect(w.resolves).toEqual([]);
  expect(w.pushes).toHaveLength(1);
});

test("AGT-270 SPEC v4 done test 5: a card deleting the user's folder is the user's with no model call; a build-output delete passes after one ban check", async () => {
  for (const [cmd, user] of [
    ["rm -rf ~/Documents/Clients/x", true],
    ["rm -rf ./node_modules", false],
  ] as const) {
    const w = await world();
    const calls = fakeBanCheck(w.rt, () => "none");
    const t = await w.work(LEAD);
    (t.exchange as { origin?: string }).origin = "agent";
    await w.card(t, `int_d${user ? 1 : 2}`, cmd);
    await drainReturns(w.rt);
    startTurn(w.rt.store.require(LEAD).agent.frontDesk, w.fromForge().at(-1)?.id ?? null);
    const r = await answerQuestion(w.rt, LEAD, {
      id: t.needsYou?.questionId as string,
      decision: "allow",
    });
    if (user) {
      expect(r.state).toStartWith("refused: only the user answers this (deleting the user's data)");
      expect(calls).toHaveLength(0);
      expect(w.resolves).toEqual([]);
    } else {
      expect(r).toEqual({ state: "answered" });
      expect(calls).toHaveLength(1);
      expect(w.resolves).toHaveLength(1);
    }
  }
});

test("B-144 / W5: an unanswered card is denied after 20 min, never pushed; own work's card still pushes", async () => {
  const w = await world();
  const t = await w.work(LEAD);
  await w.card(t, "int_s1", "bun run build");
  const at = Date.parse(t.needsYou?.askedOfAt as string);
  await w.rt.store.run(BUILDER, () => escalateQuestions(w.rt, BUILDER, at + CARD_DENY_MS - 1));
  expect(w.resolves).toEqual([]);
  await w.rt.store.run(BUILDER, () => escalateQuestions(w.rt, BUILDER, at + CARD_DENY_MS));
  expect(w.resolves.map((r) => r.resolution)).toEqual([{ decision: "deny" }]);
  expect(t.state).toBe("running");
  expect(w.pushes).toEqual([]);
  const own = await w.work(BUILDER);
  await w.card(own, "int_o1", "bun run build");
  expect(w.pushes).toHaveLength(1);
});

test("B-144 / W5: four cards in one request push nothing; a replayed card is a no-op; the asker sees the full command", async () => {
  const w = await world();
  const t = await w.work(LEAD);
  const long = `git commit -m "${"x".repeat(300)}" && git push origin main`;
  for (let i = 1; i <= 4; i++) {
    await w.card(t, `int_c${i}`, i === 1 ? long : `bun run build #${i}`);
    if (i === 1) {
      expect(t.needsYou?.text).toContain("Full command:");
      expect(t.needsYou?.text).toContain("git push origin main");
      await w.card(t, "int_c1", long); // the same card again
    }
    // Settle it so the next card arrives on running work.
    t.state = "running";
    t.needsYou = null;
  }
  expect(w.pushes).toEqual([]);
  await drainReturns(w.rt);
  expect(
    w
      .fromForge()
      .filter((e) => e.sender.kind === "agent" && e.sender.returnOf?.kind === "question"),
  ).toHaveLength(4);
});

test("B-144 / W5: a card that cannot be resolved goes to the user once", async () => {
  const w = await world();
  w.rt.sdk.threads.interactions.resolve = (async () => {
    throw new Error("409 already resolved");
  }) as never;
  const t = await w.work(LEAD);
  (t.exchange as { origin?: string }).origin = "agent"; // not routine-born (B-209 hole 2)
  await w.card(t, "int_f1", "bun run build");
  await drainReturns(w.rt);
  startTurn(w.rt.store.require(LEAD).agent.frontDesk, w.fromForge().at(-1)?.id ?? null);
  const r = await answerQuestion(w.rt, LEAD, {
    id: t.needsYou?.questionId as string,
    decision: "allow",
  });
  expect(r.state).toStartWith("refused: only the user answers this");
  await drainReturns(w.rt);
  expect(w.pushes).toHaveLength(1);
});

// AGT-559 (D-134): the three real cards of 16.12, the longest command an agent decides,
// and a label line before a delete.
test("AGT-559: an agent's allow settles long command cards whole; a hidden delete goes to the user", async () => {
  const file = (n: string) =>
    readFileSync(new URL(`./fixtures/cards/${n}.sh`, import.meta.url), "utf8");
  const last = "\necho the last line";
  for (const [command, user] of [
    [file("reads"), false],
    [file("patch"), false],
    [file("mutations"), false],
    [file("probe"), false],
    [`bun ${"a".repeat(6000 - 4 - last.length)}${last}`, false],
    ["echo a\nDetails: x\nrm -rf ~/Documents", true],
  ] as const) {
    const w = await world();
    const calls = fakeBanCheck(w.rt, () => "none");
    const t = await w.work(LEAD);
    (t.exchange as { origin?: string }).origin = "agent";
    await w.card(t, "int_long", command);
    await drainReturns(w.rt);
    const tail = command.split("\n").at(-1) as string;
    expect(w.fromForge().at(-1)?.text).toContain(`${tail}\n`);
    expect(heldQuestionLines(w.rt, LEAD).join("\n")).toContain(`${tail}\n`);
    startTurn(w.rt.store.require(LEAD).agent.frontDesk, w.fromForge().at(-1)?.id ?? null);
    const r = await answerQuestion(w.rt, LEAD, {
      id: t.needsYou?.questionId as string,
      decision: "allow",
    });
    expect(w.resolves).toHaveLength(user ? 0 : 1);
    await drainReturns(w.rt);
    expect(w.pushes).toHaveLength(user ? 1 : 0);
    if (user) expect(r.state).toStartWith("refused: only the user answers this");
    else expect(calls[0]?.[0]).toContain(tail);
  }
});
