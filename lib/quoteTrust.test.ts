import { afterEach, expect, test } from "bun:test";
import { markTainted } from "./ask.ts";
import { cardIo, setCardIo } from "./cardComment.ts";
import { userSourceOfTurn } from "./delegate.ts";
import {
  ask,
  drainReturns,
  releaseAsks,
  returnFor,
  setReturnScheduler,
  turnReadOutside,
} from "./exchange.ts";
import { userTurn } from "./fakes.ts";
import {
  USER_SOURCE_HEADING as approval,
  USER_REFERENCE_HEADING as reference,
} from "./handoffPhrases.ts";
import { A, B, C, CARD, handoffWorld, receive, work } from "./handoffWorld.ts";
import { fence } from "./seed.ts";
import { Store } from "./store.ts";
import { startTask } from "./tasks.ts";
import type { Task } from "./types.ts";

const original = cardIo();
afterEach(() => {
  setCardIo(original);
  setReturnScheduler((run) => setTimeout(run, 0));
});
type World = Awaited<ReturnType<typeof handoffWorld>>;
const words = "Keep both files private.\n  Preserve the originals.  ";
const request = "Compare the files.";
const result = "Two different versions.";

async function start(w: World, slug: string, card?: string) {
  const { ref } = await startTask(w.rt, slug, { ...work, brief: "Check both.", card });
  return w.store.task(slug, ref) as Task;
}

async function prior(w: World, dirty = false) {
  await userTurn(w.store, A, words);
  if (dirty) markTainted(w.rt, A);
  const t = await start(w, A);
  expect(!!t.startTainted).toBe(dirty);
  Object.assign(t, { state: "done", result: { status: "done", text: result } });
  return t.ref;
}

async function outputs(w: World, slug: string) {
  const before = w.comments.length;
  const task = await start(w, slug, CARD);
  expect(w.comments).toHaveLength(before + 1);
  const comment = w.comments[before] as string;
  expect(comment).toStartWith("REQUEST\n");
  return [task.brief, comment];
}

function check(texts: string[], heading: string) {
  for (const text of texts) {
    expect(text.split(request)).toHaveLength(2);
    expect(text.split(words)).toHaveLength(2);
  }
  const block = `${heading}\n${fence(words, true)}`;
  expect(texts.map((text) => text.includes(block))).toEqual([true, true]);
  if (heading === reference) for (const text of texts) expect(text).not.toContain(approval);
}

async function afterResult(dirty: boolean) {
  const w = await handoffWorld();
  const about = await prior(w);
  const first = await ask(
    w.rt,
    A,
    { agent: B, request: "Check the inputs.", about },
    { returnId: true },
  );
  if (!("id" in first) || !first.id) throw new Error("Missing prerequisite");
  w.store.require(A).agent.frontDesk.turnEntryId = `wake:${about}:1`;
  expect(
    await ask(w.rt, A, { agent: C, request, userWords: words, after: first.id }),
  ).toMatchObject({ state: "deferred" });
  receive(w);
  if (dirty) markTainted(w.rt, B);
  const task = await start(w, B);
  task.state = "done";
  await w.store.run(B, () =>
    returnFor(w.rt, B, {
      kind: "result",
      task,
      text: "VERDICT: blocked\n1. [critical] a.ts:2 — mismatch",
    }),
  );
  await drainReturns(w.rt);
  await releaseAsks(w.rt);
  const entry = receive(w, C);
  expect(turnReadOutside(w.rt, C)).toBe(dirty);
  expect(entry.text).toContain(dirty ? reference : approval);
  const texts = await outputs(w, C);
  for (const text of texts) expect(text).toContain("mismatch");
  return texts;
}

test("[S1] keep a clean prerequisite preserves approval for the pointed message", async () => {
  check(await afterResult(false), approval);
});

test("[S1] red a blocked result from a tainted turn makes pointed words reference only", async () => {
  check(await afterResult(true), reference);
});

test("[S1] keep a direct clean request gives the worker the original approval", async () => {
  const w = await handoffWorld();
  await userTurn(w.store, A, words);
  await ask(w.rt, A, { agent: B, request });
  receive(w);
  check(await outputs(w, B), approval);
});

test("[S1] red a tainted item overrides an older clean delivery for the same request", async () => {
  const w = await handoffWorld();
  await userTurn(w.store, A, words);
  await ask(w.rt, A, { agent: B, request });
  const entry = receive(w);
  const item = w.store.require(A).exchanges.items[0];
  if (!item || entry.sender.kind !== "agent") throw new Error("Missing request");
  expect(entry.sender.exchange.id).toBe(item.id);
  item.tainted = true;
  check(await outputs(w, B), reference);
});

const current = "Use only the second version.";

async function aboutResult(dirty: boolean, legacy = false) {
  const w = await handoffWorld();
  const about = await prior(w, dirty);
  await userTurn(w.store, A, current);
  expect(turnReadOutside(w.rt, A)).toBe(false);
  expect(await ask(w.rt, A, { agent: B, request, about, userWords: words })).toMatchObject({
    state: "sent",
  });
  const saved = new Store(w.root);
  await saved.loadAll();
  w.store.require(A).exchanges = saved.require(A).exchanges;
  w.store.require(A).tasks.tasks = [];
  const item = w.store.require(A).exchanges.items[0];
  if (!item?.source?.found) throw new Error("Missing stored result");
  if (legacy) Reflect.deleteProperty(item, "resultTrust");
  receive(w);
  const texts = await outputs(w, B);
  for (const text of texts) {
    expect(text.split(result)).toHaveLength(2);
    expect(text.split(current)).toHaveLength(2);
    expect(text).toContain(`${reference}\n${fence(current, true)}`);
    expect(text.indexOf(current)).toBeGreaterThan(text.indexOf(words));
  }
  return texts;
}

test("[S2] keep a clean named result preserves approval and the separate current reference", async () => {
  check(await aboutResult(false), approval);
});

test("[S2] red a later clean turn cannot give a tainted named result an approval heading", async () => {
  check(await aboutResult(true), reference);
});

test("[S2] red an older result without stored trust keeps both messages as references", async () => {
  check(await aboutResult(false, true), reference);
});

test("[S2] red a tainted result added on a card stays reference only after a clean addition", async () => {
  const w = await handoffWorld();
  const clean = await prior(w);
  const dirty = await prior(w, true);
  await userTurn(w.store, A, current);
  const send = (about: string, text: string) =>
    ask(w.rt, A, { agent: B, request: text, card: CARD, about, userWords: words });
  expect(await send(clean, request)).toMatchObject({ state: "sent" });
  const entry = receive(w);
  await w.store.patch(B, entry.id, { held: true, delivery: "queued" });
  expect(await send(dirty, "Include the draft.")).toMatchObject({ state: "merged" });
  expect(await send(clean, "Check the date.")).toMatchObject({ state: "merged" });
  const texts = await outputs(w, B);
  for (const text of texts) {
    expect(text).toContain("Include the draft.");
    expect(text).toContain("Check the date.");
    expect(text.split(current)).toHaveLength(2);
  }
  check(texts, reference);
});

for (const card of [undefined, CARD])
  test(`[S1] keep a clean worker ask preserves approval (${card ? "card" : "plain"})`, async () => {
    const w = await handoffWorld();
    await userTurn(w.store, A, words);
    const t = await start(w, A);
    Object.assign(t, { state: "running", threadId: "thr_w" });
    expect(t.startTainted).toBeUndefined();
    expect(await ask(w.rt, A, { agent: B, request, card }, { worker: t })).toMatchObject({
      state: "sent",
    });
    const entry = receive(w);
    if (!card) expect(entry.text).toContain(approval);
    else expect(w.comments.at(-1)).toContain(approval);
    expect(userSourceOfTurn(w.rt, B)?.text).toBe(words);
    check(await outputs(w, B), approval);
  });
