// AGT-506 (SPEC v2, D-101): a question answered once closes everywhere; a
// card can be closed unanswered (✕) or put off («Later»). No close is consent.

import { expect, test } from "bun:test";
import {
  choiceKey,
  closeChoiceByAgent,
  closeOnReply,
  DISMISS_NOTE,
  dismissChoice,
  laterChoice,
  laterTime,
  openCardLines,
  rootOfTurn,
  sweepChoices,
} from "./choiceLife.ts";
import { askChoice, consentedItems, postChoice, tapChoice } from "./choices.ts";
import { setReturnScheduler } from "./exchange.ts";
import { fakeRuntime, startTurn, tick } from "./fakes.ts";
import { newAgentJson } from "./store.ts";
import type { TurnOutcome } from "./turns.ts";
import type { AgentEntry, ExchangeRef, Task, TaskEntry, UserEntry } from "./types.ts";
import { waitingOnUser } from "./waiting.ts";

type Rt = Awaited<ReturnType<typeof fakeRuntime>>["rt"];
type Outcome = (slug: string, task: Task, o: TurnOutcome) => Promise<void>;

const HUB = "sandbox-hub";
const BUILDER = "sandbox-forge";
const DEV = "sandbox-dev";

async function world() {
  const sends: Array<{ threadId: string; text: string }> = [];
  const { rt } = await fakeRuntime({
    get: async (a: Record<string, unknown>) => ({ id: a.threadId, environmentId: null }),
    storageLocation: async () => ({ storageRootPath: "/nowhere" }),
    send: async (a: Record<string, unknown>) => {
      const items = a.input as Array<{ text?: string }>;
      sends.push({ threadId: String(a.threadId), text: items.map((i) => i.text ?? "").join("\n") });
      return { delivery: "sent", messageSequence: sends.length };
    },
    interactions: { list: async () => [] },
    queuedMessages: { list: async () => [], delete: async () => ({}) },
  });
  for (const [slug, name] of [
    [HUB, "Hub"],
    [BUILDER, "Builder"],
    [DEV, "Dev"],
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
  const lines: string[] = [];
  rt.pushText = async (_slug, key, body) => {
    lines.push(`${key} ${body}`);
  };
  const say = (slug: string, text: string, replyEntry?: string, choice?: string) =>
    rt.store.run(slug, async () => {
      const e = (await rt.store.append(slug, {
        kind: "user",
        text,
        clientKey: `k${Math.random()}`,
        sender: { kind: "user" },
        replyTo: null,
        ...(replyEntry ? { replyEntry } : {}),
        ...(choice ? { choice } : {}),
        attachments: [],
        delivery: "sent",
        queuedMessageId: null,
        messageSequence: 1,
        intentSeq: 0,
        stateRange: null,
        historyFor: null,
        tasksHash: null,
      })) as UserEntry;
      // The real chatSend runs the reply rule right here, before the desk turn.
      const quoted = replyEntry ? rt.store.entry(slug, replyEntry) : undefined;
      await closeOnReply(rt, slug, quoted, !!choice);
      return e;
    });
  const waiting = (slug: string) =>
    waitingOnUser(rt.store.require(slug).tasks.tasks, rt.store.view(slug), {
      cursor: null,
      ahead: [],
    });
  return { rt, sends, pushes, lines, work, asks, choices, say, waiting };
}

const desk = (w: Awaited<ReturnType<typeof world>>, slug: string, question: string) =>
  w.rt.store.run(slug, () => askChoice(w.rt, slug, { question, options: ["Yes", "No"] }));
const card = (w: Awaited<ReturnType<typeof world>>, slug: string, id: string) =>
  w.choices(slug).find((c) => c.id === id);

test("replay 10.12, CEO chat: a message that is no reply leaves cards open; a reply to B closes only B; the tap on A closes A; nothing waits", async () => {
  const w = await world();
  const a = await desk(w, HUB, "Old backlog: file it now?");
  await w.say(HUB, "something else entirely");
  const b = await desk(w, HUB, "Neon cannot start: turn Antigravity on or use Opus?");
  expect(w.waiting(HUB)).toHaveLength(2);
  await w.say(HUB, "we have Antigravity Plus, run Neon");
  expect(card(w, HUB, a.id)?.state).toBe("open");
  expect(card(w, HUB, b.id)?.state).toBe("open");
  await w.say(HUB, "we have Antigravity Plus, run Neon", card(w, HUB, b.id)?.entryId);
  expect(card(w, HUB, b.id)?.state).toBe("answered-in-text");
  expect(card(w, HUB, b.id)?.closedBy).toMatchObject({ how: "reply", by: HUB });
  expect(card(w, HUB, a.id)?.state).toBe("open");
  const shown = w.rt.store.entry(HUB, card(w, HUB, b.id)?.entryId as string) as AgentEntry;
  expect(shown.choice?.state).toBe("answered-in-text");
  // A reply closes; it is never a tap, so it approves nothing.
  const reply = w.rt.store.view(HUB).at(-1) as UserEntry;
  expect(consentedItems(w.rt, { agent: HUB, entryId: reply.id }, ["x"], "k")).toBeNull();
  expect(await tapChoice(w.rt, HUB, a.id, 0)).toEqual({ ok: true, state: "chosen" });
  expect(w.waiting(HUB)).toHaveLength(0);
  // A reply to a closed card changes nothing.
  await w.say(HUB, "again", card(w, HUB, b.id)?.entryId);
  expect(card(w, HUB, b.id)?.closedBy?.how).toBe("reply");
});

test("history: a desk card the user's reply answered before the fix closes on the next sweep; an unrelated open card stays", async () => {
  const w = await world();
  const c = await desk(w, DEV, "Who should search: Neon or Opus?");
  const other = await desk(w, DEV, "Another matter?");
  // The old chatSend wrote the reply and left the card open.
  await w.rt.store.run(DEV, () =>
    w.rt.store.append(DEV, {
      kind: "user",
      text: "I already answered: run Neon",
      clientKey: "old",
      sender: { kind: "user" },
      replyTo: null,
      replyEntry: card(w, DEV, c.id)?.entryId as string,
      attachments: [],
      delivery: "sent",
      queuedMessageId: null,
      messageSequence: 1,
      intentSeq: 0,
      stateRange: null,
      historyFor: null,
      tasksHash: null,
    }),
  );
  expect(card(w, DEV, c.id)?.state).toBe("open");
  await sweepChoices(w.rt);
  expect(card(w, DEV, c.id)?.state).toBe("answered-in-text");
  expect(card(w, DEV, other.id)?.state).toBe("open");
});

test("same request of the user: the other desk's card is listed and the turn may close it; the other desk is told; a card of another request is neither listed nor closable", async () => {
  const w = await world();
  const msg = await w.say(HUB, "find why the answer came twice");
  const root = { agent: HUB, entryId: msg.id };
  const b = await w.rt.store.run(HUB, () =>
    postChoice(w.rt, HUB, {
      question: "Turn Antigravity on?",
      options: [{ label: "Yes" }, { label: "No" }],
      from: { kind: "desk" },
      root,
    }),
  );
  const c = await w.rt.store.run(DEV, () =>
    postChoice(w.rt, DEV, {
      question: "Who should search?",
      options: [{ label: "Neon" }, { label: "Opus" }],
      from: { kind: "desk" },
      root,
    }),
  );
  const far = await w.rt.store.run(DEV, () =>
    postChoice(w.rt, DEV, {
      question: "Unrelated?",
      options: [{ label: "Yes" }, { label: "No" }],
      from: { kind: "desk" },
      root: { agent: HUB, entryId: "c_other" },
    }),
  );
  // The real path: the turn that reads the user's reply to B. The reply goes on
  // with B's request, so Dev's card of the same request is listed.
  const reply = await w.say(HUB, "we have Antigravity Plus", b.entryId);
  startTurn(w.rt.store.require(HUB).agent.frontDesk, reply.id);
  const turnRoot = rootOfTurn(w.rt, HUB);
  expect(turnRoot).toEqual(root);
  const lines = openCardLines(w.rt, HUB, turnRoot).join("\n");
  expect(lines).toContain(c.id);
  expect(lines).toContain("«Dev»'s, same request of the user");
  expect(lines).not.toContain(far.id);
  await expect(closeChoiceByAgent(w.rt, HUB, { id: far.id })).rejects.toThrow("No open card");
  const out = await closeChoiceByAgent(w.rt, HUB, { id: c.id });
  expect(out.state).toContain("Nothing was delivered or approved");
  expect(card(w, DEV, c.id)?.state).toBe("answered-in-text");
  expect(card(w, DEV, c.id)?.closedBy).toMatchObject({ how: "agent", by: HUB });
  expect(openCardLines(w.rt, DEV, undefined).join("\n")).toContain("was closed by «Hub»");
  expect(w.waiting(DEV).map((i) => i.ref)).toEqual([`choice:${far.id}`]);
});

test("one question, two copies: a tap on one closes the other; agents_choice_close refuses a card whose work still waits", async () => {
  const w = await world();
  const t = await w.work(BUILDER);
  await w.asks(BUILDER, t, "Which branch?\nOPTIONS: main | b142");
  const own = w.choices(BUILDER)[0];
  const qid = t.needsYou?.questionId as string;
  // A held copy at Hub (as AGT-504's front desk posts it): the same key.
  const held = await w.rt.store.run(HUB, () =>
    postChoice(w.rt, HUB, {
      question: "Which branch?",
      options: [{ label: "main" }, { label: "b142" }],
      from: { kind: "held", held: qid, owner: BUILDER, task: t.ref },
    }),
  );
  expect(choiceKey(held)).toBe(choiceKey(own as NonNullable<typeof own>));
  startTurn(w.rt.store.require(HUB).agent.frontDesk, null);
  await expect(closeChoiceByAgent(w.rt, HUB, { id: held.id })).rejects.toThrow(
    "still waits on this question",
  );
  expect(await tapChoice(w.rt, HUB, held.id, 1)).toEqual({ ok: true, state: "chosen" });
  await tick(20);
  expect(card(w, BUILDER, own?.id as string)?.state).not.toBe("open");
  expect(w.waiting(BUILDER)).toHaveLength(0);
  expect(w.waiting(HUB)).toHaveLength(0);
});

test("a worker's question without options has a card; ✕ tells the work a fixed note, settles it, writes no user message; the same question again gets no card and no push", async () => {
  const w = await world();
  const t = await w.work(BUILDER);
  await w.asks(BUILDER, t, "Which folder should I use?");
  const c = w.choices(BUILDER)[0];
  expect(c?.options).toEqual([]);
  expect(w.waiting(BUILDER).map((i) => i.type)).toContain("choice");
  const pushes = w.pushes.length;
  expect(await dismissChoice(w.rt, BUILDER, c?.id as string)).toEqual({
    ok: true,
    state: "dismissed",
  });
  expect(card(w, BUILDER, c?.id as string)?.state).toBe("dismissed");
  expect(w.sends.at(-1)?.text).toContain(DISMISS_NOTE);
  expect(w.sends.at(-1)?.text).not.toContain("The user's answer");
  const q = w.rt.store.entry(BUILDER, c?.entryId as string) as TaskEntry;
  expect(q.settled?.how).toBe("dismissed");
  expect(w.rt.store.view(BUILDER).some((e) => e.kind === "user")).toBe(false);
  expect(w.waiting(BUILDER)).toHaveLength(0);
  // A second device: a tap after ✕ is refused; ✕ again too.
  expect(await tapChoice(w.rt, BUILDER, c?.id as string, 0)).toMatchObject({ status: 409 });
  expect(await dismissChoice(w.rt, BUILDER, c?.id as string)).toMatchObject({ status: 409 });
  // The work asks the same again: no card, no push; it hears the note again.
  const sends = w.sends.length;
  await w.asks(BUILDER, t, "Which folder should I use?");
  await tick(20);
  expect(w.choices(BUILDER).filter((x) => x.state === "open")).toHaveLength(0);
  expect(w.pushes.length).toBe(pushes);
  expect(w.sends.length).toBe(sends + 1);
  expect(w.sends.at(-1)?.text).toContain(DISMISS_NOTE);
  // Reworded: a new question, a new card.
  await w.asks(BUILDER, t, "Which directory do you want?");
  expect(w.choices(BUILDER).filter((x) => x.state === "open")).toHaveLength(1);
});

test("✕ on a desk card: no desk turn, the next turn is told, the same text is refused for 24 h, other text passes; a tap after it is refused", async () => {
  const w = await world();
  const a = await desk(w, HUB, "Publish the draft now?");
  expect(await dismissChoice(w.rt, HUB, a.id)).toEqual({ ok: true, state: "dismissed" });
  expect(w.rt.store.view(HUB).some((e) => e.kind === "user")).toBe(false);
  expect(openCardLines(w.rt, HUB, undefined).join("\n")).toContain("without answering");
  await expect(desk(w, HUB, "Publish the draft now?")).rejects.toThrow("do not ask it again");
  await desk(w, HUB, "Publish the other draft?");
  expect(await tapChoice(w.rt, HUB, a.id, 0)).toMatchObject({ status: 409, state: "dismissed" });
});

test("«Later»: +3 h, at night until 09:00; hidden from what waits, the same text refused meanwhile; back once with one push; a tap while put off works", async () => {
  const at = (h: number, m = 0) => new Date(2026, 11, 10, h, m).getTime();
  expect(new Date(laterTime(at(10))).getHours()).toBe(13);
  const night = new Date(laterTime(at(22, 30)));
  expect([night.getDate(), night.getHours(), night.getMinutes()]).toEqual([11, 9, 0]);
  expect(new Date(laterTime(at(3))).getHours()).toBe(9);
  const w = await world();
  const a = await desk(w, HUB, "Send the invoice reminder?");
  const out = await laterChoice(w.rt, HUB, a.id);
  expect(out).toMatchObject({ ok: true, state: "open" });
  expect(w.waiting(HUB)).toHaveLength(0);
  await expect(desk(w, HUB, "Send the invoice reminder?")).rejects.toThrow("put this question off");
  await sweepChoices(w.rt);
  expect(w.lines).toHaveLength(0);
  const until = Date.parse(card(w, HUB, a.id)?.laterUntil as string);
  await sweepChoices(w.rt, until + 1);
  await sweepChoices(w.rt, until + 2);
  expect(w.lines).toHaveLength(1);
  expect(w.lines[0]).toContain("Send the invoice reminder?");
  expect(card(w, HUB, a.id)?.laterUntil).toBeUndefined();
  expect(w.waiting(HUB)).toHaveLength(1);
  await laterChoice(w.rt, HUB, a.id);
  expect(await tapChoice(w.rt, HUB, a.id, 0)).toEqual({ ok: true, state: "chosen" });
});

test("«Later» on a worker's question snoozes its mark too and does not wake the work", async () => {
  const w = await world();
  const t = await w.work(BUILDER);
  await w.asks(BUILDER, t, "Which branch?\nOPTIONS: main | b142");
  const c = w.choices(BUILDER)[0];
  const sends = w.sends.length;
  await laterChoice(w.rt, BUILDER, c?.id as string);
  expect(t.needsYou?.snoozedUntil).toBe(card(w, BUILDER, c?.id as string)?.laterUntil as string);
  expect(w.waiting(BUILDER)).toHaveLength(0);
  expect(w.sends.length).toBe(sends);
  expect(t.state).toBe("needs_you");
  // Back when the time is up, with one push; the card shows again.
  const until = Date.parse(card(w, BUILDER, c?.id as string)?.laterUntil as string);
  await sweepChoices(w.rt, until + 1);
  await sweepChoices(w.rt, until + 2);
  expect(w.lines).toHaveLength(1);
  expect(card(w, BUILDER, c?.id as string)?.laterUntil).toBeUndefined();
  expect(card(w, BUILDER, c?.id as string)?.state).toBe("open");
});

test("a card whose work is gone closes on the sweep; a ✕ whose note failed is told again", async () => {
  const w = await world();
  const t = await w.work(BUILDER);
  await w.asks(BUILDER, t, "Which branch?\nOPTIONS: main | b142");
  const c = w.choices(BUILDER)[0];
  w.rt.store.require(BUILDER).tasks.tasks = [];
  await sweepChoices(w.rt);
  expect(card(w, BUILDER, c?.id as string)?.state).toBe("closed");
  expect(card(w, BUILDER, c?.id as string)?.closedBy?.how).toBe("work");

  const t2 = await w.work(BUILDER);
  await w.asks(BUILDER, t2, "Which folder?");
  const c2 = w.choices(BUILDER).find((x) => x.state === "open");
  const send = w.rt.sdk.threads.send;
  w.rt.sdk.threads.send = (async () => {
    throw new Error("send failed");
  }) as unknown as typeof send;
  await dismissChoice(w.rt, BUILDER, c2?.id as string);
  expect(card(w, BUILDER, c2?.id as string)?.state).toBe("dismissed");
  expect(t2.state).toBe("needs_you");
  const q = w.rt.store.entry(BUILDER, c2?.entryId as string) as TaskEntry;
  expect(q.settled ?? null).toBeNull();
  w.rt.sdk.threads.send = send;
  const before = w.sends.length;
  await sweepChoices(w.rt);
  expect(w.sends.length).toBe(before + 1);
  expect(w.sends.at(-1)?.text).toContain(DISMISS_NOTE);
  await sweepChoices(w.rt);
  expect(w.sends.length).toBe(before + 1);
});
