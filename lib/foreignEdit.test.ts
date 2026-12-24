// B-174 done tests 1–10 (design A, .dev/backlog.md). Fixture = the 01.12
// incident: Forge's task {asker: lead, chain: [lead, architect, forge]},
// running, revision 1; Architect, not Forge's delegate, asks Forge; Forge's
// turn tells that task. Non-sandbox slugs, pushes on; no notify, no push, no
// owner unread anywhere.

import { expect, test } from "bun:test";
import { markTainted } from "./ask.ts";
import {
  askerOfTurn,
  drainReturns,
  exchangeRefusal,
  MAX_RESULTS,
  setReturnScheduler,
} from "./exchange.ts";
import { fakeBanCheck, fakeRuntime, startTurn } from "./fakes.ts";
import { proposeEdit, settleEdits, tellRoute } from "./foreignEdit.ts";
import { answerQuestion, CARD_DENY_MS, hopsAbove } from "./questionRoute.ts";
import { fence } from "./seed.ts";
import { newAgentJson } from "./store.ts";
import type { ExchangeRef, Task, UserEntry } from "./types.ts";
import { unreadSummary } from "./unread.ts";

type Rt = Awaited<ReturnType<typeof fakeRuntime>>["rt"];
const LEAD = "lead";
const ARCH = "architect";
const BUILDER = "forge";
const MID = "mid";

interface Opts {
  chain?: string[];
  asker?: string;
  sendFails?: boolean;
}

async function world(o: Opts = {}) {
  const sends: Array<{ threadId: string; text: string }> = [];
  const pushes: string[] = [];
  let sendFails = !!o.sendFails;
  const { rt } = await fakeRuntime(
    {
      get: async (a: Record<string, unknown>) => ({ id: a.threadId, environmentId: null }),
      update: async () => ({}),
      send: async (a: Record<string, unknown>) => {
        if (sendFails) throw new Error("thread unavailable");
        const items = a.input as Array<{ text?: string }>;
        sends.push({
          threadId: String(a.threadId),
          text: items.map((i) => i.text ?? "").join("\n"),
        });
        return { delivery: "sent", messageSequence: sends.length };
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
    [ARCH, "Architect"],
    [BUILDER, "Forge"],
    [MID, "Mid"],
  ] as const)
    await rt.store.create(newAgentJson({ slug, name }), "Rules.");
  setReturnScheduler(() => undefined);
  const notifies: string[] = [];
  const realNotify = rt.notify.bind(rt);
  rt.notify = async (slug, t, text, kind) => {
    notifies.push(`${slug}: ${text}`);
    return realNotify(slug, t, text, kind);
  };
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
  const asker = o.asker ?? LEAD;
  const task = {
    ref: "t_zz4898",
    revision: 1,
    title: "Watchdog build",
    kind: "code",
    state: "running",
    threadId: "thr_builder",
    environmentId: "env_x",
    eventCursor: 0,
    wake: false,
    brief: "Build the watchdog.",
    model: "m",
    modelLabel: "M",
    provider: "p",
    reasoning: null,
    authorised: [],
    needsYou: null,
    result: null,
    createdAt: new Date().toISOString(),
    exchange: { id: "x_lead1", asker, depth: 1, chain: o.chain ?? [LEAD, ARCH, BUILDER] },
  } as unknown as Task;
  rt.store.require(BUILDER).tasks.tasks.push(task);
  let n = 0;
  /** A turn of Forge answering `from`'s ask (or a return of it). */
  const turnFrom = async (from: string, extra: Partial<ExchangeRef> = {}, returnOf?: "result") => {
    n += 1;
    const id = `x_${from}${n}`;
    rt.store.require(from).exchanges.items.push({
      id,
      to: BUILDER,
      text: "change it",
      depth: 1,
      chain: [from, BUILDER],
      wake: true,
      state: "sent",
      askedAt: new Date().toISOString(),
      results: 0,
      due: Date.now() + 1_800_000,
      root: "x_fixture",
      visited: [],
    });
    const e = (await rt.store.append(BUILDER, {
      kind: "user",
      text: "Add the W5 card rule",
      clientKey: `ck_${String(n).padStart(16, "0")}`,
      sender: {
        kind: "agent",
        slug: from,
        exchange: { id, asker: from, depth: 1, chain: [from, BUILDER], ...extra },
        ...(returnOf ? { returnOf: { kind: returnOf, title: "x" } } : {}),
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
    startTurn(rt.store.require(BUILDER).agent.frontDesk, e.id);
    mark();
    return id;
  };
  // B-189: agents_task_tell no longer proposes (tellRoute refuses); these
  // tests seed the stored edits that may still be open and check how they settle.
  const propose = (message = "Also deny W5 cards at 20 min.", t: Task = task) =>
    rt.store.run(BUILDER, async () => {
      const route = tellRoute(rt, BUILDER, t);
      if (typeof route !== "object" || !("refuse" in route)) throw new Error(JSON.stringify(route));
      const target = hopsAbove(rt, BUILDER, t).find(
        (s) => s !== askerOfTurn(rt, BUILDER),
      ) as string;
      return proposeEdit(rt, BUILDER, t, { message, mode: "steer" }, target);
    });
  const held = (slug = LEAD) => rt.store.require(slug).exchanges.questions ?? [];
  const users = (slug: string) =>
    rt.store.view(slug).filter((e): e is UserEntry => e.kind === "user");
  const toWorker = () => sends.filter((s) => s.threadId === "thr_builder");
  const unread = (slug: string) =>
    unreadSummary(rt.store.view(slug), { cursor: "c_000000", ahead: [] }).count;
  // Unread added after the fixture's own asks: edit cards, verdicts and settled edits add none.
  const base = new Map<string, number>();
  const mark = () => {
    for (const s of [LEAD, ARCH, BUILDER]) base.set(s, unread(s));
  };
  const quiet = () => {
    expect(notifies).toEqual([]);
    expect(pushes).toEqual([]);
    for (const s of [LEAD, ARCH, BUILDER]) expect(unread(s)).toBe(base.get(s) ?? 0);
  };
  return {
    rt,
    task,
    sends,
    turnFrom,
    propose,
    held,
    users,
    toWorker,
    quiet,
    failSends: (v: boolean) => {
      sendFails = v;
    },
  };
}

const allow = (w: Awaited<ReturnType<typeof world>>, id?: string, who = LEAD) =>
  answerQuestion(w.rt, who, { id: id ?? (w.held(who)[0]?.id as string), decision: "allow" });

test("1 DT1: one card at Lead, nothing to the worker; replays add none; the fourth change is refused", async () => {
  const w = await world();
  await w.turnFrom(ARCH);
  // B-189: Architect's tell is refused and names Lead; nothing reaches Lead or the worker.
  const refusal = exchangeRefusal(w.rt, BUILDER, "agents_task_tell", { ref: w.task.ref });
  expect(refusal).toContain("«Lead» asked for that work");
  expect(refusal).toContain("«Architect» should ask «Lead» directly");
  await drainReturns(w.rt);
  expect(w.users(LEAD)).toHaveLength(0);
  // B-220: the refusal changes no request and adds no line; Forge's answer names Lead.
  expect(w.rt.store.view(ARCH).filter((e) => e.kind === "notice")).toHaveLength(0);
  // A stored edit from before B-189 still settles as before.
  const out = await w.propose();
  expect(out).toMatchObject({ state: "proposed" });
  expect(w.toWorker()).toHaveLength(0);
  await drainReturns(w.rt);
  await drainReturns(w.rt);
  expect(w.users(LEAD)).toHaveLength(1);
  expect(
    (w.users(LEAD)[0]?.sender as { returnOf?: { edit?: boolean } } | undefined)?.returnOf?.edit,
  ).toBe(true);
  expect(w.held()).toHaveLength(1);
  expect((await w.propose()).note).toContain("Already waits on «Lead»");
  await w.propose("second");
  await w.propose("third");
  await expect(w.propose("fourth")).rejects.toThrow(
    "Three changes to that work already wait on «Lead»",
  );
  await drainReturns(w.rt);
  expect(w.users(LEAD)).toHaveLength(3);
  w.quiet();
});

test("2 DT2: allow on running work sends once in the same revision; on queued work the brief gets it; a second allow is settled", async () => {
  const w = await world();
  await w.turnFrom(ARCH);
  await w.propose();
  await drainReturns(w.rt);
  expect(await allow(w)).toEqual({ state: "accepted" });
  expect(w.toWorker()).toHaveLength(1);
  expect(w.toWorker()[0]?.text).toContain("Also deny W5 cards at 20 min.");
  expect(w.task.revision).toBe(1);
  expect(w.task.edits?.[0]?.state).toBe("accepted");
  expect((await allow(w)).state).toContain("already settled");

  const q = await world();
  q.task.state = "queued";
  q.task.threadId = null;
  await q.turnFrom(ARCH);
  await q.propose();
  await drainReturns(q.rt);
  await allow(q);
  expect(q.task.brief).toContain("Change from «Architect», accepted by «Lead»");
  expect(q.task.brief).toContain("Also deny W5 cards at 20 min.");
  // AGT-642: a replacement worker that has not started gets it in its first input, as written.
  const r = await world();
  const inputs: string[] = [];
  Object.assign(r.rt.sdk.threads, {
    spawn: async (a: { input: { text?: string }[] }) => {
      inputs.push(a.input[0]?.text ?? "");
      return { id: "thr_next" };
    },
  });
  Object.assign(r.task, {
    state: "queued",
    threadId: null,
    where: { mode: "scratch" },
    attachments: [],
  });
  r.task.handover = { brief: "Go on with it here.", projectId: null, environmentId: null };
  await r.turnFrom(ARCH);
  await r.propose();
  await drainReturns(r.rt);
  await allow(r);
  if (!inputs.length) await r.rt.spawnWorker(BUILDER, r.task);
  expect(inputs).toHaveLength(1);
  expect(inputs[0]).toStartWith(
    "Go on with it here.\n\nChange from «Architect», accepted by «Lead»",
  );
  expect(inputs[0]).toContain(`\n${fence("Also deny W5 cards at 20 min.")}`);
  w.quiet();
  q.quiet();
});

test("3 DT2 moved on: ended or retried work lapses; starting and a card wait stay open; a plain question lapses; the sweep lapses after an answer", async () => {
  for (const state of ["done", "failed", "stopped", "closed", "rev2"] as const) {
    const w = await world();
    await w.turnFrom(ARCH);
    await w.propose();
    await drainReturns(w.rt);
    if (state === "rev2") w.task.revision = 2;
    else w.task.state = state;
    expect((await allow(w)).state).toContain("not applied");
    expect(w.toWorker()).toHaveLength(0);
    expect(w.task.edits?.[0]?.state).toBe("lapsed");
    await drainReturns(w.rt);
    expect(w.users(ARCH).length).toBe(1);
    w.quiet();
  }
  for (const wait of ["starting", "card"] as const) {
    const w = await world();
    await w.turnFrom(ARCH);
    await w.propose();
    await drainReturns(w.rt);
    if (wait === "starting") w.task.state = "starting";
    else {
      w.task.state = "needs_you";
      w.task.needsYou = {
        type: "approval",
        text: "run tests",
        interactionId: "int_1",
        since: new Date().toISOString(),
      } as Task["needsYou"];
    }
    const before = JSON.stringify(w.task.needsYou);
    expect((await allow(w)).state).toMatch(/^open/);
    expect(w.toWorker()).toHaveLength(0);
    expect(w.task.edits?.[0]?.state).toBe("open");
    expect(JSON.stringify(w.task.needsYou)).toBe(before);
    expect(w.task.revision).toBe(1);
  }
  const p = await world();
  await p.turnFrom(ARCH);
  await p.propose();
  await drainReturns(p.rt);
  p.task.state = "needs_you";
  p.task.needsYou = {
    type: "question",
    text: "which?",
    interactionId: null,
    since: new Date().toISOString(),
  } as Task["needsYou"];
  expect((await allow(p)).state).toBe("not applied: the work was waiting on a question");
  const s = await world();
  await s.turnFrom(ARCH);
  await s.propose();
  s.task.revision = 2; // the question was answered: a new revision
  await s.rt.store.run(BUILDER, () => settleEdits(s.rt, BUILDER));
  expect(s.task.edits?.[0]?.state).toBe("lapsed");
});

test("4 DT2: a send that throws leaves the edit open, tells Lead the error, and sends no verdict", async () => {
  const w = await world({ sendFails: true });
  await w.turnFrom(ARCH);
  await w.propose();
  await drainReturns(w.rt);
  await expect(allow(w)).rejects.toThrow("could not be sent to the work");
  expect(w.task.edits?.[0]?.state).toBe("open");
  await drainReturns(w.rt);
  expect(w.users(ARCH)).toHaveLength(0);
  w.quiet();
});

test("5 DT3: deny wakes Architect with the reason whatever its ask's state; once; no reason refused; accepted is a line", async () => {
  for (const variant of ["answered", "max", "nowake", "noitem"] as const) {
    const w = await world();
    const x = await w.turnFrom(ARCH);
    await w.propose();
    await drainReturns(w.rt);
    const items = w.rt.store.require(ARCH).exchanges.items;
    const item = items.find((i) => i.id === x);
    if (item && variant === "answered")
      Object.assign(item, { state: "resolved", resolution: "answered" });
    if (item && variant === "max") item.results = MAX_RESULTS;
    if (item && variant === "nowake") item.wake = false;
    if (variant === "noitem") w.rt.store.require(ARCH).exchanges.items = [];
    const id = w.held()[0]?.id as string;
    await expect(answerQuestion(w.rt, LEAD, { id, decision: "deny" })).rejects.toThrow("reason");
    await answerQuestion(w.rt, LEAD, { id, decision: "deny", answer: "out of scope" });
    await drainReturns(w.rt);
    await drainReturns(w.rt);
    const woke = w.users(ARCH);
    expect(woke).toHaveLength(1);
    expect(woke[0]?.text).toContain("declined your change to «Watchdog build»: out of scope");
    w.quiet();
  }
  const a = await world();
  await a.turnFrom(ARCH);
  await a.propose();
  await drainReturns(a.rt);
  await allow(a);
  await drainReturns(a.rt);
  expect(a.users(ARCH)).toHaveLength(0);
  expect(a.rt.store.view(ARCH).filter((e) => e.kind === "relay" && e.dir === "in")).toHaveLength(1);
  a.quiet();
});

test("6 + 7 / AGT-270 SPEC v4: a change the ban check names a ban is declined (no ownerOnly); nothing reaches the owner", async () => {
  const w = await world();
  const calls = fakeBanCheck(w.rt, (i) => (/email/i.test(i) ? "people" : "none"));
  await w.turnFrom(ARCH);
  await w.propose("Email the client the plan.");
  await drainReturns(w.rt);
  expect((await allow(w)).state).toContain("declined by the check");
  expect(w.task.edits?.[0]).toMatchObject({
    state: "declined",
    why: "a message to a person or a payment: only the user decides it",
  });
  expect(w.task.needsYou).toBeNull();
  await drainReturns(w.rt);
  expect(w.users(ARCH)[0]?.text).toContain("Only the user can ask for that");
  expect(calls).toHaveLength(1);
  w.quiet();
});

test("AGT-270 SPEC v4 §3: a ban check with no verdict on a proposed change asks no one; the agent's allow stands", async () => {
  const w = await world();
  fakeBanCheck(w.rt, () => "failure");
  await w.turnFrom(ARCH);
  await w.propose("Use the second layout.");
  await drainReturns(w.rt);
  expect((await allow(w)).state).not.toContain("declined");
  expect(w.task.edits?.[0]?.state).not.toBe("declined");
  expect(w.task.needsYou ?? null).toBeNull();
  w.quiet();
});

test("8 routes: the user's work refuses and stores nothing; requester, above-asker and delegate are direct; returns and wakes refuse; authorised and section refused", async () => {
  const w = await world({ asker: MID, chain: [LEAD, MID, BUILDER] });
  await w.turnFrom(ARCH);
  for (const origin of [undefined, "say", "thread"] as const) {
    const own = {
      ...w.task,
      ref: `t_own${origin ?? "u"}`.slice(0, 8),
      exchange: undefined,
    } as Task;
    if (origin) (own as { origin?: string }).origin = origin;
    const r = tellRoute(w.rt, BUILDER, own);
    expect(typeof r === "object" && "refuse" in r && r.refuse).toContain(
      "that work is the user's own",
    );
  }
  expect(w.task.edits ?? []).toEqual([]);
  await w.turnFrom(MID);
  expect(tellRoute(w.rt, BUILDER, w.task)).toBe("direct");
  await w.turnFrom(LEAD); // above the asker
  expect(tellRoute(w.rt, BUILDER, w.task)).toBe("direct");
  w.rt.store.require(BUILDER).agent.delegates = [ARCH];
  await w.turnFrom(ARCH);
  expect(tellRoute(w.rt, BUILDER, w.task)).toBe("direct");
  w.rt.store.require(BUILDER).agent.delegates = [];
  await w.turnFrom(ARCH, {}, "result");
  const ret = tellRoute(w.rt, BUILDER, w.task);
  expect(typeof ret === "object" && "refuse" in ret).toBe(true);
  // A wake of other work (started for Architect's ask): no reply address, no proposal.
  w.rt.store.require(BUILDER).tasks.tasks.push({
    ...w.task,
    ref: "t_other1",
    exchange: { id: "x_archw", asker: ARCH, depth: 1, chain: [ARCH, BUILDER] },
  } as Task);
  startTurn(w.rt.store.require(BUILDER).agent.frontDesk, "wake:t_other1:1");
  const wake = tellRoute(w.rt, BUILDER, w.task);
  expect(typeof wake === "object" && "refuse" in wake).toBe(true);
  await w.turnFrom(ARCH);
  for (const extra of [{ authorised: ["push"] }, { section: "General" }])
    await expect(
      w.rt.store.run(BUILDER, () =>
        proposeEdit(w.rt, BUILDER, w.task, { message: "x", mode: "steer", ...extra }, MID),
      ),
    ).rejects.toThrow("cannot");
  expect(w.task.edits ?? []).toEqual([]);
});

test("9 sweep: 20 min declines, an archived holder moves up or lapses, idempotent, pruning keeps an open edit", async () => {
  const w = await world({ asker: MID, chain: [LEAD, MID, BUILDER] });
  await w.turnFrom(ARCH);
  await w.propose();
  const t0 = Date.parse(w.task.edits?.[0]?.askedOfAt as string);
  await w.rt.store.run(BUILDER, () => settleEdits(w.rt, BUILDER, t0 + CARD_DENY_MS - 1));
  expect(w.task.edits?.[0]?.state).toBe("open");
  await w.rt.store.run(BUILDER, () => settleEdits(w.rt, BUILDER, t0 + CARD_DENY_MS));
  expect(w.task.edits?.[0]).toMatchObject({ state: "declined", why: "no answer" });
  await w.rt.store.run(BUILDER, () => settleEdits(w.rt, BUILDER, t0 + 2 * CARD_DENY_MS));
  await drainReturns(w.rt);
  expect(w.users(ARCH)).toHaveLength(1);

  const a = await world({ asker: MID, chain: [LEAD, MID, BUILDER] });
  await a.turnFrom(ARCH);
  await a.propose();
  a.rt.store.require(MID).agent.archivedAt = new Date().toISOString();
  await a.rt.store.run(BUILDER, () => settleEdits(a.rt, BUILDER));
  expect(a.task.edits?.[0]).toMatchObject({ state: "open", askedOf: LEAD });
  a.rt.store.require(LEAD).agent.archivedAt = new Date().toISOString();
  await a.rt.store.run(BUILDER, () => settleEdits(a.rt, BUILDER));
  expect(a.task.edits?.[0]?.state).toBe("lapsed");

  const p = await world();
  await p.turnFrom(ARCH);
  await p.propose();
  await drainReturns(p.rt);
  const file = p.rt.store.require(LEAD).exchanges;
  const filler = Array.from({ length: 60 }, (_, i) => ({
    id: `q_fill${i}`,
    owner: BUILDER,
    task: "t_other",
    revision: 1,
    exchange: "x",
    title: "",
    text: "",
    from: BUILDER,
    at: "",
    state: "answered" as const,
  }));
  file.questions = [...(file.questions ?? []), ...filler];
  await p.propose("one more");
  await drainReturns(p.rt);
  expect(p.held().some((h) => h.edit && h.id === p.task.edits?.[0]?.id)).toBe(true);
});

test("10 pass: one hop up skipping the proposer, refused at the top; a data-grade decider is refused", async () => {
  const w = await world({ asker: MID, chain: [LEAD, MID, BUILDER] });
  await w.turnFrom(ARCH);
  await w.propose();
  await drainReturns(w.rt);
  const id = w.held(MID)[0]?.id as string;
  expect(await answerQuestion(w.rt, MID, { id, pass: true })).toEqual({
    state: "passed",
    to: "Lead",
  });
  expect(w.task.edits?.[0]?.askedOf).toBe(LEAD);
  await drainReturns(w.rt);
  await expect(answerQuestion(w.rt, LEAD, { id, pass: true })).rejects.toThrow(
    "No agent is above you",
  );
  // A decider whose turn was begun by someone else's text (a say message).
  const e = (await w.rt.store.append(LEAD, {
    kind: "user",
    text: "relay",
    clientKey: `ck_${"s".repeat(16)}`,
    sender: {
      kind: "agent",
      slug: ARCH,
      exchange: { id: "x_say", asker: ARCH, depth: 1, chain: [ARCH, LEAD], origin: "say" },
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
  startTurn(w.rt.store.require(LEAD).agent.frontDesk, e.id);
  await expect(answerQuestion(w.rt, LEAD, { id, decision: "deny", answer: "no" })).rejects.toThrow(
    "Decide it from a turn of your own",
  );
  expect(w.task.edits?.[0]?.state).toBe("open");
});

// P1: stored edits with 10-character ids (q_0123456789 / q_abcdef0123)
// go through the tool's own parameters and are decided, end to end.
test("a 10-character edit id: the tool's schema takes it, deny and allow decide the stored edit", async () => {
  const { questionAnswerParams } = await import("./questionRoute.ts");
  const rename = (w: Awaited<ReturnType<typeof world>>, id: string) => {
    const held = w.held()[0];
    const old = held?.id as string;
    if (held) held.id = id;
    for (const e of w.task.edits ?? []) if (e.id === old) e.id = id;
  };
  const d = await world();
  await d.turnFrom(ARCH);
  await d.propose();
  await drainReturns(d.rt);
  rename(d, "q_0123456789");
  const deny = questionAnswerParams.parse({
    id: "q_0123456789",
    decision: "deny",
    answer: "not now",
  });
  expect(await answerQuestion(d.rt, LEAD, deny)).toMatchObject({ state: "declined" });
  expect(await answerQuestion(d.rt, LEAD, deny)).toMatchObject({
    state: expect.stringContaining("already settled"),
  });
  const a = await world();
  await a.turnFrom(ARCH);
  await a.propose();
  await drainReturns(a.rt);
  rename(a, "q_abcdef0123");
  const allow = questionAnswerParams.parse({ id: "q_abcdef0123", decision: "allow" });
  expect(await answerQuestion(a.rt, LEAD, allow)).toMatchObject({ state: "accepted" });
  for (const bad of ["q_abc", "q_ABCDEFGH", "q_abcdefghijklm", "x_12345678"])
    expect(questionAnswerParams.safeParse({ id: bad, decision: "deny" }).success, bad).toBe(false);
});

// B-209 (AGT-188), Security's re-check of 1e2ac64: a verdict keeps how the
// proposal began, so a declined tainted or routine-born proposal wakes the
// proposer with a tainted exchange, not a clean one.
test("B-209: a declined tainted or routine proposal wakes the proposer with a tainted exchange", async () => {
  // Security 0.4.2 re-check (low): one allowlist (technicalOrigin) decides: every non-technical origin.
  for (const extra of [
    { tainted: true },
    { origin: "routine" },
    { origin: "say" },
    { origin: "thread" },
  ] as const) {
    const w = await world();
    await w.turnFrom(ARCH, extra as Partial<ExchangeRef>);
    await w.propose();
    await drainReturns(w.rt);
    const id = w.held()[0]?.id as string;
    await answerQuestion(w.rt, LEAD, { id, decision: "deny", answer: "out of scope" });
    await drainReturns(w.rt);
    const woke = w.users(ARCH);
    expect(woke).toHaveLength(1);
    expect(woke[0]?.sender).toMatchObject({
      kind: "agent",
      exchange: { tainted: true },
      returnOf: { kind: "verdict" },
    });
    if ("origin" in extra)
      expect(woke[0]?.sender).toMatchObject({ exchange: { origin: extra.origin } });
  }
  // Security 0.4.2 (low): a clean request, but the proposing turn read someone else's text.
  {
    const t = await world();
    await t.turnFrom(ARCH);
    markTainted(t.rt, BUILDER);
    await t.propose();
    await drainReturns(t.rt);
    await answerQuestion(t.rt, LEAD, {
      id: t.held()[0]?.id as string,
      decision: "deny",
      answer: "out of scope",
    });
    await drainReturns(t.rt);
    expect(t.users(ARCH)[0]?.sender).toMatchObject({ exchange: { tainted: true } });
  }
  // A clean proposal's verdict stays clean.
  const c = await world();
  await c.turnFrom(ARCH);
  await c.propose();
  await drainReturns(c.rt);
  await answerQuestion(c.rt, LEAD, {
    id: c.held()[0]?.id as string,
    decision: "deny",
    answer: "out of scope",
  });
  await drainReturns(c.rt);
  const clean = c.users(ARCH)[0]?.sender as { exchange?: { tainted?: boolean } };
  expect(clean?.exchange?.tainted).toBeUndefined();
});
