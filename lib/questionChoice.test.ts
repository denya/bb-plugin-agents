// AGT-496 (D-097): the user answers and consents with a button. A tap answers
// exactly its card's question by id; no model decides what it covers.

import { expect, test } from "bun:test";
import { askChoice, consentedItems, markConsentUsed, tapChoice } from "./choices.ts";
import { approvedInTurn, approveForTurn } from "./delegate.ts";
import { ask, drainReturns, setReturnScheduler } from "./exchange.ts";
import { fakeBanCheck, fakeRuntime, startTurn } from "./fakes.ts";
import { answerQuestion } from "./questionRoute.ts";
import { newAgentJson, Store } from "./store.ts";
import { parseEnvelope, type TurnOutcome } from "./turns.ts";
import type { AgentEntry, ExchangeRef, Task, TaskEntry, UserEntry } from "./types.ts";

type Rt = Awaited<ReturnType<typeof fakeRuntime>>["rt"];
type Outcome = (slug: string, task: Task, o: TurnOutcome) => Promise<void>;

const HUB = "sandbox-hub";
const BUILDER = "sandbox-forge";

async function world() {
  const sends: Array<{ threadId: string; text: string; shown?: string | undefined }> = [];
  const { rt } = await fakeRuntime({
    get: async (a: Record<string, unknown>) => ({ id: a.threadId, environmentId: null }),
    storageLocation: async () => ({ storageRootPath: "/nowhere" }),
    send: async (a: Record<string, unknown>) => {
      const items = a.input as Array<{ text?: string }>;
      sends.push({
        threadId: String(a.threadId),
        text: items.map((i) => i.text ?? "").join("\n"),
        shown: items.at(-1)?.text,
      });
      return { delivery: "sent", messageSequence: sends.length };
    },
    interactions: { list: async () => [] },
    queuedMessages: { list: async () => [], delete: async () => ({}) },
  });
  for (const [slug, name] of [
    [HUB, "Hub"],
    [BUILDER, "Builder"],
  ] as const)
    await rt.store.create(newAgentJson({ slug, name }), "Rules.");
  setReturnScheduler(() => undefined);
  rt.chatSend = (async (
    slug: string,
    input: {
      text: string;
      sender: UserEntry["sender"];
      clientKey: string;
      replyEntry?: string | null;
      choice?: string;
    },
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
        ...(input.replyEntry ? { replyEntry: input.replyEntry } : {}),
        ...(input.choice ? { choice: input.choice } : {}),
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
  // No model decides what a tap covers.
  rt.questionChecker = async () => {
    throw new Error("questionChecker must not run for a tap");
  };
  rt.approvalChecker = async () => {
    throw new Error("approvalChecker must not run for a tap");
  };
  const onOutcome = (rt as unknown as { onWorkerOutcome: Outcome }).onWorkerOutcome.bind(rt);
  let n = 0;
  const work = async (owner: string, x?: Partial<ExchangeRef> & { asker: string }) => {
    n += 1;
    const ref = `t_c0000${n}`;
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
      ...(x ? { exchange: { id: `x_${ref}`, depth: 1, chain: [x.asker, owner], ...x } } : {}),
    } as unknown as Task;
    rt.store.require(owner).tasks.tasks.push(t);
    await rt.store.saveTasks(owner);
    return t;
  };
  const asks = (owner: string, t: Task, text: string) =>
    rt.store.run(owner, () =>
      onOutcome(owner, t, {
        turnId: `u${Math.random()}`,
        status: "completed",
        text: `STATUS: question\n${text}`,
        error: null,
        seq: 5,
        ranMs: 1,
      } as TurnOutcome),
    );
  const choices = (slug: string) => rt.store.require(slug).exchanges.choices ?? [];
  return { rt, sends, pushes, work, asks, choices };
}

test("OPTIONS and ACTION lines become the question's buttons and leave its text + agents_choice: one question per card; one call, one card; consent needs its action", async () => {
  {
    const env = parseEnvelope(
      "STATUS: question\nВыложить исправление на GitHub?\nOPTIONS: Да | Нет\nACTION: publish the test fix to public GitHub",
    );
    expect(env.text).toBe("Выложить исправление на GitHub?");
    expect(env.options).toEqual(["Да", "Нет"]);
    expect(env.action).toBe("publish the test fix to public GitHub");
    // One option, or five, is no choice: the text stays a plain question.
    expect(parseEnvelope("STATUS: question\nOk?\nOPTIONS: Yes").options).toBeUndefined();
    expect(
      parseEnvelope("STATUS: question\nOk?\nOPTIONS: a | b | c | d | e").options,
    ).toBeUndefined();
    // An action without options is dropped.
    expect(parseEnvelope("STATUS: question\nOk?\nACTION: x").action).toBeUndefined();
    expect(parseEnvelope("STATUS: done\nOPTIONS: a | b").options).toBeUndefined();
  }
  {
    const w = await world();
    await expect(
      w.rt.store.run(HUB, () =>
        askChoice(w.rt, HUB, { question: "Publish? And example.com?", options: ["Yes", "No"] }),
      ),
    ).rejects.toThrow("One question per card");
    await expect(
      w.rt.store.run(HUB, () =>
        askChoice(w.rt, HUB, { question: "Publish?", options: ["Yes", "No"], consent: 0 }),
      ),
    ).rejects.toThrow("exact action");
    await expect(
      w.rt.store.run(HUB, () =>
        askChoice(w.rt, HUB, { question: "Publish?", options: ["Yes", "No"], action: "publish" }),
      ),
    ).rejects.toThrow("consent option");
    const out = await w.rt.store.run(HUB, () =>
      askChoice(w.rt, HUB, {
        question: "Publish the test fix?",
        options: ["Да", "Нет"],
        consent: 0,
        action: "publish the test fix to public GitHub",
      }),
    );
    expect(w.choices(HUB)).toHaveLength(1);
    const cards = w.rt.store
      .view(HUB)
      .filter((e): e is AgentEntry => e.kind === "agent" && !!e.choice);
    expect(cards).toHaveLength(1);
    expect(cards[0]?.choice?.id).toBe(out.id);
    expect(cards[0]?.choice?.options[0]).toEqual({ label: "Да", consent: true });
    expect(cards[0]?.choice?.action).toBe("publish the test fix to public GitHub");
  }
});

test("a tap on a desk card is the user's own message replying to it; a second tap is refused", async () => {
  const w = await world();
  const { id } = await w.rt.store.run(HUB, () =>
    askChoice(w.rt, HUB, { question: "Which branch?", options: ["main", "b142"] }),
  );
  expect(await tapChoice(w.rt, HUB, id, 1)).toEqual({ ok: true, state: "chosen" });
  const user = w.rt.store
    .view(HUB)
    .filter((e): e is UserEntry => e.kind === "user")
    .at(-1);
  expect(user?.text).toBe("b142");
  expect(user?.sender.kind).toBe("user");
  expect(user?.choice).toBe(id);
  const card = w.choices(HUB)[0];
  expect(user?.replyEntry).toBe(card?.entryId);
  expect(card?.state).toBe("chosen");
  expect(card?.chosen?.entryId).toBe(user?.id);
  // The card's view says what was chosen.
  const shown = w.rt.store.entry(HUB, card?.entryId as string) as AgentEntry;
  expect(shown.choice?.state).toBe("chosen");
  expect(shown.choice?.chosen?.option).toBe(1);
  // Another device, or a second tap: refused, nothing changes.
  const again = await tapChoice(w.rt, HUB, id, 0);
  expect(again).toMatchObject({ ok: false, status: 409, state: "chosen" });
  expect(w.rt.store.view(HUB).filter((e) => e.kind === "user")).toHaveLength(1);
  // Unknown ids and options.
  expect(await tapChoice(w.rt, HUB, "c_zzzzzzzzzz", 0)).toMatchObject({ status: 404 });
});

test("own worker's question with OPTIONS: buttons on its card; a tap goes to the work by id, no model call + «No» tapped approves nothing; a tap after the work stopped waiting closes the card", async () => {
  {
    const w = await world();
    const t = await w.work(BUILDER);
    await w.asks(
      BUILDER,
      t,
      "Publish the fix to GitHub?\nOPTIONS: Yes | No\nACTION: publish the test fix to public GitHub",
    );
    expect(t.state).toBe("needs_you");
    expect(t.needsYou?.options).toEqual(["Yes", "No"]);
    const q = w.rt.store.entry(BUILDER, t.needsYou?.entryId as string) as TaskEntry;
    expect(q.choice?.options).toEqual([{ label: "Yes", consent: true }, { label: "No" }]);
    expect(w.pushes).toHaveLength(1);
    const id = q.choice?.id as string;
    expect(await tapChoice(w.rt, BUILDER, id, 0)).toEqual({ ok: true, state: "chosen" });
    expect(t.revision).toBe(2);
    expect(t.state).toBe("running");
    const sent = w.sends.at(-1);
    expect(sent?.threadId).toBe(t.threadId as string);
    expect(sent?.text).toContain(
      "«Yes» — tapped in the chat as the answer to: «Publish the fix to GitHub?»",
    );
    expect(sent?.text).toContain("This approves exactly: «publish the test fix to public GitHub»");
    // AGT-557: its thread shows the answer and what it approves, not the line around them.
    expect(sent?.shown).toBe("Yes\n\npublish the test fix to public GitHub");
    const after = w.rt.store.entry(BUILDER, q.id) as TaskEntry;
    expect(after.settled?.how).toBe("answered");
    // The tap's own delivery settled it: the card keeps «chosen».
    expect(after.choice?.state).toBe("chosen");
  }
  {
    const w = await world();
    const t = await w.work(BUILDER);
    await w.asks(BUILDER, t, "Send it?\nOPTIONS: Yes | No\nACTION: send the email to Ana");
    const q = w.rt.store.entry(BUILDER, t.needsYou?.entryId as string) as TaskEntry;
    await tapChoice(w.rt, BUILDER, q.choice?.id as string, 1);
    expect(w.sends.at(-1)?.text).toContain("«No»");
    expect(w.sends.at(-1)?.text).not.toContain("This approves");

    const t2 = await w.work(BUILDER);
    await w.asks(BUILDER, t2, "Which one?\nOPTIONS: A | B");
    const q2 = w.rt.store.entry(BUILDER, t2.needsYou?.entryId as string) as TaskEntry;
    t2.state = "closed";
    const before = w.sends.length;
    expect(await tapChoice(w.rt, BUILDER, q2.choice?.id as string, 0)).toEqual({
      ok: true,
      state: "chosen",
    });
    expect(w.sends.length).toBe(before);
    expect(w.choices(BUILDER).find((c) => c.id === q2.choice?.id)?.state).toBe("closed");
  }
});

test("another agent's work: an owner-only question stays with the top agent as a card; the tap answers it + a desk card about a held question (about: q_…) goes to that work by id; the store keeps cards across a reload", async () => {
  {
    const w = await world();
    fakeBanCheck(w.rt, (i) => (/pay|invoice/i.test(i) ? "people" : "none"));
    const t = await w.work(BUILDER, { asker: HUB });
    await w.asks(
      BUILDER,
      t,
      "Pay the 120 EUR invoice?\nOPTIONS: Pay | Do not pay\nACTION: pay invoice 120 EUR",
    );
    // Routed to the asking agent, not to the user: no card in Builder's chat.
    expect(t.needsYou?.askedOf).toBe(HUB);
    expect(w.choices(BUILDER)).toEqual([]);
    await drainReturns(w.rt);
    const got = [...w.rt.store.view(HUB)]
      .reverse()
      .find((x): x is UserEntry => x.kind === "user" && x.sender.kind === "agent");
    if (got) startTurn(w.rt.store.require(HUB).agent.frontDesk, got.id);
    const qid = t.needsYou?.questionId as string;
    const r = await answerQuestion(w.rt, HUB, { id: qid, answer: "go" });
    expect(r.state).toContain("a card in your chat");
    // AGT-504: the card comes from Builder's outbox, with one push in Hub's chat.
    await drainReturns(w.rt);
    const [card] = w.choices(HUB);
    expect(card?.head).toBe(`Builder · ${t.title}`);
    expect(card?.from).toEqual({ kind: "held", held: qid, owner: BUILDER, task: t.ref });
    expect(card?.action).toBe("pay invoice 120 EUR");
    // Asking again posts no second card.
    await answerQuestion(w.rt, HUB, { id: qid, answer: "go" }).catch(() => null);
    await drainReturns(w.rt);
    expect(w.choices(HUB)).toHaveLength(1);
    expect(await tapChoice(w.rt, HUB, card?.id as string, 0)).toEqual({
      ok: true,
      state: "chosen",
    });
    expect(t.revision).toBe(2);
    expect(w.sends.at(-1)?.text).toContain("This approves exactly: «pay invoice 120 EUR»");
    expect(w.rt.store.require(HUB).exchanges.questions?.[0]?.state).toBe("answered");
  }
  {
    const w = await world();
    const t = await w.work(BUILDER, { asker: HUB });
    await w.asks(BUILDER, t, "Pay the 120 EUR invoice?");
    await drainReturns(w.rt);
    const qid = t.needsYou?.questionId as string;
    await expect(
      w.rt.store.run(HUB, () =>
        askChoice(w.rt, HUB, { question: "Pay it?", options: ["Pay", "No"], about: "q_000000000" }),
      ),
    ).rejects.toThrow("no open question");
    const { id } = await w.rt.store.run(HUB, () =>
      askChoice(w.rt, HUB, {
        question: "Builder asks: pay the 120 EUR invoice?",
        options: ["Pay", "No"],
        consent: 0,
        action: "pay invoice 120 EUR",
        about: qid,
      }),
    );
    // On disk: a fresh store reads the card and its view back.
    const again = new Store(w.rt.store.root);
    await again.loadAll();
    const kept = again.require(HUB).exchanges.choices?.[0];
    expect(kept?.id).toBe(id);
    expect((again.entry(HUB, kept?.entryId as string) as AgentEntry).choice?.id).toBe(id);
    expect(await tapChoice(w.rt, HUB, id, 0)).toEqual({ ok: true, state: "chosen" });
    expect(t.revision).toBe(2);
    expect(w.sends.at(-1)?.text).toContain("This approves exactly: «pay invoice 120 EUR»");
    expect(w.rt.store.require(HUB).exchanges.questions?.[0]?.state).toBe("answered");
    // No desk turn: the tap wrote no user message in Hub's chat.
    expect(w.rt.store.view(HUB).some((e) => e.kind === "user" && e.sender.kind === "user")).toBe(
      false,
    );
  }
});

test("a consent tap approves exactly its stored action, within 24 h, for one turn only + the «Да, оба» case: a consent tap relayed with a request approves exactly that action, with no model call", async () => {
  {
    const w = await world();
    const { id } = await w.rt.store.run(HUB, () =>
      askChoice(w.rt, HUB, {
        question: "Publish the test fix?",
        options: ["Да", "Нет"],
        consent: 0,
        action: "Publish the test fix to public GitHub",
      }),
    );
    await tapChoice(w.rt, HUB, id, 0);
    const tap = w.rt.store.view(HUB).find((e): e is UserEntry => e.kind === "user" && !!e.choice);
    const src = { agent: HUB, entryId: tap?.id as string };
    const hit = consentedItems(
      w.rt,
      src,
      ["Publish the test fix to public GitHub", "open example.com"],
      "b:1",
    );
    expect(hit?.items).toEqual(["Publish the test fix to public GitHub"]);
    expect(consentedItems(w.rt, src, ["publish everything"], "b:1")).toBeNull();
    // Single use: the first turn that uses it owns it.
    expect(consentedItems(w.rt, src, ["publish the test fix to public GitHub."], "b:1")).toBeNull();
    const claims = await Promise.allSettled(
      ["b:1", "b:2"].map((key) => markConsentUsed(w.rt, HUB, id, key)),
    );
    expect(claims.map((c) => c.status)).toEqual(["fulfilled", "rejected"]);
    expect(
      consentedItems(w.rt, src, ["Publish the test fix to public GitHub"], "b:1"),
    ).not.toBeNull();
    expect(consentedItems(w.rt, src, ["Publish the test fix to public GitHub"], "b:2")).toBeNull();
    // Older than 24 h: nothing.
    expect(
      consentedItems(
        w.rt,
        { agent: HUB, entryId: tap?.id as string },
        ["Publish the test fix to public GitHub"],
        "b:1",
        Date.now() + 25 * 3_600_000,
      ),
    ).toBeNull();
    // «Нет» approves nothing.
    const no = await w.rt.store.run(HUB, () =>
      askChoice(w.rt, HUB, {
        question: "Delete it?",
        options: ["Да", "Нет"],
        consent: 0,
        action: "delete the file",
      }),
    );
    await tapChoice(w.rt, HUB, no.id, 1);
    const noTap = w.rt.store
      .view(HUB)
      .find((e): e is UserEntry => e.kind === "user" && e.choice === no.id);
    expect(
      consentedItems(w.rt, { agent: HUB, entryId: noTap?.id as string }, ["delete the file"], "x"),
    ).toBeNull();
    // A typed message is no tap.
    expect(
      consentedItems(w.rt, { agent: HUB, entryId: "e_none" }, ["delete the file"], "x"),
    ).toBeNull();
  }
  {
    const w = await world();
    fakeBanCheck(w.rt, (i) => (/publish/i.test(i) ? "publish" : "none"));
    const action = "publish the test fix to public GitHub";
    const { id } = await w.rt.store.run(HUB, () =>
      askChoice(w.rt, HUB, {
        question: "Publish the test fix?",
        options: ["Да", "Нет"],
        consent: 0,
        action,
      }),
    );
    await tapChoice(w.rt, HUB, id, 0);
    const tap = w.rt.store
      .view(HUB)
      .find((e): e is UserEntry => e.kind === "user" && e.choice === id);
    startTurn(w.rt.store.require(HUB).agent.frontDesk, tap?.id as string);
    expect(await ask(w.rt, HUB, { agent: BUILDER, request: "Publish the test fix." })).toEqual({
      state: "sent",
    });
    const inTo = [...w.rt.store.view(BUILDER)]
      .reverse()
      .find((x): x is UserEntry => x.kind === "user" && x.sender.kind === "agent");
    startTurn(w.rt.store.require(BUILDER).agent.frontDesk, inTo?.id as string);
    await approveForTurn(w.rt, BUILDER, [action]);
    expect(approvedInTurn(w.rt, BUILDER, [action])).toBe(true);
    expect(w.choices(HUB)[0]?.usedFor).toBe(`${BUILDER}:${inTo?.id}`);
    // The receiver reads the exact action the user approved, word for word.
    expect(inTo?.sender.kind === "agent" && inTo.sender.userSource?.text).toContain(
      `This approves exactly: «${action}»`,
    );
    // Anything else the tap did not show is refused in code, naming the approved action.
    await expect(approveForTurn(w.rt, BUILDER, ["publish the whole repository"])).rejects.toThrow(
      `exactly «${action}»`,
    );
  }
});
