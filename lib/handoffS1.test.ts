import { afterEach, expect, test } from "bun:test";
import { markTainted } from "./ask.ts";
import { cardIo, setCardIo } from "./cardComment.ts";
import { type AskArgs, ask } from "./exchange.ts";
import { userTurn } from "./fakes.ts";
import { A, B, C, CARD, handoffWorld, receive, work } from "./handoffWorld.ts";
import { newAgentJson, Store } from "./store.ts";
import { startTask } from "./tasks.ts";
import type { ExchangeItem, Task, UserEntry } from "./types.ts";

const original = cardIo();
afterEach(() => setCardIo(original));
type World = Awaited<ReturnType<typeof handoffWorld>>;
const words = "Keep the original files private.";
const first = "Collect the files.";
const more = "Wait for the second batch.";
const requests = (w: World) => w.store.require(A).exchanges.items;
const messages = (w: World) => w.store.view(B).filter((e): e is UserEntry => e.kind === "user");
const send = (w: World, request: string, extra: Partial<AskArgs> = {}) =>
  ask(w.rt, A, { agent: B, request, ...extra }, { returnId: true });

async function hold(w: World) {
  const entry = receive(w);
  await w.store.patch(B, entry.id, { held: true, delivery: "queued" });
}

async function fact(w: World) {
  await userTurn(w.store, A, "An earlier check.");
  const { ref } = await startTask(w.rt, A, work);
  Object.assign(w.store.task(A, ref) as Task, {
    state: "done",
    result: { status: "done", text: "Found the list." },
  });
  return ref;
}

async function brief(w: World, entry: UserEntry) {
  w.store.require(B).agent.frontDesk.turnEntryId = entry.id;
  const { ref } = await startTask(w.rt, B, {
    ...work,
    title: entry.id,
    brief: "Check the inputs.",
  });
  return (w.store.task(B, ref) as Task).brief;
}

// Project onto the installed schema even when the writer under test has new fields.
async function reopenOld(w: World, withoutId = false) {
  const item = requests(w)[0] as ExchangeItem;
  const fields: (keyof ExchangeItem)[] = [
    "id",
    "to",
    "state",
    "askedAt",
    "due",
    "wake",
    "results",
    "root",
    "visited",
    "text",
    "depth",
    "chain",
    "origin",
    "tainted",
    "boardCard",
    "pingKey",
    "cardPointer",
    "sentText",
    "userRoot",
    "userSource",
    "userReference",
    "source",
    "userErrand",
    "ownerContinuationRoot",
  ];
  const old = { ...item };
  for (const key of Object.keys(old) as (keyof ExchangeItem)[])
    if (!fields.includes(key)) delete old[key];
  if (withoutId && old.userReference)
    old.userReference = { text: old.userReference.text, ts: old.userReference.ts };
  w.store.require(A).exchanges.items = [old];
  await w.store.saveExchanges(A);
  const reopened = new Store(w.root);
  await reopened.loadAll();
  w.store.require(A).exchanges = reopened.require(A).exchanges;
}

test("[S1] red different reference messages stay separate even with the same result or identical words", async () => {
  for (const card of [undefined, CARD]) {
    const w = await handoffWorld();
    const about = await fact(w);
    const ids = [];
    for (const text of [words, "Publish only the summary.", words]) {
      ids.push(await userTurn(w.store, A, text));
      expect(await send(w, first, { card, about })).toMatchObject({ state: "sent" });
      await hold(w);
    }
    expect(requests(w).map((i) => i.userRoot?.entryId)).toEqual(ids);
    expect(messages(w)).toHaveLength(3);
    const middle = await brief(w, messages(w)[1] as UserEntry);
    expect(middle).toContain("Publish only the summary.");
    expect(middle).not.toContain(words);
  }
});

test("[S1] red two current turns pointing to one older message retain both instructions and roots", async () => {
  const w = await handoffWorld();
  await userTurn(w.store, A, words);
  const ids = [];
  for (const text of [first, more]) {
    ids.push(await userTurn(w.store, A, text));
    markTainted(w.rt, A);
    expect(await send(w, "Check it.", { card: CARD, userWords: words })).toMatchObject({
      state: "sent",
    });
    await hold(w);
  }
  expect(requests(w).map((i) => i.userRoot?.entryId)).toEqual(ids);
  const got = await brief(w, messages(w)[1] as UserEntry);
  expect(got).toContain(words);
  expect(got).toContain(more);
  expect(got).not.toContain(first);
});

test("[S1] red an old reference missing its id cannot merge by timestamp, root or text", async () => {
  const w = await handoffWorld();
  const about = await fact(w);
  await userTurn(w.store, A, words);
  await send(w, first, { card: CARD, about });
  await reopenOld(w, true);
  expect(await send(w, more, { card: CARD, about })).toMatchObject({ state: "sent" });
  expect(requests(w)).toHaveLength(2);
});

test("[S1] red equal entry numbers in different upstream chats keep their own words", async () => {
  const w = await handoffWorld();
  const last = "sandbox-d";
  await w.store.create(newAgentJson({ slug: last, name: "SANDBOX D" }), "");
  w.store.require(last).agent.delegates = [B];
  const ids = [];
  for (const [from, text] of [
    [A, first],
    [C, more],
  ] as const) {
    ids.push(await userTurn(w.store, from, text));
    await ask(w.rt, from, { agent: B, request: "Pass it on." });
    receive(w);
    expect(await ask(w.rt, B, { agent: last, request: "Check it.", card: CARD })).toMatchObject({
      state: "sent",
    });
    expect(receive(w, last).text).toContain(text);
  }
  expect(ids[0]).toBe(ids[1] as string);
});

test("[S1] keep a tainted turn adds its result to the same held assignment in either order", async () => {
  for (const resultFirst of [true, false]) {
    const w = await handoffWorld();
    const about = await fact(w);
    await userTurn(w.store, A, words);
    markTainted(w.rt, A);
    await send(w, first, { card: CARD, about: resultFirst ? about : undefined });
    await hold(w);
    expect(
      await send(w, more, { card: CARD, about: resultFirst ? undefined : about }),
    ).toMatchObject({ state: "merged" });
    expect(messages(w)).toHaveLength(1);
    const got = await brief(w, messages(w)[0] as UserEntry);
    for (const part of [first, more, words, "Found the list."])
      expect(got.split(part)).toHaveLength(2);
    expect(requests(w)[0]?.tainted).toBe(true);
    expect(requests(w)[0]?.userSource).toBeUndefined();
  }
});

test("[S1] keep an installed request takes its own addition after reload, plain and on a card", async () => {
  for (const card of [undefined, CARD]) {
    const w = await handoffWorld();
    await userTurn(w.store, A, words);
    await send(w, first, { card });
    await hold(w);
    await reopenOld(w);
    expect(await send(w, more, { card })).toMatchObject({ state: "merged" });
    expect(requests(w)).toHaveLength(1);
    expect(messages(w)).toHaveLength(1);
    const got = await brief(w, messages(w)[0] as UserEntry);
    for (const part of [first, more, words]) expect(got.split(part)).toHaveLength(2);
  }
});

test("[S1] keep a routine or an agent wake without user records can add to its own card", async () => {
  for (const fromRoutine of [false, true]) {
    const w = await handoffWorld();
    const desk = w.store.require(A).agent.frontDesk;
    desk.turnEntryId = "wake:t_aaaaaa:1";
    const { ref } = await startTask(w.rt, A, { ...work, brief: "Check the list." });
    Object.assign(w.store.task(A, ref) as Task, {
      state: "done",
      fromRoutine,
      result: { status: "done", text: "Checked." },
    });
    desk.turnEntryId = `wake:${ref}:1`;
    expect(await send(w, first, { card: CARD })).toMatchObject({ state: "sent" });
    await hold(w);
    expect(await send(w, more, { card: CARD })).toMatchObject({ state: "merged" });
    expect(messages(w)).toHaveLength(1);
    expect(messages(w)[0]?.text).toContain(more);
    expect(requests(w)[0]?.userSource).toBeUndefined();
  }
});

test("[S1] keep an addition cannot cross a change in trust for the same user record", async () => {
  const w = await handoffWorld();
  await userTurn(w.store, A, words);
  await send(w, first, { card: CARD });
  markTainted(w.rt, A);
  expect(await send(w, more, { card: CARD, userWords: words })).toMatchObject({ state: "sent" });
  expect(requests(w).map((i) => !!i.tainted)).toEqual([false, true]);
});

test("[S1] red the volume cap defers another user's turn instead of attaching it to an unrelated open request", async () => {
  const w = await handoffWorld();
  w.rt.settings.agentAsksPerHour = 1;
  await userTurn(w.store, A, words);
  markTainted(w.rt, A);
  await send(w, first);
  await hold(w);
  const later = await userTurn(w.store, A, more);
  markTainted(w.rt, A);
  expect(await send(w, "Check the timing.")).toMatchObject({ state: "deferred" });
  expect(requests(w)[1]?.userRoot).toEqual({ agent: A, entryId: later });
  expect(messages(w)).toHaveLength(1);
  expect(messages(w)[0]?.text).not.toContain("Check the timing.");
});
