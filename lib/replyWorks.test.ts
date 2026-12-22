// AGT-600 (SPEC v1 §4, v1.1 C): the user's tap on a work moves their message there.
// It says which work is meant and approves nothing. Topics are invented.
import { expect, test } from "bun:test";
import { askChoice, tapChoice } from "./choices.ts";
import { userConsent } from "./cliMore.ts";
import {
  ask,
  handoffContext,
  setReturnScheduler,
  userCommandTurn,
  userConsentMessage,
  userMayApprove,
  workUserSource,
} from "./exchange.ts";
import { fakeRuntime } from "./fakes.ts";
import { matterKey } from "./matters.ts";
import { quoteOf, replyTargetRefusal } from "./reply.ts";
import { threadSend } from "./route.ts";
import { newAgentJson } from "./store.ts";
import { assertMayAuthorise, startTask } from "./tasks.ts";
import { runAttachments, runText } from "./turnRun.ts";
import type { Choice, Task, TaskEntry, UserEntry } from "./types.ts";

const at = new Date().toISOString();
const A = "t_aaaaaa";
const B = "t_bbbbbb";
const ORIGINAL = "yes, and add the second photo to it";
const matter = (t: string) => ({ key: matterKey(t), title: t, uses: 1, lastUseAt: at });

/** A thread of the user's own that the agent does not know yet. */
const OWN = {
  id: "thr_own",
  title: "Garden notes",
  projectId: "proj_personal",
  visibility: "visible",
  originPluginId: null,
  archivedAt: null,
  deletedAt: null,
  status: "idle",
  updatedAt: Date.now(),
};

async function world(text = ORIGINAL, b: object = {}) {
  let status = "idle";
  const sent: string[] = [];
  const { rt, store } = await fakeRuntime({
    get: async ({ threadId }: { threadId: string }) =>
      threadId === OWN.id ? OWN : { id: threadId, status },
    list: async () => [OWN],
    search: async () => ({ active: { results: [] }, archived: { results: [] } }),
    send: async (a: { threadId: string; input: Array<{ text?: string }> }) => {
      if (a.threadId === OWN.id) return { delivery: "queued", queuedMessage: { id: "q_1" } };
      sent.push(a.input.map((i) => i.text ?? "").join("\n"));
      status = "active";
      return { ok: true, delivery: "sent", messageSequence: sent.length };
    },
    interactions: { list: async () => [] },
    queuedMessages: { list: async () => [], delete: async () => ({}) },
  });
  const base = {
    revision: 1,
    state: "done",
    kind: "other",
    environmentId: "env_x",
    eventCursor: 0,
    wake: true,
    pick: null,
    brief: "b",
    where: { mode: "scratch" },
    createdAt: at,
  };
  store.require("s").tasks.tasks = [
    { ...base, ref: A, title: "Topic A plan", threadId: "thr_a", matter: matter("Topic A") },
    {
      ...base,
      ref: B,
      title: "Topic B letter",
      threadId: "thr_b",
      matter: matter("Topic B"),
      ...b,
    },
  ] as unknown as Task[];
  const shown = await store.append("s", {
    kind: "task",
    task: A,
    thread: null,
    event: "result",
    title: "Topic A plan",
    text: "Shall I send the plan?",
    eventKey: "r1",
  } as never);
  const first = await rt.chatSend("s", {
    clientKey: "ck_0000000000000001",
    text,
    attachments: [
      { type: "localImage", path: "/tmp/one.png", name: "one.png", mimeType: "image/png" },
    ],
    replyTo: null,
    replyEntry: shown?.id ?? null,
    sender: { kind: "user" },
  });
  const turn = (id: string) => {
    store.require("s").agent.frontDesk.turnEntryId = id;
  };
  turn(first.id);
  const settle = async () => {
    status = "idle";
    rt.onThreadSettled({ id: "thr_fd" } as never);
    await store.run("s", async () => undefined);
  };
  const post = (args: object = {}) =>
    store.run("s", () =>
      askChoice(rt, "s", {
        question: "Which work is it about?",
        options: ["Send it now", "Something new"],
        works: [B, null],
        ...args,
      } as never),
    );
  const card = (id: string) =>
    store.require("s").exchanges.choices?.find((c) => c.id === id) as Choice;
  const tap = async (id: string, option: number) => {
    await settle();
    expect(await tapChoice(rt, "s", id, option)).toMatchObject({ ok: true });
    const e = store
      .view("s")
      .find((x): x is UserEntry => x.kind === "user" && x.choice === id) as UserEntry;
    turn(e.id);
    return e;
  };
  const start = async (over: object = {}) => {
    const { ref } = await startTask(rt, "s", {
      title: "Fresh",
      brief: "b",
      kind: "other",
      separate: true,
      confirmedResult: null,
      where: { mode: "scratch" },
      ...over,
    } as never);
    return store.task("s", ref) as Task;
  };
  return { rt, store, sent, first, post, card, tap, turn, settle, start };
}

test("a tap on B makes B the Reply target and brings the user's own words and files", async () => {
  const w = await world();
  expect(w.first.replyTo).toBe(A);
  expect(replyTargetRefusal(w.rt, "s", { ref: B })).toContain("agents_choice");
  const { id } = (await w.post()) as { id: string };
  // The stored title, not the desk's label: what the user taps is what happens.
  expect(w.card(id).options).toEqual([
    { label: "Topic B letter", work: B },
    { label: "Something new", work: null },
  ]);
  const e = await w.tap(id, 0);
  expect(e.replyTo).toBe(B);
  expect(runText(w.rt, "s", e)).toStartWith(`${ORIGINAL}\n\n`);
  expect(runAttachments(w.rt, "s", e).map((f) => f.name)).toEqual(["one.png"]);
  expect(w.sent.at(-1)).toContain(ORIGINAL);
  // A's own text does not travel with it.
  expect(w.sent.at(-1)).not.toContain("Shall I send the plan?");
  expect(replyTargetRefusal(w.rt, "s", { ref: B })).toBeNull();
  expect(replyTargetRefusal(w.rt, "s", { ref: A })).toContain("Topic B letter");
});

test("«Something new», a work that is gone and a typed answer leave no Reply target", async () => {
  const w = await world();
  const { id } = (await w.post()) as { id: string };
  const e = await w.tap(id, 1);
  expect([e.replyTo, e.workPick?.text]).toEqual([null, ORIGINAL]);
  expect((await w.start()).topic).toBeUndefined();

  const gone = await world();
  const c = (await gone.post()) as { id: string };
  const tasks = gone.store.require("s").tasks;
  tasks.tasks = tasks.tasks.filter((t) => t.ref !== B);
  expect((await gone.tap(c.id, 0)).replyTo).toBeNull();

  const typed = await world();
  const q = (await typed.post()) as { id: string };
  await typed.settle();
  const said = await typed.rt.chatSend("s", {
    clientKey: "ck_0000000000000002",
    text: "the letter",
    attachments: [],
    replyTo: null,
    replyEntry: typed.card(q.id).entryId,
    sender: { kind: "user" },
  });
  expect([said.replyTo, said.workPick]).toEqual([null, undefined]);
});

test("v1.1 C: a bare yes to A's question, moved to B by a tap, approves nothing there", async () => {
  const w = await world("yes", {
    state: "needs_you",
    needsYou: { type: "approval", summary: "Send the letter", interactionId: "int_1" },
  });
  // Before the tap it is the user's own turn; the check below is not vacuous.
  expect([userCommandTurn(w.rt, "s"), userMayApprove(w.rt, "s")]).toEqual([true, true]);
  const { id } = (await w.post()) as { id: string };
  const before = JSON.stringify(w.store.task("s", B)?.needsYou);
  const e = await w.tap(id, 0);
  expect(JSON.stringify(w.store.task("s", B)?.needsYou)).toBe(before);
  expect([userCommandTurn(w.rt, "s"), userMayApprove(w.rt, "s")]).toEqual([false, false]);
  expect(() => assertMayAuthorise(w.rt, "s", ["send the letter"])).toThrow(/only chose which work/);
  expect(userConsent(w.rt, "thr_fd", "s")).toBeNull();
  // Asked for in the user's own turn it holds; after the tap the same step is dropped.
  const step = { authorised: ["send the letter to Topic B"] };
  expect((await w.start(step)).authorised).toEqual([]);
  w.turn(w.first.id);
  expect((await w.start({ ...step, title: "Other" })).authorised).toEqual(step.authorised);
  w.turn(e.id);
  // The words behind B are for meaning only.
  expect(handoffContext(w.rt, "s").reference).toContain("approves no message");
  const b = { ...(w.store.task("s", B) as Task), turn: e.id };
  expect(workUserSource(w.rt, "s", b)?.reference).toBe(true);
  // The tap is not found as a message of its own that says «yes».
  expect(userConsentMessage(w.rt, ["s"], "yes", Date.now())?.user.entryId).toBe(w.first.id);
});

test("works is refused with consent, action or about, an unknown ref and a wrong list", async () => {
  const w = await world();
  for (const [args, why] of [
    [{ consent: 0, action: "send it" }, /no consent, action or about/],
    [{ about: "q_123456" }, /no consent, action or about/],
    [{ works: ["t_zzzzzz", null] }, /no work t_zzzzzz/],
    [{ works: [null, null] }, /different refs/],
    [{ works: [B, B] }, /different refs/],
    [{ works: [B, A, null] }, /one entry per option/],
  ] as const)
    await expect(w.post(args)).rejects.toThrow(why);
  const same = w.store.task("s", B) as Task;
  same.title = "Topic A plan";
  const { id } = (await w.post({ works: [A, B] })) as { id: string };
  const labels = w.card(id).options.map((o) => o.label);
  expect(new Set(labels).size).toBe(2);
});

test("another agent asked after a tap gets the words as said, never as the user's yes", async () => {
  const w = await world("send the letter today, all of it is ready");
  setReturnScheduler(() => undefined);
  await w.store.create(newAgentJson({ slug: "peer", name: "Peer" }), "Rules.");
  const asked = async () => {
    const out = await ask(w.rt, "s", { agent: "peer", request: "Look at the letter." });
    expect(out).toMatchObject({ state: "sent" });
    const e = w.store.view("peer").find((x) => x.kind === "user") as UserEntry;
    return { sender: e.sender as { userSource?: unknown }, text: JSON.stringify(e) };
  };
  const { id } = (await w.post()) as { id: string };
  await w.tap(id, 0);
  const { sender, text } = await asked();
  expect(sender.userSource ?? null).toBeNull();
  expect(text).toContain("send the letter today");
  expect(text).toContain("here it approves nothing by itself");
});

test("every card of tied work and its quote say «In reply to»; the tie survives a send", async () => {
  const w = await world();
  const t = await w.start();
  expect(t.topic).toMatchObject({ ref: A, title: "Topic A plan" });
  await w.rt.append("s", {
    kind: "task",
    task: t.ref,
    thread: null,
    event: "result",
    title: t.title,
    text: "Done.",
    eventKey: "r2",
  } as never);
  const card = w.store.view("s").at(-1) as TaskEntry;
  expect(card.inReplyTo).toBe("Topic A plan");
  expect(quoteOf(card)?.inReplyTo).toBe("Topic A plan");
  const cards = w.store.view("s").filter((e): e is TaskEntry => e.kind === "task");
  expect(cards.filter((e) => e.task === t.ref).every((e) => !!e.inReplyTo)).toBe(true);
  expect(cards.filter((e) => e.task === A).some((e) => e.inReplyTo)).toBe(false);
  await w.settle();
  await w.rt.chatSend("s", {
    clientKey: "ck_0000000000000003",
    text: "and what about it?",
    attachments: [],
    replyTo: null,
    sender: { kind: "user" },
  });
  // The front desk sees the mark in its lists and whose the last message is.
  expect(w.sent.at(-1)).toContain("In reply to «Topic A plan»");
  expect(w.sent.at(-1)).toMatch(/The last message shown belongs to «Fresh» \(t_/);
});

test("a message passed to a thread from a reply to A is tied to A as well", async () => {
  const w = await world("pass this to the garden notes thread");
  const out = await threadSend(w.rt, "s", { source: "src:thread:thr_own", key: "garden" });
  expect(out).toMatchObject({ state: "queued" });
  const task = w.store.require("s").tasks.tasks.find((t) => t.route);
  expect(task?.topic).toMatchObject({ ref: A, title: "Topic A plan" });
});
