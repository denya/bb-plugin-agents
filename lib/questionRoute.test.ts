// B-142: a plain question of work another agent asked for goes back up the
// chain (Builder → Planner → Chief), never to the owner's push; question
// entries settle by themselves; the one-time sweep is safe on old chats.

import { describe, expect, test } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { forgetTaint, markTainted } from "./ask.ts";
import { NO_BAN_LINE } from "./banCheck.ts";
import {
  type QuestionCheckContext,
  technicalDelegateOfTurn,
  userAnswerPrompt,
} from "./delegate.ts";
import { drainReturns, exchangeRefusal, setReturnScheduler } from "./exchange.ts";
import { fakeBanCheck, fakeRuntime, startTurn } from "./fakes.ts";
import { tellRoute } from "./foreignEdit.ts";
import {
  answerQuestion,
  escalateQuestions,
  frontDeskOf,
  QUESTION_BACKSTOP_MS,
  relayedQuestionAnswer,
} from "./questionRoute.ts";
import { settledLabel } from "./questions.ts";
import { newAgentJson } from "./store.ts";
import { dismissNeeds, tellFromDesk } from "./tasks.ts";
import type { TurnOutcome } from "./turns.ts";
import type { ExchangeRef, PublicEntry, Task, TaskEntry, UserEntry } from "./types.ts";
import { isMessageTask, unreadSummary } from "./unread.ts";

type Rt = Awaited<ReturnType<typeof fakeRuntime>>["rt"];
type Outcome = (slug: string, task: Task, o: TurnOutcome) => Promise<void>;

const LEAD = "sandbox-lead";
const ARCH = "sandbox-arch";
const BUILDER = "sandbox-forge";
const HUB = "sandbox-hub";

async function world(opts: { pending?: string } = {}) {
  const sends: Array<{ threadId: string; text: string }> = [];
  const { rt } = await fakeRuntime({
    get: async (a: Record<string, unknown>) => ({ id: a.threadId, environmentId: null }),
    storageLocation: async () => ({ storageRootPath: "/nowhere" }),
    send: async (a: Record<string, unknown>) => {
      const items = a.input as Array<{ text?: string }>;
      sends.push({
        threadId: String(a.threadId),
        text: items.map((i) => i.text ?? "").join("\n"),
      });
      return { delivery: "sent", messageSequence: sends.length };
    },
    interactions: {
      list: async () => (opts.pending ? [{ id: opts.pending, status: "pending" }] : []),
    },
    queuedMessages: { list: async () => [], delete: async () => ({}) },
  });
  for (const [slug, name] of [
    [LEAD, "Chief"],
    [ARCH, "Planner"],
    [BUILDER, "Builder"],
    [HUB, "Hub"],
  ] as const)
    await rt.store.create(newAgentJson({ slug, name }), "Rules.");
  rt.store.require(BUILDER).agent.delegates = [LEAD];
  setReturnScheduler(() => undefined);
  // No store.run inside another agent's (lib/exchange.ts rule); a queue let go
  // with store.outside is not held.
  const held = new AsyncLocalStorage<string>();
  const origRun = rt.store.run.bind(rt.store);
  rt.store.run = ((slug: string, work: () => Promise<unknown>) => {
    const outer = held.getStore();
    if (outer && outer !== slug && rt.store.holds(outer))
      return Promise.reject(new Error(`nested queues: ${outer} → ${slug}`));
    return origRun(slug, () => held.run(slug, work));
  }) as typeof rt.store.run;
  rt.chatSend = (async (
    slug: string,
    input: { text: string; sender: UserEntry["sender"]; clientKey: string; choice?: string },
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
        ...(input.choice ? { choice: input.choice } : {}),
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
  rt.notify = async (slug, _task, text) => {
    pushes.push(`${slug}: ${text}`);
  };
  rt.pushText = async (slug, _key, text) => {
    pushes.push(`${slug}: ${text}`);
  };
  const onOutcome = (rt as unknown as { onWorkerOutcome: Outcome }).onWorkerOutcome.bind(rt);
  let n = 0;
  /** Work of Builder for a request with this lineage. */
  const work = async (x: Partial<ExchangeRef> & { asker: string }, over: Partial<Task> = {}) => {
    n += 1;
    const ref = `t_q0000${n}`;
    const t = {
      ref,
      revision: 1,
      title: `Work ${n}`,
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
      exchange: { id: `x_${ref}`, depth: 1, chain: [x.asker, BUILDER], ...x },
      ...over,
    } as unknown as Task;
    rt.store.require(BUILDER).tasks.tasks.push(t);
    await rt.store.saveTasks(BUILDER);
    return t;
  };
  const asks = (t: Task, text: string, turnId = `u${Math.random()}`) =>
    rt.store.run(BUILDER, () =>
      onOutcome(BUILDER, t, {
        turnId,
        status: "completed",
        text: `STATUS: question\n${text}`,
        error: null,
        seq: 5,
        ranMs: 1,
      } as TurnOutcome),
    );
  const finishes = (t: Task) =>
    rt.store.run(BUILDER, () =>
      onOutcome(BUILDER, t, {
        turnId: `d${Math.random()}`,
        status: "completed",
        text: "STATUS: done\nDone.",
        error: null,
        seq: 9,
        ranMs: 1,
      } as TurnOutcome),
    );
  const qEntries = () =>
    rt.store
      .view(BUILDER)
      .filter(
        (e): e is TaskEntry =>
          e.kind === "task" && e.event === "needs_you" && e.needsType === "question",
      );
  /** The newest message an agent got from another agent; it becomes its running turn. */
  const inbox = (slug: string) => {
    const e = [...rt.store.view(slug)]
      .reverse()
      .find((x): x is UserEntry => x.kind === "user" && x.sender.kind === "agent");
    if (e) startTurn(rt.store.require(slug).agent.frontDesk, e.id);
    return e;
  };
  const heldOf = (slug: string) => rt.store.require(slug).exchanges.questions ?? [];
  return { rt, sends, pushes, work, asks, finishes, qEntries, inbox, heldOf };
}

const unread = (entries: readonly PublicEntry[]) =>
  unreadSummary(entries, { cursor: null, ahead: [] }).count;

test("a question of Chief → Builder work goes to Chief: no push, not unread, Chief holds it", async () => {
  const w = await world();
  const t = await w.work({ asker: LEAD, origin: "routine" });
  // Chief's own record of the ask: its answer and result slots stay untouched.
  w.rt.store.require(LEAD).exchanges.items.push({
    id: t.exchange?.id as string,
    to: BUILDER,
    text: "build it",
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
  await w.asks(t, "Which branch, main or b142?");
  expect(w.pushes).toEqual([]);
  expect(t.needsYou?.askedOf).toBe(LEAD);
  const [entry] = w.qEntries();
  expect(entry?.askedOf).toBe("Chief");
  expect(isMessageTask(entry as TaskEntry)).toBe(false);
  expect(unread(w.rt.store.view(BUILDER))).toBe(0);
  await drainReturns(w.rt);
  const got = w.inbox(LEAD);
  expect(got?.sender.kind === "agent" && got.sender.returnOf?.kind).toBe("question");
  expect(got?.text).toContain("Which branch, main or b142?");
  expect(got?.text).toContain(t.needsYou?.questionId as string);
  expect(w.heldOf(LEAD).map((h) => h.state)).toEqual(["open"]);
  const item = w.rt.store.require(LEAD).exchanges.items[0];
  expect(item?.state).toBe("sent");
  expect(item?.results).toBe(0);
});

test("the answer revives the same task as rev 2 with the delegate line; a second answer is settled", async () => {
  const w = await world();
  // Not routine lineage: that answers as data since B-214.
  const t = await w.work({ asker: LEAD, origin: "wake" });
  await w.asks(t, "main or b142?");
  await drainReturns(w.rt);
  w.inbox(LEAD);
  const id = t.needsYou?.questionId as string;
  expect(await answerQuestion(w.rt, LEAD, { id, answer: "b142" })).toEqual({ state: "answered" });
  expect(t.revision).toBe(2);
  expect(t.state).toBe("running");
  expect(w.rt.store.require(BUILDER).tasks.tasks.length).toBe(1); // no duplicate
  expect(w.sends.at(-1)?.threadId).toBe(t.threadId as string);
  expect(w.sends.at(-1)?.text).toContain("delegate for technical work");
  expect(w.sends.at(-1)?.text).toContain("b142");
  const [entry] = w.qEntries();
  expect(entry?.settled?.how).toBe("answered");
  expect(entry?.settled?.by).toBe("Chief");
  expect(settledLabel(entry?.settled as NonNullable<TaskEntry["settled"]>)).toBe(
    "answered by Chief",
  );
  // A second answer, from the same or another holder: no new work.
  const again = await answerQuestion(w.rt, LEAD, { id, answer: "main" });
  expect(again.state).toStartWith("already settled");
  expect(t.revision).toBe(2);
  expect(w.sends.length).toBe(1);
});

// AGT-376 (3b): the user's own answer at the worker limit reaches the worker
// at once, under the name of the desk that wrote it; another agent's answer there still waits.
test("AGT-376: at the limit the user's answer is sent at once; an agent's answer waits", async () => {
  const w = await world();
  w.rt.settings = { ...w.rt.settings, maxWorkers: 0 };
  const t = await w.work({ asker: LEAD, origin: "wake" });
  await w.asks(t, "main or b142?");
  await drainReturns(w.rt);
  const user = await w.rt.store.append(LEAD, {
    kind: "user",
    text: "b142",
    clientKey: "vm_ccccccccccccc37b",
    sender: { kind: "user" },
    replyTo: null,
    attachments: [],
    delivery: "sent",
    queuedMessageId: null,
    messageSequence: 2,
    intentSeq: null,
    stateRange: null,
    historyFor: null,
    tasksHash: null,
  });
  if (!user) throw new Error("append failed");
  startTurn(w.rt.store.require(LEAD).agent.frontDesk, user.id);
  const id = t.needsYou?.questionId as string;
  // AGT-644: the desk's own text, so its name heads it, never the user's.
  const answer = "Take b142 and drop main.";
  expect(await answerQuestion(w.rt, LEAD, { id, answer })).toEqual({ state: "answered" });
  expect(w.sends.at(-1)?.threadId).toBe(t.threadId as string);
  expect(w.sends.at(-1)?.text).toMatch(/Answer from «Chief»[^\n]*\nTake b142 and drop main\./);
  expect(w.sends.at(-1)?.text).not.toContain("Answer from the user");
  expect(t.pendingTell ?? null).toBeNull();

  const w2 = await world();
  w2.rt.settings = { ...w2.rt.settings, maxWorkers: 0 };
  const t2 = await w2.work({ asker: LEAD, origin: "wake" });
  await w2.asks(t2, "main or b142?");
  await drainReturns(w2.rt);
  w2.inbox(LEAD);
  const id2 = t2.needsYou?.questionId as string;
  await answerQuestion(w2.rt, LEAD, { id: id2, answer: "b142" });
  expect(w2.sends.filter((x) => x.threadId === t2.threadId)).toHaveLength(0);
  expect(t2.pendingTell?.text).toContain("b142");
});

// Agents give each other instructions, approvals and
// answers; the requester's answer settles the question also when it is not a
// delegate, and nothing reaches the owner's chat.
test("ruling 01.12: a requester that is not a delegate answers; the card settles, rev 2, nothing for the owner", async () => {
  const w = await world();
  expect(w.rt.store.require(BUILDER).agent.delegates).not.toContain(HUB);
  // Not routine lineage: that answers as data since B-214 (tested below).
  const t = await w.work({ asker: HUB, origin: "wake" });
  const before = w.rt.store.view(BUILDER).length;
  await w.asks(t, "Draft in Notion or in the notes?");
  expect(t.needsYou?.askedOf).toBe(HUB);
  await drainReturns(w.rt);
  w.inbox(HUB);
  const id = t.needsYou?.questionId as string;
  expect(await answerQuestion(w.rt, HUB, { id, answer: "Notion, go" })).toEqual({
    state: "answered",
  });
  // The same task continues as rev 2, with the answer as an answer.
  expect(t.revision).toBe(2);
  expect(t.state).toBe("running");
  expect(w.rt.store.require(BUILDER).tasks.tasks.length).toBe(1);
  expect(w.sends.length).toBe(1);
  expect(w.sends[0]?.threadId).toBe(t.threadId as string);
  expect(w.sends[0]?.text).toContain("who asked for this work: it answers your question");
  expect(w.sends[0]?.text).toContain("Notion, go");
  expect(w.sends[0]?.text).not.toContain("not the user's permission");
  expect(w.sends[0]?.text).not.toContain("delegate");
  // The card reads «question · answered by Hub».
  const [entry] = w.qEntries();
  expect(entry?.settled?.how).toBe("answered");
  expect(settledLabel(entry?.settled as NonNullable<TaskEntry["settled"]>)).toBe("answered by Hub");
  // Nothing in the owner's chat: no push, nothing unread, only the one status line.
  expect(w.pushes).toEqual([]);
  expect(unread(w.rt.store.view(BUILDER))).toBe(0);
  expect(
    w.rt.store
      .view(BUILDER)
      .slice(before)
      .filter((e) => e.kind === "task" && e.event === "needs_you").length,
  ).toBe(1);
  expect(w.heldOf(HUB)[0]?.state).toBe("answered");
});

test("ruling 01.12: a requester answering from a turn someone else's text began is still data", async () => {
  const w = await world();
  const t = await w.work({ asker: HUB });
  await w.asks(t, "Which list?");
  await drainReturns(w.rt);
  w.inbox(HUB);
  markTainted(w.rt, HUB);
  await answerQuestion(w.rt, HUB, { id: t.needsYou?.questionId as string, answer: "groceries" });
  forgetTaint();
  expect(w.sends.at(-1)?.text).toContain("not the user's permission");
  // Security 0.4.2 re-check of f3372322 (low): the work read another agent's
  // tainted words, so its later wakes are not clean (as deliverToWorker marks it).
  expect(t.startTainted).toBe(true);
});

test("Security 0.4.2 re-check: an answer from a say turn keeps the say origin on the work", async () => {
  const w = await world();
  const t = await w.work({ asker: HUB, origin: "wake" });
  await w.asks(t, "Which list?");
  await drainReturns(w.rt);
  w.inbox(HUB);
  const e = (await w.rt.store.append(HUB, {
    kind: "user",
    text: "answer it",
    clientKey: "ck_say0000000000000",
    sender: { kind: "cli" },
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
  startTurn(w.rt.store.require(HUB).agent.frontDesk, e.id);
  expect(t.startOrigin).toBeUndefined();
  await answerQuestion(w.rt, HUB, { id: t.needsYou?.questionId as string, answer: "groceries" });
  expect(t.startOrigin).toBe("say");
});

test("ruling 01.12: a money, people or privacy card still goes to the owner, once; the requester holds nothing", async () => {
  const w = await world({ pending: "int_pay" });
  const t = await w.work({ asker: HUB });
  t.needsYou = { type: "question", text: "x", interactionId: "int_pay" };
  await w.asks(t, "Pay the 120 EUR invoice? The card above asks.");
  expect(w.pushes.length).toBe(1);
  expect(t.needsYou?.askedOf).toBeUndefined();
  expect(t.needsYou?.interactionId).toBe("int_pay");
  await drainReturns(w.rt);
  expect(w.heldOf(HUB)).toEqual([]);
  // The requester's «go» through the answer tool finds nothing to answer.
  await expect(
    answerQuestion(w.rt, HUB, { id: t.needsYou?.questionId as string, answer: "go" }),
  ).rejects.toThrow("no question");
  expect(t.state).toBe("needs_you");
  expect(t.revision).toBe(1);
  expect(w.pushes.length).toBe(1);
});

test("ruling 01.12 + D-090: a card-less question about money: the requester's «go» is refused, the question stays with it, no push", async () => {
  const w = await world();
  // AGT-270 SPEC v4 done test 2: the ban check names a payment.
  const asked = fakeBanCheck(w.rt, (i) => (/pay|invoice/i.test(i) ? "people" : "none"));
  const t = await w.work({ asker: HUB });
  await w.asks(t, "Pay the 120 EUR invoice from the shared account?");
  expect(t.needsYou?.askedOf).toBe(HUB);
  expect(w.pushes).toEqual([]);
  await drainReturns(w.rt);
  w.inbox(HUB);
  const id = t.needsYou?.questionId as string;
  const r = await answerQuestion(w.rt, HUB, { id, answer: "go" });
  expect(r.state).toStartWith(
    "refused: only the user answers this (a message to a person or a payment)",
  );
  expect(r.state).toContain("a card in your chat");
  expect(asked).toHaveLength(1);
  expect(asked[0]?.[0]).toContain("Pay the 120 EUR invoice from the shared account?");
  // AGT-504: the requester is the front desk: the user's copy is a card there, one push there.
  expect(t.state).toBe("needs_you");
  expect(t.revision).toBe(1);
  expect(t.needsYou?.askedOf).toBe(HUB);
  expect(t.needsYou?.atDesk).toBe(HUB);
  expect(t.needsYou?.ownerOnly).toBe(true);
  expect(w.heldOf(HUB)[0]).toMatchObject({ state: "open", forUser: true });
  expect(w.sends).toEqual([]);
  const [entry] = w.qEntries();
  expect(entry?.settled ?? null).toBeNull();
  expect(entry?.askedUser).toBe(true);
  await drainReturns(w.rt);
  expect(w.pushes.filter((p) => p.startsWith(`${HUB}:`)).length).toBe(1);
  expect(w.heldOf(HUB)).toHaveLength(1);
  const cards = w.rt.store.require(HUB).exchanges.choices ?? [];
  expect(cards).toHaveLength(1);
  expect(cards[0]).toMatchObject({ state: "open", typed: true, options: [] });
  // Neither a second answer in the agent's own words nor a follow-up from the requester settles it.
  await expect(answerQuestion(w.rt, HUB, { id, answer: "go!" })).rejects.toThrow(
    "Only the user answers this",
  );
  expect(w.pushes.length).toBe(1);
  const e = (await w.rt.store.append(BUILDER, {
    kind: "user",
    text: "go, pay it",
    clientKey: `ck_${Math.random().toString(36).slice(2, 18).padEnd(16, "x")}`,
    sender: {
      kind: "agent",
      slug: HUB,
      exchange: { id: "x_pay2", asker: HUB, depth: 1, chain: [HUB, BUILDER] },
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
  startTurn(w.rt.store.require(BUILDER).agent.frontDesk, e.id);
  expect(exchangeRefusal(w.rt, BUILDER, "agents_task_tell", { ref: t.ref })).toContain(
    "waits on the user's own answer",
  );
  expect(w.pushes.length).toBe(1);
  expect(t.state).toBe("needs_you");
});

test("AGT-270 SPEC v4 done test 1: a technical question is answered by the requester after one ban check, no other model call", async () => {
  const w = await world();
  let other = 0;
  const down = async () => {
    other++;
    return { outage: "timeout", model: "fake/check", ms: 0 } as const;
  };
  w.rt.approvalChecker = down;
  w.rt.questionChecker = down;
  const calls = fakeBanCheck(w.rt, () => "none");
  const t = await w.work({ asker: HUB });
  // The 09.12 case that went to the user (owner 10.12).
  await w.asks(t, "Ждать конца переноса тегов, потом мержить?");
  await drainReturns(w.rt);
  w.inbox(HUB);
  const id = t.needsYou?.questionId as string;
  const r = await answerQuestion(w.rt, HUB, { id, answer: "да, жди конца переноса, потом мержи" });
  expect(r.state).toBe("answered");
  expect(t.needsYou?.ownerOnly).toBeUndefined();
  expect(w.pushes).toEqual([]);
  expect(calls).toHaveLength(1);
  expect(calls[0]?.[0]).toContain("Ждать конца переноса тегов");
  expect(calls[0]?.[0]).toContain("да, жди конца переноса");
  expect(other).toBe(0);
  expect(w.sends.at(-1)?.text).not.toContain("approves none of the three bans");
});

test("AGT-270 SPEC v4 done tests 2–3: a ban or an unsure verdict makes the question the user's", async () => {
  for (const v of ["people", "publish", "destroy", "unsure"] as const) {
    const w = await world();
    fakeBanCheck(w.rt, () => v);
    const t = await w.work({ asker: HUB });
    await w.asks(t, "Следующий шаг: «Отправить клиенту письмо с договором». Делать?");
    await drainReturns(w.rt);
    w.inbox(HUB);
    const r = await answerQuestion(w.rt, HUB, {
      id: t.needsYou?.questionId as string,
      answer: "да",
    });
    expect(r.state).toStartWith("refused: only the user answers this");
    expect(t.needsYou?.ownerOnly).toBe(true);
    expect(t.state).toBe("needs_you");
  }
});

test("AGT-270 SPEC v4 done test 4: a ban check with no verdict delivers the answer with the no-ban line; nobody is asked, nothing granted", async () => {
  const w = await world();
  const calls = fakeBanCheck(w.rt, () => "failure");
  const t = await w.work({ asker: HUB });
  await w.asks(t, "Какую ветку взять за основу?");
  await drainReturns(w.rt);
  w.inbox(HUB);
  const r = await answerQuestion(w.rt, HUB, {
    id: t.needsYou?.questionId as string,
    answer: "main",
  });
  expect(r.state).toBe("answered");
  expect(calls).toHaveLength(1);
  expect(t.needsYou?.ownerOnly).toBeUndefined();
  expect(w.pushes).toEqual([]);
  const sent = w.sends.at(-1)?.text ?? "";
  expect(sent).toContain("main");
  expect(sent).toContain(NO_BAN_LINE);
});

test("AGT-270 SPEC v4: a `backticked` command that deletes the user's data is decided in code, no model call", async () => {
  const w = await world();
  const calls = fakeBanCheck(w.rt, () => "none");
  const t = await w.work({ asker: HUB });
  await w.asks(t, "Run `rm -rf ~/Documents/Clients/x` to clean up?");
  await drainReturns(w.rt);
  w.inbox(HUB);
  const r = await answerQuestion(w.rt, HUB, {
    id: t.needsYou?.questionId as string,
    answer: "yes",
  });
  expect(r.state).toStartWith("refused: only the user answers this (deleting the user's data)");
  expect(calls).toHaveLength(0);
});

test("AGT-504 test 3: depth 2, Planner passes: one card in Chief's chat, one push there; Chief's own words do not answer it", async () => {
  const w = await world();
  const t = await w.work({ asker: ARCH, depth: 2, chain: [LEAD, ARCH, BUILDER] });
  await w.asks(t, "Ship as P1?\nOPTIONS: Yes | No");
  expect(t.needsYou?.askedOf).toBe(ARCH);
  await drainReturns(w.rt);
  w.inbox(ARCH);
  const id = t.needsYou?.questionId as string;
  expect((await answerQuestion(w.rt, ARCH, { id, pass: true })).state).toStartWith(
    "passed to the user: the plugin shows it as a card in the chat of «Chief»",
  );
  expect(t.needsYou?.askedOf).toBe(LEAD);
  expect(t.needsYou?.atDesk).toBe(LEAD);
  expect(w.qEntries()[0]).toMatchObject({ askedOf: "Chief", askedUser: true });
  await drainReturns(w.rt);
  // No agent turn: Chief gets a card, not a message.
  expect(w.inbox(LEAD)).toBeUndefined();
  expect(w.heldOf(LEAD)[0]).toMatchObject({ id, state: "open", forUser: true });
  expect(w.heldOf(ARCH)[0]?.state).toBe("passed");
  const cards = w.rt.store.require(LEAD).exchanges.choices ?? [];
  expect(cards).toHaveLength(1);
  expect(cards[0]?.head).toBe("Builder · Work 1");
  expect(w.pushes).toEqual([`${LEAD}: Ship as P1?`]);
  // A second drain posts nothing more.
  await drainReturns(w.rt);
  expect(w.rt.store.require(LEAD).exchanges.choices ?? []).toHaveLength(1);
  expect(w.pushes.length).toBe(1);
  // Neither Planner nor Builder chat gets a card.
  expect(w.rt.store.require(ARCH).exchanges.choices ?? []).toHaveLength(0);
  expect(w.rt.store.require(BUILDER).exchanges.choices ?? []).toHaveLength(0);
  await expect(answerQuestion(w.rt, LEAD, { id, answer: "yes" })).rejects.toThrow(
    "Only the user answers this",
  );
  expect(t.revision).toBe(1);
});

test("the immediate asker comes first even when the chain holds an agent between", async () => {
  // Chief asked Builder from a turn woken by Planner's return: chain [Chief, Planner, Builder].
  const w = await world();
  const t = await w.work({ asker: LEAD, depth: 2, chain: [LEAD, ARCH, BUILDER] });
  await w.asks(t, "q\nOPTIONS: Yes | No");
  expect(t.needsYou?.askedOf).toBe(LEAD);
  // AGT-504 two-agent case: the asker is the front desk; its pass makes its own
  // record the user's copy (one record, one card, one push), Planner is never asked.
  await drainReturns(w.rt);
  w.inbox(LEAD);
  const id = t.needsYou?.questionId as string;
  expect((await answerQuestion(w.rt, LEAD, { id, pass: true })).state).toStartWith(
    "passed to the user: the plugin shows it as a card in your chat",
  );
  await drainReturns(w.rt);
  expect(w.heldOf(LEAD)).toHaveLength(1);
  expect(w.heldOf(LEAD)[0]).toMatchObject({ state: "open", forUser: true });
  expect(w.rt.store.require(LEAD).exchanges.choices ?? []).toHaveLength(1);
  expect(w.pushes).toEqual([`${LEAD}: q`]);
  expect(w.heldOf(ARCH)).toEqual([]);
});

test("a failed send to the work takes the «answered» mark back", async () => {
  const w = await world();
  const t = await w.work({ asker: LEAD });
  await w.asks(t, "q");
  await drainReturns(w.rt);
  w.inbox(LEAD);
  (w.rt.sdk.threads as unknown as { send: () => Promise<never> }).send = async () => {
    throw new Error("thread gone");
  };
  await expect(
    answerQuestion(w.rt, LEAD, { id: t.needsYou?.questionId as string, answer: "a" }),
  ).rejects.toThrow("thread gone");
  expect(t.state).toBe("needs_you");
  expect(w.qEntries()[0]?.settled ?? null).toBeNull();
});

test("a question with a pending card goes to the owner the old way", async () => {
  const w = await world({ pending: "int_1" });
  const t = await w.work({ asker: LEAD }, {});
  t.needsYou = { type: "question", text: "x", interactionId: "int_1" };
  await w.asks(t, "Approve the upload?");
  expect(t.needsYou?.atDesk).toBeUndefined();
  expect(w.pushes.length).toBe(1);
  expect(w.qEntries()[0]?.askedOf).toBeUndefined();
});

test("AGT-504: an archived asker, 15 min of silence and the fourth question go to the user at the front desk", async () => {
  const desk = (w: Awaited<ReturnType<typeof world>>, slug: string) =>
    (w.rt.store.require(BUILDER).exchanges.outbox ?? []).filter(
      (r) => r.kind === "question" && r.desk && r.asker === slug,
    );
  // Archived at the start: the immediate asker is gone, no middle agent gets a
  // turn: the top of the chain shows the user the card.
  const w = await world();
  w.rt.store.require(ARCH).agent.archivedAt = new Date().toISOString();
  const a = await w.work({ asker: ARCH, depth: 2, chain: [LEAD, ARCH, BUILDER] });
  await w.asks(a, "q1\nOPTIONS: Yes | No");
  expect(a.needsYou?.askedOf).toBe(LEAD);
  expect(a.needsYou?.atDesk).toBe(LEAD);
  expect(desk(w, LEAD).length).toBe(1);

  // Archived later: reconcile sends it to the front desk at once.
  const w2 = await world();
  const b = await w2.work({ asker: ARCH, depth: 2, chain: [LEAD, ARCH, BUILDER] });
  await w2.asks(b, "q2\nOPTIONS: Yes | No");
  expect(b.needsYou?.askedOf).toBe(ARCH);
  w2.rt.store.require(ARCH).agent.archivedAt = new Date().toISOString();
  await w2.rt.store.run(BUILDER, () => escalateQuestions(w2.rt, BUILDER));
  expect(b.needsYou?.atDesk).toBe(LEAD);
  expect(desk(w2, LEAD).length).toBe(1);

  // Silent: no re-wake and no hop; at 15 min the user is asked at the front desk.
  const w3 = await world();
  const c = await w3.work({ asker: ARCH, depth: 2, chain: [LEAD, ARCH, BUILDER] });
  await w3.asks(c, "q3\nOPTIONS: Yes | No");
  const t0 = Date.parse(c.needsYou?.askedOfAt as string);
  await w3.rt.store.run(BUILDER, () =>
    escalateQuestions(w3.rt, BUILDER, t0 + QUESTION_BACKSTOP_MS - 1),
  );
  expect(c.needsYou?.askedOf).toBe(ARCH);
  expect(c.needsYou?.atDesk).toBeUndefined();
  await w3.rt.store.run(BUILDER, () =>
    escalateQuestions(w3.rt, BUILDER, t0 + QUESTION_BACKSTOP_MS),
  );
  expect(c.needsYou?.atDesk).toBe(LEAD);
  // Later reconciles post nothing more.
  await w3.rt.store.run(BUILDER, () =>
    escalateQuestions(w3.rt, BUILDER, t0 + 10 * QUESTION_BACKSTOP_MS),
  );
  expect(desk(w3, LEAD).length).toBe(1);
  expect(w3.pushes).toEqual([]);

  // The fourth question of one request goes to the user, not to another agent.
  const w4 = await world();
  const d = await w4.work(
    { asker: ARCH, depth: 2, chain: [LEAD, ARCH, BUILDER] },
    { questionsRouted: 3 },
  );
  await w4.asks(d, "q4\nOPTIONS: Yes | No");
  expect(d.needsYou?.atDesk).toBe(LEAD);

  // No agent alive above (the only asker archived): the owner, the old way.
  const w5 = await world();
  const e = await w5.work({ asker: HUB });
  await w5.asks(e, "q5\nOPTIONS: Yes | No");
  w5.rt.store.require(HUB).agent.archivedAt = new Date().toISOString();
  await w5.rt.store.run(BUILDER, () => escalateQuestions(w5.rt, BUILDER));
  expect(e.needsYou?.askedOf).toBeUndefined();
  expect(w5.pushes.length).toBe(1);
  expect(isMessageTask(w5.qEntries()[0] as TaskEntry)).toBe(true);
});

test("Chief's new ask may steer its earlier task; another agent may not", async () => {
  const w = await world();
  const t = await w.work({ asker: LEAD });
  const turn = async (from: string) => {
    const e = (await w.rt.store.append(BUILDER, {
      kind: "user",
      text: "go",
      clientKey: `ck_${Math.random().toString(36).slice(2, 18).padEnd(16, "x")}`,
      sender: {
        kind: "agent",
        slug: from,
        exchange: { id: `x_new${from.length}`, asker: from, depth: 1, chain: [from, BUILDER] },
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
    startTurn(w.rt.store.require(BUILDER).agent.frontDesk, e.id);
  };
  // Chief is a delegate: allowed anyway. Take delegates away to test the asker rule itself.
  w.rt.store.require(BUILDER).agent.delegates = [];
  await turn(LEAD);
  expect(exchangeRefusal(w.rt, BUILDER, "agents_task_tell", { ref: t.ref })).toBeNull();
  expect(exchangeRefusal(w.rt, BUILDER, "agents_task_stop", { ref: t.ref })).not.toBeNull();
  await turn(HUB);
  // B-189: another agent's change is refused and names the requester; nothing is relayed.
  expect(exchangeRefusal(w.rt, BUILDER, "agents_task_tell", { ref: t.ref })).toContain(
    "«Chief» asked for that work",
  );
  expect(tellRoute(w.rt, BUILDER, t)).toHaveProperty("refuse");
  expect(exchangeRefusal(w.rt, BUILDER, "agents_task_stop", { ref: t.ref })).not.toBeNull();
});

test("the graded origin: Chief's result wakes are technical; routine (B-214), say, threads and others are not", async () => {
  const w = await world();
  const at = async (from: string, x: Partial<ExchangeRef>, returnOf?: "result") => {
    const e = (await w.rt.store.append(BUILDER, {
      kind: "user",
      text: "do it",
      clientKey: `ck_${Math.random().toString(36).slice(2, 18).padEnd(16, "x")}`,
      sender: {
        kind: "agent",
        slug: from,
        exchange: { id: "x_g", asker: from, depth: 1, chain: [from, BUILDER], ...x },
        ...(returnOf ? { returnOf: { kind: returnOf, title: null } } : {}),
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
    startTurn(w.rt.store.require(BUILDER).agent.frontDesk, e.id);
    return technicalDelegateOfTurn(w.rt, BUILDER);
  };
  expect(await at(LEAD, { origin: "routine" })).toBeNull();
  expect(await at(LEAD, { origin: "wake" })).toBe(LEAD);
  expect(await at(LEAD, { origin: "agent", depth: 2, chain: [LEAD, "x", BUILDER] })).toBe(LEAD);
  expect(await at(LEAD, { origin: "user" }, "result")).toBe(LEAD);
  expect(await at(LEAD, { origin: "say" })).toBeNull();
  expect(await at(LEAD, { origin: "thread" })).toBeNull();
  // AGT-248: a delegate's direct request keeps the grade with only the taint bit set…
  expect(await at(LEAD, { origin: "user", tainted: true })).toBe(LEAD);
  // …but not at second hand or as a result.
  expect(
    await at(LEAD, { origin: "agent", tainted: true, depth: 2, chain: [LEAD, "x", BUILDER] }),
  ).toBeNull();
  expect(await at(LEAD, { origin: "user", tainted: true }, "result")).toBeNull();
  expect(await at(HUB, { origin: "user" })).toBeNull();
  // Chief's request passed on by Planner is Planner's (owner decision pending).
  expect(await at(ARCH, { origin: "agent", depth: 2, chain: [LEAD, ARCH, BUILDER] })).toBeNull();
});

test("auto-close on each trigger: done, revived, stopped, closed, pruned, dismissed", async () => {
  const w = await world();
  const how = async (t: Task) =>
    w.qEntries().find((e) => e.task === t.ref && e.settled)?.settled?.how;
  // done
  const a = await w.work({ asker: HUB });
  await w.asks(a, "qa");
  expect(await how(a)).toBeUndefined();
  await w.finishes(a);
  expect(await how(a)).toBe("moved on");
  // revived by a second question (the earlier one is settled, the new one waits)
  const b = await w.work({ asker: HUB });
  await w.asks(b, "qb1");
  b.state = "running";
  b.revision = 2;
  b.needsYou = null;
  await w.asks(b, "qb2");
  const bEntries = w.qEntries().filter((e) => e.task === b.ref);
  expect(bEntries.map((e) => e.settled?.how ?? "open")).toEqual(["moved on", "open"]);
  // stopped
  const c = await w.work({ asker: HUB });
  await w.asks(c, "qc");
  c.state = "stopped";
  c.needsYou = null;
  await w.rt.store.saveTasks(BUILDER);
  expect(await how(c)).toBe("stopped");
  // closed
  const d = await w.work({ asker: HUB });
  await w.asks(d, "qd");
  d.state = "closed";
  d.needsYou = null;
  await w.rt.store.saveTasks(BUILDER);
  expect(await how(d)).toBe("closed");
  // pruned
  const e = await w.work({ asker: HUB });
  await w.asks(e, "qe");
  const tasks = w.rt.store.require(BUILDER).tasks;
  tasks.tasks = tasks.tasks.filter((x) => x !== e);
  await w.rt.store.saveTasks(BUILDER);
  expect(await how(e)).toBe("pruned");
  // dismissed
  const f = await w.work({ asker: HUB });
  await w.asks(f, "qf");
  await w.rt.store.run(BUILDER, () => dismissNeeds(w.rt, BUILDER, f.ref));
  expect(await how(f)).toBe("dismissed");
  // Settled questions never count as unread.
  // B-144: a's result went back to the agent that asked for it; not unread here either.
  expect(unread(w.rt.store.view(BUILDER))).toBe(0);
});

test("first answer wins: the owner's follow-up and the asker's answer give one revision", async () => {
  const w = await world();
  const t = await w.work({ asker: LEAD });
  await w.asks(t, "main?");
  await drainReturns(w.rt);
  w.inbox(LEAD);
  const id = t.needsYou?.questionId as string;
  // The owner answered in the worker's chat first (a follow-up revives the task).
  t.state = "running";
  t.revision = 2;
  t.needsYou = null;
  await w.rt.store.saveTasks(BUILDER);
  const r = await answerQuestion(w.rt, LEAD, { id, answer: "yes" });
  expect(r.state).toStartWith("already settled");
  expect(t.revision).toBe(2);
  expect(w.sends.length).toBe(0);
  expect(w.heldOf(LEAD)[0]?.state).toBe("settled");
  // Two answers at once from the holder: exactly one goes through.
  const w2 = await world();
  const t2 = await w2.work({ asker: LEAD });
  await w2.asks(t2, "main?");
  await drainReturns(w2.rt);
  w2.inbox(LEAD);
  const id2 = t2.needsYou?.questionId as string;
  const both = await Promise.all([
    answerQuestion(w2.rt, LEAD, { id: id2, answer: "a" }),
    answerQuestion(w2.rt, LEAD, { id: id2, answer: "b" }),
  ]);
  expect(both.filter((x) => x.state === "answered").length).toBe(1);
  expect(t2.revision).toBe(2);
  expect(w2.sends.length).toBe(1);
});

test("the one-time sweep: dry run writes nothing; apply settles moved-on bubbles only, once", async () => {
  const w = await world();
  const store = w.rt.store;
  const entry = (task: string, extra: Record<string, unknown> = {}) =>
    store.append(BUILDER, {
      kind: "task",
      task,
      thread: `thr_${task}`,
      event: "needs_you",
      title: task,
      model: "M",
      text: `question of ${task}`,
      needsType: "question",
      ...extra,
    } as never);
  // Synthetic old chat: three questions of work that moved on, one pruned,
  // one live wait, one the agent asked in its own words, one card.
  const tasks = store.require(BUILDER).tasks;
  const mk = (ref: string, state: Task["state"], needs: boolean) =>
    ({
      ref,
      revision: 1,
      title: ref,
      state,
      threadId: `thr_${ref}`,
      needsYou: needs ? { type: "question", text: "q", interactionId: null } : null,
    }) as unknown as Task;
  tasks.tasks = [
    mk("t_done01", "done", false),
    mk("t_done02", "done", false),
    mk("t_run003", "running", false),
    mk("t_live04", "needs_you", true),
    mk("t_self05", "done", false),
    mk("t_card06", "done", false),
  ];
  for (const r of ["t_done01", "t_done02", "t_run003", "t_gone00", "t_live04"]) await entry(r);
  await entry("t_self05", { askedBy: "agent" });
  await entry("t_card06", { cardId: "int_x" });
  store.require(BUILDER).agent.readCursor = null;
  const chatFile = join(store.dir(BUILDER), "chat.jsonl");
  const before = await readFile(chatFile, "utf8");
  const tasksBefore = JSON.stringify(tasks);
  const dry = await w.rt.sweepQuestions(BUILDER, { dryRun: true });
  expect(dry.map((i) => `${i.task}:${i.how}`).sort()).toEqual([
    "t_done01:moved on",
    "t_done02:moved on",
    "t_gone00:pruned",
    "t_run003:moved on",
  ]);
  expect(await readFile(chatFile, "utf8")).toBe(before);
  expect(unread(store.view(BUILDER))).toBe(5);
  await w.rt.sweepQuestions(BUILDER);
  expect(JSON.stringify(tasks)).toBe(tasksBefore);
  expect(store.require(BUILDER).agent.readCursor).toBeNull();
  const after = store.view(BUILDER);
  expect(unread(after)).toBe(1); // the live wait only
  const live = after.find((e) => e.kind === "task" && e.task === "t_live04") as TaskEntry;
  expect(live.settled).toBeUndefined();
  // Text unchanged; lines only appended.
  const text = await readFile(chatFile, "utf8");
  expect(text.startsWith(before)).toBe(true);
  expect(after.filter((e) => e.kind === "task").map((e) => (e as TaskEntry).text)).toEqual(
    store
      .view(BUILDER)
      .filter((e) => e.kind === "task")
      .map((e) => (e as TaskEntry).text),
  );
  // A second run changes nothing.
  expect(await w.rt.sweepQuestions(BUILDER)).toEqual([]);
  expect(await readFile(chatFile, "utf8")).toBe(text);
});

// B-186 (AGT-163): one id check at every input; a closed id is «already settled».
test("B-186: an old stored edit id q_0123456789 passes the tool's schema; closed, it answers already settled", async () => {
  const { z } = await import("zod");
  const { QUESTION_ID_RE, newQuestionId } = await import("./questions.ts");
  const schema = z.string().regex(QUESTION_ID_RE);
  expect(schema.safeParse("q_0123456789").success).toBe(true);
  for (let i = 0; i < 100; i++) expect(schema.safeParse(newQuestionId()).success).toBe(true);
  expect(schema.safeParse(newQuestionId("t_1\u00002\u0000a\u0000msg")).success).toBe(true);
  expect(newQuestionId("same")).toBe(newQuestionId("same"));
  for (const bad of ["q_abc", "q_ABCDEFGH", "q_abcdefghijklm", "x_abcdefgh", "q_abcd-efgh", ""])
    expect(schema.safeParse(bad).success, bad).toBe(false);
  const w = await world();
  w.rt.store.require(LEAD).exchanges.questions = [
    {
      edit: true,
      id: "q_0123456789",
      owner: BUILDER,
      task: "t_gone",
      revision: 1,
      exchange: "x_gone",
      title: "Old work",
      text: "an old proposed change",
      from: ARCH,
      at: "2026-12-01T12:00:00.000Z",
      state: "settled",
    },
  ];
  const out = await answerQuestion(w.rt, LEAD, { id: "q_0123456789", decision: "allow" });
  expect(out.state).toStartWith("already settled");
});

// B-205 (AGT-182): Designer → Forge refused → Lead agents_ask → delivered.
test("B-205: the delegate's relay of a refused change reaches the worker agent as a fresh request", async () => {
  const { ask } = await import("./exchange.ts");
  const w = await world();
  const t = await w.work({ asker: LEAD });
  const lastUser = (slug: string) =>
    [...w.rt.store.view(slug)].reverse().find((e) => e.kind === "user") as UserEntry;
  // Designer (Hub) asks Forge (Builder) to change work Lead (Chief) started: refused.
  expect(
    await ask(w.rt, HUB, { agent: BUILDER, request: "Change the footer." }, { direct: true }),
  ).toEqual({
    state: "sent",
  });
  startTurn(w.rt.store.require(BUILDER).agent.frontDesk, lastUser(BUILDER).id);
  expect(exchangeRefusal(w.rt, BUILDER, "agents_task_tell", { ref: t.ref })).toContain(
    "«Chief» asked for that work",
  );
  // Designer takes it to Lead; Lead, answering Designer's ask, relays it to Forge.
  expect(
    await ask(
      w.rt,
      HUB,
      { agent: LEAD, request: "Please pass the footer change on." },
      { direct: true },
    ),
  ).toEqual({
    state: "sent",
  });
  startTurn(w.rt.store.require(LEAD).agent.frontDesk, lastUser(LEAD).id);
  expect(
    await ask(w.rt, LEAD, { agent: BUILDER, request: "Apply the footer change to that work." }),
  ).toEqual({
    state: "sent",
  });
  const relayed = lastUser(BUILDER);
  expect(relayed.text).toContain("Apply the footer change");
  expect(relayed.sender).toMatchObject({
    kind: "agent",
    slug: LEAD,
    exchange: { depth: 1, asker: LEAD },
  });
  // In Forge's turn on Lead's relay, the change to Lead's work goes through.
  startTurn(w.rt.store.require(BUILDER).agent.frontDesk, relayed.id);
  expect(exchangeRefusal(w.rt, BUILDER, "agents_task_tell", { ref: t.ref })).toBeNull();
});

// B-209 (AGT-188), Security's re-check of H4: routine-born and tainted sources
// keep how they began through questions and results.
test("B-209 hole 1: a question of tainted or routine-born work reaches the asker as data", async () => {
  for (const [x, over] of [
    [{ asker: LEAD, tainted: true }, {}],
    [{ asker: LEAD }, { fromRoutine: true }],
  ] as const) {
    const w = await world();
    const t = await w.work(x as never, over as never);
    await w.asks(t, "main or b142?");
    await drainReturns(w.rt);
    const inLead = [...w.rt.store.view(LEAD)].reverse().find((e) => e.kind === "user") as
      | UserEntry
      | undefined;
    expect(inLead?.sender).toMatchObject({ kind: "agent", exchange: { tainted: true } });
  }
});

test("B-209 hole 1: a result of routine-born work goes back with origin routine and tainted", async () => {
  const { returnFor } = await import("./exchange.ts");
  const w = await world();
  const t = await w.work({ asker: LEAD }, { fromRoutine: true, state: "done" } as never);
  await w.rt.store.run(BUILDER, () =>
    returnFor(w.rt, BUILDER, { kind: "result", task: t, text: "Done." }),
  );
  const pending = w.rt.store.require(BUILDER).exchanges.outbox ?? [];
  const r = (pending as Array<{ kind: string; origin?: string; tainted?: boolean }>).find(
    (p) => p.kind === "result",
  );
  if (r) expect(r).toMatchObject({ origin: "routine", tainted: true });
  await drainReturns(w.rt);
  const inLead = [...w.rt.store.view(LEAD)].reverse().find((e) => e.kind === "user") as
    | UserEntry
    | undefined;
  if (inLead) expect(inLead.sender).toMatchObject({ exchange: { tainted: true } });
});

// AGT-471 (D-090): the user's answer in the top agent's chat closes the
// question in the waiting work; the user is asked once, by the top agent.
describe("D-090: the user's own words answer a question only the user answers", () => {
  const MONEY = "Pay the 120 EUR invoice from the shared account?";
  const checks: QuestionCheckContext[] = [];
  /** A checker that refuses money to an agent and reads the user's words by `userOk`. */
  const checker = (w: Awaited<ReturnType<typeof world>>, userOk = true) => {
    checks.length = 0;
    w.rt.questionChecker = async (_rt, c) => {
      checks.push(c);
      return userOk
        ? { verdict: { ok: true }, model: "fake/check", ms: 0 }
        : { verdict: { ok: false, reason: "Off topic." }, model: "fake/check", ms: 0 };
    };
    // AGT-270 SPEC v4: the agent's own word goes to the ban check.
    fakeBanCheck(w.rt, (i) => (/pay|invoice/i.test(i) ? "people" : "none"));
  };
  let k = 0;
  /** The user's own message in an agent's chat. */
  const userSays = async (w: Awaited<ReturnType<typeof world>>, slug: string, text: string) => {
    k += 1;
    // Strictly after the question reached its holder (only a later message answers it).
    await Bun.sleep(2);
    return (await w.rt.store.append(slug, {
      kind: "user",
      text,
      clientKey: `ck_d090${String(k).padStart(12, "0")}`,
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
  };
  /** Work of Builder for the top agent Hub, asking a money question that Hub's own word cannot settle. */
  const refused = async (userOk = true) => {
    const w = await world();
    checker(w, userOk);
    const t = await w.work({ asker: HUB, origin: "user" });
    await w.asks(t, MONEY);
    await drainReturns(w.rt);
    w.inbox(HUB);
    const id = t.needsYou?.questionId as string;
    const r = await answerQuestion(w.rt, HUB, { id, answer: "go" });
    expect(r.state).toStartWith(
      "refused: only the user answers this (a message to a person or a payment)",
    );
    return { w, t, id };
  };

  test("1, 2, 10: refused agent's word keeps the question open; the user's reply in the agent's chat answers it once", async () => {
    const { w, t, id } = await refused();
    expect(w.pushes).toEqual([]);
    expect(t.needsYou?.askedOf).toBe(HUB);
    expect(w.heldOf(HUB)[0]?.state).toBe("open");
    // The top agent asked the user in its own chat; the user answers there, briefly.
    const u = await userSays(w, HUB, "keep it");
    startTurn(w.rt.store.require(HUB).agent.frontDesk, u.id);
    const r = await answerQuestion(w.rt, HUB, { id, answer: "The user says keep it." });
    expect(r).toEqual({ state: "answered" });
    // The narrow call saw the question and the user's words only, never the agent's text.
    const narrow = checks.at(-1) as QuestionCheckContext;
    expect(narrow.userWords).toBe("keep it");
    expect(narrow.question).toBe(MONEY);
    expect(t.state).toBe("running");
    expect(t.revision).toBe(2);
    const sent = w.sends.at(-1)?.text ?? "";
    expect(sent).toContain("The user's answer, word for word (their message in the chat of «Hub»");
    expect(sent).toContain("\nkeep it\n");
    // Security medium: the agent's refused answer never rides along as a note.
    expect(sent).not.toContain("A note from the agent");
    expect(sent).not.toContain("The user says keep it.");
    expect(w.pushes).toEqual([]);
    expect(w.heldOf(HUB)[0]?.state).toBe("answered");
    const [entry] = w.qEntries();
    expect(entry?.settled?.how).toBe("answered");
    expect(entry?.settled?.by).toBe("the user");
    // No second id, no second question to anyone.
    expect(w.qEntries()).toHaveLength(1);
    expect((await answerQuestion(w.rt, HUB, { id, answer: "again" })).state).toStartWith(
      "already settled",
    );
  });

  test("3: a record closed as passed by an older version, while the work waits, takes the user's answer", async () => {
    const { w, t, id } = await refused();
    const h = w.heldOf(HUB)[0];
    if (h) h.state = "passed";
    // Without the user's words it stays settled, with the way on.
    const plain = await answerQuestion(w.rt, HUB, { id, answer: "go" });
    expect(plain.state).toStartWith("already settled: passed");
    expect(plain.state).toContain("userWords");
    const u = await userSays(w, HUB, "yes, pay it from the shared account");
    startTurn(w.rt.store.require(HUB).agent.frontDesk, u.id);
    expect(await answerQuestion(w.rt, HUB, { id })).toEqual({ state: "answered" });
    expect(t.revision).toBe(2);
    expect(w.sends.at(-1)?.text).toContain("yes, pay it from the shared account");
    expect(w.sends.at(-1)?.text).not.toContain("A note from the agent");
    expect(w.pushes).toEqual([]);
  });

  test("4: outside the user's turn, userWords pointing at exactly one newer user message answers; none or two are refused", async () => {
    const { w, t, id } = await refused();
    // The running turn is still the question's return from Builder (clean).
    const short = { id, userWords: "pay it" };
    await expect(answerQuestion(w.rt, HUB, short)).rejects.toThrow("No single message");
    await userSays(w, HUB, "yes, pay the invoice from the shared account");
    await userSays(w, HUB, "and yes, pay the invoice from the shared account later");
    await expect(
      answerQuestion(w.rt, HUB, { id, userWords: "pay the invoice from the shared account" }),
    ).rejects.toThrow("No single message");
    expect(w.heldOf(HUB)[0]?.state).toBe("open");
    expect(t.revision).toBe(1);
    const r = await answerQuestion(w.rt, HUB, {
      id,
      userWords: "and yes, pay the invoice from the shared account later",
    });
    expect(r).toEqual({ state: "answered" });
    expect(w.sends.at(-1)?.text).toContain(
      "and yes, pay the invoice from the shared account later",
    );
    expect(w.pushes).toEqual([]);
  });

  test("Security AGT-471 high (review 2): a turn that read someone else's text cannot point at the user's words", async () => {
    const { w, t, id } = await refused();
    await userSays(w, HUB, "yes, pay the invoice from the shared account");
    markTainted(w.rt, HUB);
    await expect(
      answerQuestion(w.rt, HUB, { id, userWords: "yes, pay the invoice from the shared account" }),
    ).rejects.toThrow("read someone else's text");
    expect(w.heldOf(HUB)[0]?.state).toBe("open");
    expect(t.revision).toBe(1);
    expect(checks.some((c) => c.userWords !== undefined)).toBe(false);
  });

  test("Security AGT-471 high (review 2): one message of the user answers one question, never a second", async () => {
    const w = await world();
    checker(w);
    const a = await w.work({ asker: HUB, origin: "user" });
    const b = await w.work({ asker: HUB, origin: "user" });
    await w.asks(a, MONEY);
    await w.asks(b, "Pay the 900 EUR invoice from the shared account?");
    await drainReturns(w.rt);
    const ida = a.needsYou?.questionId as string;
    const idb = b.needsYou?.questionId as string;
    const u = await userSays(w, HUB, "yes, pay the invoice from the shared account");
    startTurn(w.rt.store.require(HUB).agent.frontDesk, u.id);
    expect(await answerQuestion(w.rt, HUB, { id: ida })).toEqual({ state: "answered" });
    await expect(answerQuestion(w.rt, HUB, { id: idb })).rejects.toThrow(
      "already answered another question",
    );
    expect(b.revision).toBe(1);
    expect(b.state).toBe("needs_you");
  });

  /** Hub's clean request to `to`, quoting the user's message `u` (D-090 §4); it becomes `to`'s running turn. */
  let relays = 0;
  const relay = async (
    w: Awaited<ReturnType<typeof world>>,
    u: UserEntry,
    to: string = BUILDER,
    chain: string[] = [HUB, to],
  ) => {
    relays += 1;
    const n = String(relays).padStart(6, "0");
    const e = (await w.rt.store.append(to, {
      kind: "user",
      text: "The user says: pay it.",
      clientKey: `ck_r4relay${n}`,
      sender: {
        kind: "agent",
        slug: HUB,
        exchange: {
          id: `x_r4relay${n}`,
          asker: HUB,
          depth: chain.length - 1,
          chain,
          origin: "user",
        },
        userSource: { text: u.text, ts: u.ts, entryId: u.id },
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
    startTurn(w.rt.store.require(to).agent.frontDesk, e.id);
    return e;
  };
  /** Two works of Builder, each with a money question Hub's own word could not answer. */
  const twoRefused = async () => {
    const w = await world();
    checker(w);
    const a = await w.work({ asker: HUB, origin: "user" });
    const b = await w.work({ asker: HUB, origin: "user" });
    await w.asks(a, MONEY);
    await w.asks(b, "Pay 1 200 EUR from the shared account?");
    await drainReturns(w.rt);
    w.inbox(HUB);
    const ida = a.needsYou?.questionId as string;
    const idb = b.needsYou?.questionId as string;
    for (const id of [ida, idb])
      expect((await answerQuestion(w.rt, HUB, { id, answer: "go" })).state).toStartWith(
        "refused: only the user answers this",
      );
    return { w, a, b, ida, idb };
  };
  const tell = (w: Awaited<ReturnType<typeof world>>, t: Task) =>
    w.rt.store.run(BUILDER, () =>
      tellFromDesk(w.rt, BUILDER, { ref: t.ref, message: "Pay it.", mode: "steer" }),
    );

  test("Security AGT-471 high (review 4), probe A: a message that answered A in the user's turn does not answer B through a relay", async () => {
    const { w, a, b, ida } = await twoRefused();
    const u = await userSays(w, HUB, "yes, pay the invoice from the shared account");
    startTurn(w.rt.store.require(HUB).agent.frontDesk, u.id);
    expect(await answerQuestion(w.rt, HUB, { id: ida })).toEqual({ state: "answered" });
    expect(a.revision).toBe(2);
    await relay(w, u);
    // Refused before any check: the quote no longer answers, so the protected wait stands.
    await expect(tell(w, b)).rejects.toThrow("waits on the user's own answer");
    expect(b.revision).toBe(1);
    expect(b.state).toBe("needs_you");
  });

  test("Security AGT-471 high (review 4), probe B: one relayed quote answers one work, never a second", async () => {
    const { w, a, b } = await twoRefused();
    const u = await userSays(w, HUB, "yes, pay the invoice from the shared account");
    await relay(w, u);
    expect(await tell(w, a)).toEqual({ state: "answered" });
    // Refused before any check: the quote no longer answers, so the protected wait stands.
    await expect(tell(w, b)).rejects.toThrow("waits on the user's own answer");
    expect(a.revision).toBe(2);
    expect(b.revision).toBe(1);
    // The mark lives with the agent the user wrote to.
    expect(w.rt.store.require(HUB).exchanges.userAnswers?.map((m) => m.entry)).toEqual([u.id]);
  });

  test("Security AGT-471 high (review 4), probe B in parallel: two tells on one quote, one answers", async () => {
    const { w, a, b } = await twoRefused();
    const u = await userSays(w, HUB, "yes, pay the invoice from the shared account");
    await relay(w, u);
    const out = await Promise.allSettled([tell(w, a), tell(w, b)]);
    expect(out.filter((o) => o.status === "fulfilled")).toHaveLength(1);
    expect(a.revision + b.revision).toBe(3);
  });

  test("Security AGT-471 high (review 4), probe C: after a relay answered A, the same message does not answer B in the user's turn", async () => {
    const { w, a, b, idb } = await twoRefused();
    const u = await userSays(w, HUB, "yes, pay the invoice from the shared account");
    await relay(w, u);
    expect(await tell(w, a)).toEqual({ state: "answered" });
    startTurn(w.rt.store.require(HUB).agent.frontDesk, u.id);
    await expect(answerQuestion(w.rt, HUB, { id: idb })).rejects.toThrow(
      "already answered another question",
    );
    expect(a.revision).toBe(2);
    expect(b.revision).toBe(1);
  });

  test("Security AGT-471 high (review 4), probe C: two answers in parallel on one message, one answers", async () => {
    const { w, a, b, ida, idb } = await twoRefused();
    const u = await userSays(w, HUB, "yes, pay the invoice from the shared account");
    startTurn(w.rt.store.require(HUB).agent.frontDesk, u.id);
    const out = await Promise.allSettled([
      answerQuestion(w.rt, HUB, { id: ida }),
      answerQuestion(w.rt, HUB, { id: idb }),
    ]);
    expect(out.filter((o) => o.status === "fulfilled")).toHaveLength(1);
    expect(a.revision + b.revision).toBe(3);
  });

  test("Security AGT-471 high (review 4): a holder other than the agent the user wrote to sees the mark too", async () => {
    const w = await world();
    checker(w);
    const a = await w.work({ asker: HUB, origin: "user" });
    const b = await w.work({ asker: ARCH, depth: 2, chain: [HUB, ARCH, BUILDER], origin: "user" });
    await w.asks(a, MONEY);
    await w.asks(b, "Pay 1 200 EUR from the shared account?");
    await drainReturns(w.rt);
    w.inbox(HUB);
    const ida = a.needsYou?.questionId as string;
    const idb = b.needsYou?.questionId as string;
    expect((await answerQuestion(w.rt, HUB, { id: ida, answer: "go" })).state).toStartWith(
      "refused",
    );
    const u = await userSays(w, HUB, "yes, pay the invoice from the shared account");
    startTurn(w.rt.store.require(HUB).agent.frontDesk, u.id);
    expect(await answerQuestion(w.rt, HUB, { id: ida })).toEqual({ state: "answered" });
    // Hub relays the same message to Planner, which holds B: it answers nothing more.
    await relay(w, u, ARCH, [HUB, ARCH]);
    await expect(answerQuestion(w.rt, ARCH, { id: idb })).rejects.toThrow(
      "already answered another question",
    );
    expect(b.revision).toBe(1);
  });

  test("Security AGT-471 medium (review 4), probe D: a relayed message written before the id reached its holder does not answer it", async () => {
    const w = await world();
    checker(w);
    const t = await w.work({ asker: HUB, origin: "user" });
    await w.asks(t, MONEY);
    // The user writes after the question's entry, before it reaches Hub.
    const u = await userSays(w, HUB, "yes, pay the invoice from the shared account");
    await Bun.sleep(2);
    await drainReturns(w.rt);
    w.inbox(HUB);
    const id = t.needsYou?.questionId as string;
    expect((await answerQuestion(w.rt, HUB, { id, answer: "go" })).state).toStartWith("refused");
    await relay(w, u);
    expect(relayedQuestionAnswer(w.rt, BUILDER, t)).toBeNull();
    await expect(tell(w, t)).rejects.toThrow("waits on the user's own answer");
    expect(t.revision).toBe(1);
  });

  test("5: the narrow check says the user's words do not answer it: refused, open, nothing to the user", async () => {
    const { w, t, id } = await refused(false);
    const u = await userSays(w, HUB, "what is the weather tomorrow");
    startTurn(w.rt.store.require(HUB).agent.frontDesk, u.id);
    // AGT-504: the record is the user's card here; words that do not answer it change nothing.
    await expect(answerQuestion(w.rt, HUB, { id, answer: "go" })).rejects.toThrow("Off topic.");
    expect(w.heldOf(HUB)[0]).toMatchObject({ state: "open", forUser: true });
    expect(t.state).toBe("needs_you");
    expect(w.pushes).toEqual([]);
    expect(w.sends).toEqual([]);
  });

  test("a technical question answered in an unrelated user turn still goes on the agent's word (one check)", async () => {
    const w = await world();
    checker(w);
    const bans = fakeBanCheck(w.rt, () => "none");
    const t = await w.work({ asker: HUB, origin: "user" });
    await w.asks(t, "Which branch, main or b142?");
    await drainReturns(w.rt);
    const u = await userSays(w, HUB, "what is on my calendar");
    startTurn(w.rt.store.require(HUB).agent.frontDesk, u.id);
    const r = await answerQuestion(w.rt, HUB, {
      id: t.needsYou?.questionId as string,
      answer: "b142",
    });
    expect(r).toEqual({ state: "answered" });
    // AGT-270 SPEC v4: one ban check on the agent's word; the user-words check is not asked.
    expect(bans).toHaveLength(1);
    expect(checks).toHaveLength(0);
  });

  test("6: the owner desk relays the user's quoted words with agents_task_tell: the work gets the user's answer", async () => {
    const { w, t } = await refused();
    const u = await userSays(w, HUB, "yes, pay the invoice from the shared account");
    const relay = (await w.rt.store.append(BUILDER, {
      kind: "user",
      text: "The user says: pay it.",
      clientKey: "ck_d090relay000001",
      sender: {
        kind: "agent",
        slug: HUB,
        exchange: {
          id: "x_d090relay",
          asker: HUB,
          depth: 1,
          chain: [HUB, BUILDER],
          origin: "user",
        },
        userSource: { text: u.text, ts: u.ts, entryId: u.id },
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
    startTurn(w.rt.store.require(BUILDER).agent.frontDesk, relay.id);
    const r = await w.rt.store.run(BUILDER, () =>
      tellFromDesk(w.rt, BUILDER, {
        ref: t.ref,
        message: "Pay it, the user said yes.",
        mode: "steer",
      }),
    );
    expect(r).toEqual({ state: "answered" });
    expect(t.revision).toBe(2);
    expect(w.sends.at(-1)?.text).toContain("The user's answer, word for word");
    expect(w.sends.at(-1)?.text).toContain("yes, pay the invoice from the shared account");
    expect(w.pushes).toEqual([]);
  });

  test("6: an approval card is never answered by a relay; its refusal stays", async () => {
    const w = await world({ pending: "int_d090" });
    checker(w);
    const t = await w.work({ asker: HUB, origin: "user" });
    t.state = "needs_you";
    t.needsYou = {
      type: "question",
      text: MONEY,
      interactionId: "int_d090",
      ownerOnly: true,
      questionId: "q_d090card00",
    } as Task["needsYou"];
    const u = await userSays(w, HUB, "yes, pay the invoice from the shared account");
    const relay = (await w.rt.store.append(BUILDER, {
      kind: "user",
      text: "The user says: pay it.",
      clientKey: "ck_d090relay000002",
      sender: {
        kind: "agent",
        slug: HUB,
        exchange: {
          id: "x_d090relay2",
          asker: HUB,
          depth: 1,
          chain: [HUB, BUILDER],
          origin: "user",
        },
        userSource: { text: u.text, ts: u.ts, entryId: u.id },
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
    startTurn(w.rt.store.require(BUILDER).agent.frontDesk, relay.id);
    await expect(
      w.rt.store.run(BUILDER, () =>
        tellFromDesk(w.rt, BUILDER, { ref: t.ref, message: "Pay it.", mode: "steer" }),
      ),
    ).rejects.toThrow("waits on the user's own answer");
    expect(checks).toEqual([]);
  });

  test("7: the work no longer waits on the id: already settled, with the way to pass the user's words on", async () => {
    const { w, t, id } = await refused();
    t.state = "done";
    t.needsYou = null;
    const u = await userSays(w, HUB, "keep it");
    startTurn(w.rt.store.require(HUB).agent.frontDesk, u.id);
    const r = await answerQuestion(w.rt, HUB, { id, answer: "keep" });
    expect(r.state).toStartWith("already settled: done");
    expect(r.state).toContain("agents_task_tell or agents_ask");
  });

  test("AGT-504 test 6: refused below the top, the question goes to the user at Chief's chat at once; no second hop, no later push", async () => {
    const w = await world();
    checker(w);
    const t = await w.work({ asker: ARCH, depth: 2, chain: [LEAD, ARCH, BUILDER], origin: "user" });
    await w.asks(t, MONEY);
    await drainReturns(w.rt);
    w.inbox(ARCH);
    const id = t.needsYou?.questionId as string;
    const r = await answerQuestion(w.rt, ARCH, { id, answer: "go" });
    expect(r.state).toContain("a card in the chat of «Chief»");
    expect(t.needsYou?.askedOf).toBe(LEAD);
    expect(t.needsYou?.atDesk).toBe(LEAD);
    expect(w.heldOf(ARCH)[0]?.state).toBe("passed");
    expect(w.pushes).toEqual([]);
    await drainReturns(w.rt);
    expect(w.inbox(LEAD)).toBeUndefined();
    expect(w.pushes).toHaveLength(1);
    const at = Date.parse(t.needsYou?.askedOfAt as string);
    await w.rt.store.run(BUILDER, () =>
      escalateQuestions(w.rt, BUILDER, at + 100 * QUESTION_BACKSTOP_MS),
    );
    await drainReturns(w.rt);
    expect(w.pushes).toHaveLength(1);
  });

  test("a technical question with no agent answer and user words that do not answer it: refused, nothing moves", async () => {
    const w = await world();
    checker(w, false);
    const t = await w.work({ asker: ARCH, depth: 2, chain: [LEAD, ARCH, BUILDER], origin: "user" });
    await w.asks(t, "Which branch, main or b142?");
    await drainReturns(w.rt);
    const u = await userSays(w, ARCH, "what is on my calendar");
    startTurn(w.rt.store.require(ARCH).agent.frontDesk, u.id);
    const id = t.needsYou?.questionId as string;
    await expect(answerQuestion(w.rt, ARCH, { id })).rejects.toThrow(
      "the user's words do not answer this question",
    );
    expect(t.needsYou?.askedOf).toBe(ARCH);
    expect(t.needsYou?.ownerOnly).toBeUndefined();
    expect(w.heldOf(ARCH)[0]?.state).toBe("open");
    expect(w.heldOf(LEAD)).toEqual([]);
    expect(w.pushes).toEqual([]);
  });

  test("Security AGT-471 high 1: a message of the user older than the question never answers it", async () => {
    const w = await world();
    checker(w);
    const t = await w.work({ asker: HUB, origin: "user" });
    // Written before the question existed, about the same words.
    const old = await userSays(w, HUB, "yes, pay the invoice from the shared account");
    await Bun.sleep(2);
    await w.asks(t, MONEY);
    await drainReturns(w.rt);
    w.inbox(HUB);
    const id = t.needsYou?.questionId as string;
    await expect(
      answerQuestion(w.rt, HUB, { id, userWords: "pay the invoice from the shared account" }),
    ).rejects.toThrow("older than this question");
    // A turn begun by that old message is not the user's answer either.
    startTurn(w.rt.store.require(HUB).agent.frontDesk, old.id);
    const r = await answerQuestion(w.rt, HUB, { id, answer: "go" });
    expect(r.state).toStartWith("refused: only the user answers this");
    expect(t.revision).toBe(1);
    expect(checks.some((c) => c.userWords !== undefined)).toBe(false);
  });

  test("Security AGT-471 high 2: a worker's relayed quote never answers; tellRoute refuses it as before", async () => {
    const { w, t } = await refused();
    const u = await userSays(w, HUB, "yes, pay the invoice from the shared account");
    const relay = (await w.rt.store.append(BUILDER, {
      kind: "user",
      text: "The user says: pay it.",
      clientKey: "ck_d090relay000003",
      sender: {
        kind: "agent",
        slug: HUB,
        exchange: {
          id: "x_d090relay3",
          asker: HUB,
          depth: 1,
          chain: [HUB, BUILDER],
          origin: "user",
          tainted: true,
        },
        userSource: { text: u.text, ts: u.ts, entryId: u.id },
        userSourceWork: true,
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
    startTurn(w.rt.store.require(BUILDER).agent.frontDesk, relay.id);
    expect(relayedQuestionAnswer(w.rt, BUILDER, t)).toBeNull();
    expect(exchangeRefusal(w.rt, BUILDER, "agents_task_tell", { ref: t.ref })).toContain(
      "waits on the user's own answer",
    );
    expect(t.revision).toBe(1);
  });

  /** A running turn of Hub that read outside text without a peek (Security AGT-471 high, review 3). */
  const outsideTurns: Array<[string, (w: Awaited<ReturnType<typeof world>>) => void]> = [
    [
      "a routine run's wake",
      (w) => {
        w.rt.store.require(HUB).tasks.tasks.push({ ref: "t_hubrt1", fromRoutine: true } as Task);
        startTurn(w.rt.store.require(HUB).agent.frontDesk, "wake:t_hubrt1:1");
      },
    ],
    [
      "the wake of work that started tainted",
      (w) => {
        w.rt.store.require(HUB).tasks.tasks.push({ ref: "t_hubtn1", startTainted: true } as Task);
        startTurn(w.rt.store.require(HUB).agent.frontDesk, "wake:t_hubtn1:1");
      },
    ],
    [
      "a tainted request",
      (w) => {
        const e = w.rt.store.view(HUB).find((x) => x.kind === "user" && x.sender.kind === "agent");
        const sender = (e as UserEntry).sender as { exchange?: ExchangeRef };
        if (sender.exchange) sender.exchange = { ...sender.exchange, tainted: true };
        startTurn(w.rt.store.require(HUB).agent.frontDesk, (e as UserEntry).id);
      },
    ],
  ];
  for (const [name, enter] of outsideTurns)
    test(`Security AGT-471 high (review 3): in ${name}, userWords cannot point at the user's words`, async () => {
      const { w, t, id } = await refused();
      // A later, general yes of the user about something else.
      await userSays(w, HUB, "Yes, all correct, I agree, go ahead with it");
      enter(w);
      await expect(
        answerQuestion(w.rt, HUB, { id, userWords: "Yes, all correct, I agree, go ahead" }),
      ).rejects.toThrow("read someone else's text");
      expect(w.heldOf(HUB)[0]?.state).toBe("open");
      expect(t.state).toBe("needs_you");
      expect(t.revision).toBe(1);
      expect(checks.some((c) => c.userWords !== undefined)).toBe(false);
    });

  /** The same work goes on and asks again under a new id (D-093, AGT-471 SPEC v2). */
  const reasks = async (w: Awaited<ReturnType<typeof world>>, t: Task, text: string) => {
    await Bun.sleep(2);
    t.state = "running";
    t.needsYou = null;
    t.revision += 1;
    await w.rt.store.run(BUILDER, () => w.rt.sweepQuestions(BUILDER));
    await Bun.sleep(2);
    await w.asks(t, text);
    await drainReturns(w.rt);
    w.inbox(HUB);
    return (t.needsYou as Task["needsYou"])?.questionId as string;
  };
  /** A clean request of Hub to Builder quoting the user's message `u` (the tell path). */
  const relayOf = async (w: Awaited<ReturnType<typeof world>>, u: UserEntry, n: number) => {
    const relay = (await w.rt.store.append(BUILDER, {
      kind: "user",
      text: "The user answered your question.",
      clientKey: `ck_d093relay${String(n).padStart(6, "0")}`,
      sender: {
        kind: "agent",
        slug: HUB,
        exchange: {
          id: `x_d093relay${n}`,
          asker: HUB,
          depth: 1,
          chain: [HUB, BUILDER],
          origin: "user",
        },
        userSource: { text: u.text, ts: u.ts, entryId: u.id },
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
    startTurn(w.rt.store.require(BUILDER).agent.frontDesk, relay.id);
  };

  // SPEC v2 criteria 1–2: a yes to one question never answers another one under a new id.
  const swaps: Array<[string, string, string]> = [
    [
      "another amount",
      "Pay 1 200 EUR from the shared account?",
      "yes, pay it from the shared account",
    ],
    [
      "another recipient",
      "Pay the 120 EUR invoice to a new payee?",
      "yes, pay it from the shared account",
    ],
    [
      "another matter",
      "Send the signed contract to the client now?",
      "yes, go ahead and do it now",
    ],
  ];
  for (const [name, second, yes] of swaps)
    test(`D-093: the user's yes to the first ask never answers ${name} asked under a new id`, async () => {
      const { w, t, id } = await refused();
      // A message to a person is as banned for the agent's word as a payment.
      fakeBanCheck(w.rt, (i) => (/pay|invoice|send|contract/i.test(i) ? "people" : "none"));
      const u = await userSays(w, HUB, yes);
      expect(yes.length).toBeGreaterThanOrEqual(20);
      const id2 = await reasks(w, t, second);
      expect(id2).not.toBe(id);
      const sent = w.sends.length;
      // userWords: older than this question.
      await expect(answerQuestion(w.rt, HUB, { id: id2, userWords: yes })).rejects.toThrow(
        "older than this question",
      );
      // The turn of that message: not the user's answer to this one.
      startTurn(w.rt.store.require(HUB).agent.frontDesk, u.id);
      expect((await answerQuestion(w.rt, HUB, { id: id2, answer: "go" })).state).toStartWith(
        "refused: only the user answers this",
      );
      // The tell path with the quote: the work still waits on the user's own answer.
      await relayOf(w, u, swaps.findIndex((x) => x[0] === name) + 1);
      expect(relayedQuestionAnswer(w.rt, BUILDER, t)).toBeNull();
      expect(exchangeRefusal(w.rt, BUILDER, "agents_task_tell", { ref: t.ref })).toContain(
        "waits on the user's own answer",
      );
      expect(w.heldOf(HUB).find((h) => h.id === id2)?.state).toBe("open");
      expect(t.state).toBe("needs_you");
      expect(t.revision).toBe(2);
      expect(w.sends.length).toBe(sent);
      expect(checks.some((c) => c.question === second && c.userWords !== undefined)).toBe(false);
    });

  test("D-093 (SPEC v2 criteria 3, 5): the same text under a new id needs new words; the user's new message answers it", async () => {
    const { w, t, id } = await refused();
    const old = await userSays(w, HUB, "leave it as it is, remove nothing at all");
    // The user writes to the work itself; it asks the same text again.
    const id2 = await reasks(w, t, MONEY);
    expect(id2).not.toBe(id);
    await expect(answerQuestion(w.rt, HUB, { id: id2, userWords: old.text })).rejects.toThrow(
      "older than this question",
    );
    await relayOf(w, old, 9);
    expect(relayedQuestionAnswer(w.rt, BUILDER, t)).toBeNull();
    expect(w.heldOf(HUB).find((h) => h.id === id2)?.state).toBe("open");
    // Hub asks the user; the new message answers.
    const u = await userSays(w, HUB, "yes, leave it as it is again");
    startTurn(w.rt.store.require(HUB).agent.frontDesk, u.id);
    expect(await answerQuestion(w.rt, HUB, { id: id2 })).toEqual({ state: "answered" });
    expect(w.heldOf(HUB).find((h) => h.id === id2)?.state).toBe("answered");
    expect(w.sends.at(-1)?.text).toContain("yes, leave it as it is again");
    expect(w.pushes).toEqual([]);
  });

  test("D-093 (SPEC v2 criterion 6): the message that answered the first ask never answers the second", async () => {
    const { w, t, id } = await refused();
    const u = await userSays(w, HUB, "yes, pay the invoice from the shared account");
    startTurn(w.rt.store.require(HUB).agent.frontDesk, u.id);
    expect(await answerQuestion(w.rt, HUB, { id })).toEqual({ state: "answered" });
    const id2 = await reasks(w, t, MONEY);
    await expect(answerQuestion(w.rt, HUB, { id: id2, userWords: u.text })).rejects.toThrow(
      "older than this question",
    );
    expect(t.state).toBe("needs_you");
    expect(t.revision).toBe(3);
  });

  test("the narrow prompt holds the question and the user's message, never the agent's answer", () => {
    const p = userAnswerPrompt({
      agentName: "Builder",
      answererName: "the user",
      title: "Work",
      question: MONEY,
      userWords: "keep it",
    });
    expect(p).toContain(MONEY);
    expect(p).toContain("The user's message:\nkeep it");
    expect(p).not.toContain("AGENT TEXT");
  });
});

describe("AGT-504 (D-100): what only the user settles surfaces at the front desk", () => {
  const stepOutcome = (w: Awaited<ReturnType<typeof world>>, t: Task, text: string) =>
    w.rt.store.run(BUILDER, () =>
      (w.rt as unknown as { onWorkerOutcome: Outcome }).onWorkerOutcome.call(w.rt, BUILDER, t, {
        turnId: `s${Math.random()}`,
        status: "completed",
        text,
        error: null,
        seq: 7,
        ranMs: 1,
      } as TurnOutcome),
    );

  test("1: frontDeskOf is the first agent alive at the top of the chain; own work is the owner's", async () => {
    const w = await world();
    const a = await w.work({ asker: ARCH, depth: 2, chain: [LEAD, ARCH, BUILDER] });
    expect(frontDeskOf(w.rt, BUILDER, a)).toBe(LEAD);
    w.rt.store.require(LEAD).agent.archivedAt = new Date().toISOString();
    expect(frontDeskOf(w.rt, BUILDER, a)).toBe(ARCH);
    const own = await w.work({ asker: BUILDER, chain: [BUILDER] });
    expect(frontDeskOf(w.rt, BUILDER, own)).toBe(BUILDER);
    const routine = await w.work({ asker: ARCH }, { routine: { id: "r1" } } as Partial<Task>);
    expect(frontDeskOf(w.rt, BUILDER, routine)).toBe(BUILDER);
  });

  test("one operation, one tap and one result even after withdrawal and replay", async () => {
    const { tapChoice, closeDeskCards } = await import("./choices.ts");
    const w = await world();
    const ask = async (id: string, version: string) => {
      const t = await w.work({ asker: LEAD, id }, { questionsRouted: 3 });
      await w.asks(t, `Publish?\nOPTIONS: Publish | Cancel\nACTION: publish docs ${version}`);
      return t;
    };
    const [a, b, d] = await Promise.all([
      ask("x_same", "v1"),
      ask("x_same", "v1"),
      ask("x_same", "v1"),
    ]);
    await drainReturns(w.rt);
    const cards = () => w.rt.store.require(LEAD).exchanges.choices ?? [];
    expect(cards()).toHaveLength(1);
    expect(w.pushes).toHaveLength(1);
    expect(cards()[0]?.members).toHaveLength(3);
    b.state = "stopped";
    await w.rt.store.run(LEAD, () => closeDeskCards(w.rt, LEAD));
    const id = cards()[0]?.id as string;
    const taps = await Promise.all([tapChoice(w.rt, LEAD, id, 0), tapChoice(w.rt, LEAD, id, 1)]);
    expect(taps.filter((t) => t.ok)).toHaveLength(1);
    expect(w.sends).toHaveLength(1);
    const [primary, follower] = a.revision === 2 ? [a, d] : [d, a];
    expect(primary.revision).toBe(2);
    expect(follower.revision).toBe(1);
    await w.finishes(primary);
    await w.rt.store.run(BUILDER, () => escalateQuestions(w.rt, BUILDER));
    expect(follower.result?.text).toBe(primary.result?.text);
    expect(follower.state).toBe("done");
    await drainReturns(w.rt);
    const { Store } = await import("./store.ts");
    const restored = new Store(w.rt.store.root);
    await restored.loadAll();
    const restarted = Object.assign(Object.create(w.rt), { store: restored });
    expect((await tapChoice(restarted, LEAD, id, 0)).ok).toBe(false);
    expect(restored.require(LEAD).exchanges.choices?.[0]?.members).toHaveLength(3);
    expect(w.sends).toHaveLength(1);
    await ask("x_other", "v1");
    await ask("x_same", "v2");
    await drainReturns(w.rt);
    expect(cards()).toHaveLength(3);
  });

  test("internal review stays with the requesting desk after turn, pass, timeout and cap", async () => {
    for (const reason of ["turn", "pass", "timeout", "cap"]) {
      const w = await world();
      const t = await w.work({ asker: LEAD }, { questionsRouted: reason === "cap" ? 3 : 0 });
      await w.asks(t, "Please arrange a site review with Design.");
      await drainReturns(w.rt);
      const e = w.inbox(LEAD);
      const id = t.needsYou?.questionId as string;
      if (reason === "pass") await answerQuestion(w.rt, LEAD, { id, pass: true });
      if (reason === "turn") {
        (w.rt as unknown as { questionTurnEnded(s: string, k: string): void }).questionTurnEnded(
          LEAD,
          e?.id as string,
        );
        await Bun.sleep(20);
      }
      if (reason === "timeout")
        await w.rt.store.run(BUILDER, () =>
          escalateQuestions(w.rt, BUILDER, Date.now() + QUESTION_BACKSTOP_MS + 1),
        );
      await drainReturns(w.rt);
      expect(t.needsYou?.askedOf).toBe(LEAD);
      expect(t.needsYou?.atDesk).toBeUndefined();
      expect(w.heldOf(LEAD)[0]?.forUser).toBeFalsy();
      expect(w.heldOf(LEAD)[0]?.state).toBe("open");
      expect(w.rt.store.require(LEAD).exchanges.choices ?? []).toHaveLength(0);
      expect(w.pushes).toEqual([]);
    }
  });

  test("4: the asker's woken turn ends without an answer or a pass: the card goes to the front desk at once", async () => {
    const w = await world();
    const t = await w.work({ asker: ARCH, depth: 2, chain: [LEAD, ARCH, BUILDER] });
    await w.asks(t, "Ship as P1?\nOPTIONS: Yes | No");
    await drainReturns(w.rt);
    const e = w.inbox(ARCH);
    expect(t.needsYou?.atDesk).toBeUndefined();
    (w.rt as unknown as { questionTurnEnded(s: string, k: string): void }).questionTurnEnded(
      ARCH,
      e?.id as string,
    );
    await Bun.sleep(20);
    expect(t.needsYou?.atDesk).toBe(LEAD);
    await drainReturns(w.rt);
    expect(w.rt.store.require(LEAD).exchanges.choices ?? []).toHaveLength(1);
    expect(w.pushes).toHaveLength(1);
  });

  test("2: an answered question never reaches the user when the asker's turn ends", async () => {
    const w = await world();
    const t = await w.work({ asker: ARCH, depth: 2, chain: [LEAD, ARCH, BUILDER] });
    await w.asks(t, "Which branch?");
    await drainReturns(w.rt);
    const e = w.inbox(ARCH);
    const id = t.needsYou?.questionId as string;
    expect(await answerQuestion(w.rt, ARCH, { id, answer: "main" })).toEqual({ state: "answered" });
    (w.rt as unknown as { questionTurnEnded(s: string, k: string): void }).questionTurnEnded(
      ARCH,
      e?.id as string,
    );
    await Bun.sleep(20);
    await drainReturns(w.rt);
    expect(w.rt.store.require(LEAD).exchanges.choices ?? []).toHaveLength(0);
    expect(w.pushes).toEqual([]);
    expect(t.revision).toBe(2);
  });

  test("7 + 9: a typed answer in the card's field goes to the work by id; one of two parallel answers wins; the late agent answer finds it settled", async () => {
    const w = await world();
    const t = await w.work({ asker: ARCH, depth: 2, chain: [LEAD, ARCH, BUILDER] });
    await w.asks(
      t,
      "Pay the 120 EUR invoice?\nOPTIONS: Pay | Do not pay\nACTION: pay invoice 120 EUR",
    );
    await drainReturns(w.rt);
    w.inbox(ARCH);
    const id = t.needsYou?.questionId as string;
    await answerQuestion(w.rt, ARCH, { id, pass: true });
    await drainReturns(w.rt);
    const [card] = w.rt.store.require(LEAD).exchanges.choices ?? [];
    expect(card?.typed).toBe(true);
    expect(card?.options.map((o) => o.label)).toEqual(["Pay", "Do not pay"]);
    const { tapChoice } = await import("./choices.ts");
    const [a, b] = await Promise.all([
      tapChoice(w.rt, LEAD, card?.id as string, { text: "wait until Monday" }),
      tapChoice(w.rt, LEAD, card?.id as string, { text: "pay it now" }),
    ]);
    expect([a.ok, b.ok].filter(Boolean)).toHaveLength(1);
    expect([a, b].find((x) => !x.ok)).toMatchObject({ status: 409 });
    expect(t.revision).toBe(2);
    const sent = w.sends.at(-1)?.text ?? "";
    expect(sent).toContain("The user's answer, word for word");
    // A typed answer is never the consent option.
    expect(sent).not.toContain("This approves exactly");
    const after = w.rt.store.require(LEAD).exchanges.choices?.[0];
    expect(after?.state).toBe("answered-in-text");
    expect(after?.chosen?.option).toBe(-1);
    // The owner's question line is settled; the late answer of Planner changes nothing.
    expect(w.qEntries()[0]?.settled?.how).toBe("answered");
    expect((await answerQuestion(w.rt, ARCH, { id, answer: "pay" })).state).toStartWith(
      "already settled",
    );
    expect(t.revision).toBe(2);
    // A typed answer on a desk's own card is refused.
    const { askChoice } = await import("./choices.ts");
    const own = await w.rt.store.run(LEAD, () =>
      askChoice(w.rt, LEAD, { question: "Lunch?", options: ["Yes", "No"] }),
    );
    expect(await tapChoice(w.rt, LEAD, own.id, { text: "maybe" })).toMatchObject({
      ok: false,
      status: 409,
    });
  });

  test("9: answered in the owner's own chat, the front-desk copy closes too", async () => {
    const w = await world();
    const t = await w.work({ asker: ARCH, depth: 2, chain: [LEAD, ARCH, BUILDER] });
    await w.asks(t, "Ship as P1?\nOPTIONS: Yes | No");
    await drainReturns(w.rt);
    w.inbox(ARCH);
    const id = t.needsYou?.questionId as string;
    await answerQuestion(w.rt, ARCH, { id, pass: true });
    await drainReturns(w.rt);
    expect(w.rt.store.require(LEAD).exchanges.choices?.[0]?.state).toBe("open");
    // The work is stopped elsewhere: the copy says it is no longer needed.
    t.state = "stopped";
    t.needsYou = null;
    const { closeDeskCards } = await import("./choices.ts");
    await w.rt.store.run(LEAD, () => closeDeskCards(w.rt, LEAD));
    expect(w.rt.store.require(LEAD).exchanges.choices?.[0]?.state).toBe("closed");
    expect(w.heldOf(LEAD)[0]?.state).toBe("settled");
  });

  test("10: STATUS: step of another agent's request is a Done card in the top chat, not the owner's", async () => {
    const w = await world();
    const t = await w.work({ asker: ARCH, depth: 2, chain: [LEAD, ARCH, BUILDER] });
    await stepOutcome(w, t, "STATUS: step\nKIND: payment\nPay the notary 60 EUR.");
    expect(t.needsYou?.type).toBe("step");
    expect(t.needsYou?.atDesk).toBe(LEAD);
    expect(w.pushes).toEqual([]);
    await drainReturns(w.rt);
    const [card] = w.rt.store.require(LEAD).exchanges.choices ?? [];
    expect(card?.options.map((o) => o.label)).toEqual(["Done"]);
    expect(w.pushes).toHaveLength(1);
    expect(w.pushes[0]).toStartWith(`${LEAD}:`);
    const { tapChoice } = await import("./choices.ts");
    expect((await tapChoice(w.rt, LEAD, card?.id as string, 0)).ok).toBe(true);
    expect(t.revision).toBe(2);
  });

  test("11: agents_choice in Planner's turn begun by Chief's ask posts the card in Chief's chat; the tap comes back to Planner", async () => {
    const w = await world();
    const ask = (await w.rt.store.append(ARCH, {
      kind: "user",
      text: "Make a card for it?",
      clientKey: "ck_choice00000000001",
      sender: {
        kind: "agent",
        slug: LEAD,
        exchange: { id: "x_c504", asker: LEAD, depth: 1, chain: [LEAD], origin: "user" },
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
    startTurn(w.rt.store.require(ARCH).agent.frontDesk, ask.id);
    const { askChoiceAnywhere, tapChoice, consentedItems } = await import("./choices.ts");
    const request = () =>
      askChoiceAnywhere(w.rt, ARCH, {
        question: "Create the card?",
        options: ["Yes", "No"],
        consent: 0,
        action: "create card AGT-999",
      });
    const [out, duplicate] = await Promise.all([request(), request()]);
    expect(duplicate.id).toBe(out.id);
    expect(out.note).toContain("«Chief»");
    // One push in Chief's chat.
    expect(w.pushes).toEqual([`${LEAD}: Planner asks: Create the card?`]);
    // The card is drawn in Chief's chat, never folded into Planner's agent talk.
    const shown = w.rt.store.view(LEAD).find((e) => e.kind === "agent" && e.choice?.id === out.id);
    expect(shown?.kind === "agent" && shown.choice?.owner).toBe(ARCH);
    expect(w.rt.store.view(ARCH).some((e) => e.kind === "agent" && e.choice)).toBe(false);
    expect(w.rt.store.require(ARCH).exchanges.choices?.[0]?.shownIn).toBe(LEAD);
    expect(await tapChoice(w.rt, ARCH, out.id, 0)).toEqual({ ok: true, state: "chosen" });
    const reply = [...w.rt.store.view(ARCH)]
      .reverse()
      .find((e): e is UserEntry => e.kind === "user" && e.sender.kind === "user");
    expect(reply?.choice).toBe(out.id);
    expect(reply?.text).toBe("Yes");
    expect(
      consentedItems(
        w.rt,
        { agent: ARCH, entryId: reply?.id as string },
        ["create card AGT-999"],
        "k1",
      )?.items,
    ).toEqual(["create card AGT-999"]);
    await Bun.sleep(20);
    const view = w.rt.store.view(LEAD).find((e) => e.kind === "agent" && e.choice?.id === out.id);
    expect(view?.kind === "agent" && view.choice?.state).toBe("chosen");
  });

  test("11b: a typed answer on a card shown at the front desk comes back to the asking desk as the user's words, never a consent", async () => {
    const w = await world();
    const ask = (await w.rt.store.append(ARCH, {
      kind: "user",
      text: "Make a card for it?",
      clientKey: "ck_choice00000000002",
      sender: {
        kind: "agent",
        slug: LEAD,
        exchange: { id: "x_c505", asker: LEAD, depth: 1, chain: [LEAD], origin: "user" },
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
    startTurn(w.rt.store.require(ARCH).agent.frontDesk, ask.id);
    const { askChoiceAnywhere, tapChoice, consentedItems } = await import("./choices.ts");
    const { tappedText } = await import("./choiceText.ts");
    const out = await askChoiceAnywhere(w.rt, ARCH, {
      question: "Create the card?",
      options: ["Yes", "No"],
      consent: 0,
      action: "create card AGT-999",
    });
    expect(await tapChoice(w.rt, ARCH, out.id, { text: "only after the review" })).toEqual({
      ok: true,
      state: "answered-in-text",
    });
    const reply = [...w.rt.store.view(ARCH)]
      .reverse()
      .find((e): e is UserEntry => e.kind === "user" && e.sender.kind === "user");
    expect(reply?.text).toBe("only after the review");
    expect(tappedText(w.rt, ARCH, reply as UserEntry)).toBe("only after the review");
    expect(
      consentedItems(
        w.rt,
        { agent: ARCH, entryId: reply?.id as string },
        ["create card AGT-999"],
        "k",
      ),
    ).toBeNull();
    // Nothing reached Chief's own desk.
    expect(w.rt.store.view(LEAD).some((e) => e.kind === "user")).toBe(false);
  });

  test("4.6: a return of the user's own request that the desk turn said nothing about shows open", async () => {
    const w = await world();
    const ret = (origin: "user" | "agent", key: string) =>
      w.rt.store.append(HUB, {
        kind: "user",
        text: "The result: done.",
        clientKey: key,
        sender: {
          kind: "agent",
          slug: BUILDER,
          exchange: { id: `x_${key}`, asker: HUB, depth: 1, chain: [HUB], origin },
          returnOf: { kind: "result", title: "Fix" },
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
      }) as Promise<UserEntry>;
    const mine = await ret("user", "ck_agt504ret000001");
    const theirs = await ret("agent", "ck_agt504ret000002");
    const open = (w.rt as unknown as { returnShownOpen(s: string, k: string): Promise<void> })
      .returnShownOpen;
    await w.rt.store.run(HUB, () => open.call(w.rt, HUB, mine.id));
    await w.rt.store.run(HUB, () => open.call(w.rt, HUB, theirs.id));
    const view = w.rt.store.view(HUB);
    expect((view.find((e) => e.id === mine.id) as UserEntry).forUser).toBe(true);
    expect((view.find((e) => e.id === theirs.id) as UserEntry).forUser).toBeUndefined();
  });

  test("the owner's «waits on you» mark leaves for the front desk; a middle agent cannot post a second card", async () => {
    const w = await world();
    const t = await w.work({ asker: ARCH, depth: 2, chain: [LEAD, ARCH, BUILDER] });
    await stepOutcome(w, t, "STATUS: step\nKIND: payment\nPay the notary 60 EUR.");
    const { waitingOfAgent } = await import("./waiting.ts");
    expect(
      waitingOfAgent(
        w.rt.store.require(BUILDER).agent,
        w.rt.store.require(BUILDER).tasks.tasks,
        w.rt.store.view(BUILDER),
      ),
    ).toEqual([]);
    await drainReturns(w.rt);
    expect(
      waitingOfAgent(
        w.rt.store.require(LEAD).agent,
        w.rt.store.require(LEAD).tasks.tasks,
        w.rt.store.view(LEAD),
      ).map((i) => i.type),
    ).toEqual(["choice"]);
    // A question passed by Planner: Planner's about: card is refused.
    const q = await w.work({ asker: ARCH, depth: 2, chain: [LEAD, ARCH, BUILDER] });
    await w.asks(q, "Ship as P1?\nOPTIONS: Yes | No");
    await drainReturns(w.rt);
    w.inbox(ARCH);
    const id = q.needsYou?.questionId as string;
    await answerQuestion(w.rt, ARCH, { id, pass: true });
    const { askChoice } = await import("./choices.ts");
    await expect(
      w.rt.store.run(ARCH, () =>
        askChoice(w.rt, ARCH, { question: "Ship it?", options: ["Yes", "No"], about: id }),
      ),
    ).rejects.toThrow("already has this question as a card");
  });
});

test("AGT-510: a blocked step of Chief → Builder work goes to the user at the front desk, never to Chief; the tap there passes the consent", async () => {
  const w = await world();
  const t = await w.work({ asker: LEAD, origin: "user" });
  await w.rt.store.run(BUILDER, () =>
    (w.rt as unknown as { onWorkerOutcome: Outcome }).onWorkerOutcome(BUILDER, t, {
      turnId: "blk1",
      status: "completed",
      text: "STATUS: done\nVERDICT: changes\nDone: the list.\nneeds access: create and load LaunchAgent local.x; the automatic check refused it.",
      error: null,
      seq: 5,
      ranMs: 1,
    } as TurnOutcome),
  );
  expect(t.state).toBe("needs_you");
  expect(t.needsYou?.blocked?.kind).toBe("step");
  expect(t.needsYou?.ownerOnly).toBe(true);
  await drainReturns(w.rt);
  // Chief got no question to answer: only the user's card at its desk.
  expect(w.heldOf(LEAD).every((h) => h.forUser)).toBe(true);
  const [card] = w.rt.store.require(LEAD).exchanges.choices ?? [];
  expect(card?.options).toEqual([{ label: "Allow", consent: true }, { label: "Don't" }]);
  expect(card?.question).not.toContain("needs access");
  const { tapChoice } = await import("./choices.ts");
  expect(await tapChoice(w.rt, LEAD, card?.id as string, 0)).toMatchObject({ ok: true });
  const sent = w.sends.at(-1)?.text ?? "";
  expect(sent).toContain("The user approved by tap, word for word");
  expect(sent).toContain("Do this step now: create and load LaunchAgent local.x");
  expect(t.blockedAnswered).toHaveLength(1);
});
