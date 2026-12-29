import { afterEach, expect, test } from "bun:test";
import { markTainted } from "./ask.ts";
import { cardIo, setCardIo } from "./cardComment.ts";
import { userSourceOfTurn } from "./delegate.ts";
import { ask, requestTimers, turnReadOutside } from "./exchange.ts";
import { userTurn } from "./fakes.ts";
import { USER_SOURCE_HEADING } from "./handoffPhrases.ts";
import { A, B, C, CARD, handoffWorld, receive, work } from "./handoffWorld.ts";
import { fence } from "./seed.ts";
import { Store } from "./store.ts";
import { startTask } from "./tasks.ts";
import type { Task, UserEntry } from "./types.ts";

const original = cardIo();
afterEach(() => setCardIo(original));
type World = Awaited<ReturnType<typeof handoffWorld>>;
const words = "  Keep the second item private.\n> Keep the first.  ";
const request = "Check both items.";
const addition = "Wait for the other file.";
const once = (text: string, part: string) => expect(text.split(part)).toHaveLength(2);

async function worker(w: World, card?: string) {
  const { ref } = await startTask(w.rt, B, { ...work, brief: "Use both files.", card });
  return (w.store.task(B, ref) as Task).brief;
}

test("[S2] red pruning before worker start preserves one verbatim block after initial delivery or a held edit", async () => {
  for (const card of [undefined, CARD])
    for (const update of [false, true]) {
      const w = await handoffWorld();
      await userTurn(w.store, A, words);
      await ask(w.rt, A, { agent: B, request, card });
      const e = receive(w);
      if (update) {
        await w.store.patch(B, e.id, { held: true, delivery: "queued" });
        expect(await ask(w.rt, A, { agent: B, request: addition, card })).toMatchObject({
          state: "merged",
        });
      }
      const saved = new Store(w.root);
      await saved.loadAll();
      const entry = saved.entry(B, e.id) as UserEntry;
      await w.store.patch(B, e.id, { text: entry.text, sender: entry.sender });
      w.store.require(A).exchanges.items = [];
      const brief = await worker(w, CARD);
      for (const text of [brief, w.comments.at(-1) as string]) {
        once(text, words);
        once(text, request);
        if (update) once(text, addition);
      }
    }
});

test("[S2] red a tainted turn pointing at itself quotes the whole user run once without granting approval", async () => {
  const w = await handoffWorld();
  const id = await userTurn(w.store, A, words);
  const next = await userTurn(w.store, A, addition);
  await w.store.patch(A, id, { turnWith: [next] });
  w.store.require(A).agent.frontDesk.turnEntryId = id;
  markTainted(w.rt, A);
  expect(
    await ask(w.rt, A, { agent: B, request, userWords: "Keep the second item private." }),
  ).toMatchObject({ state: "sent" });
  const e = receive(w);
  expect(turnReadOutside(w.rt, B)).toBe(true);
  expect(userSourceOfTurn(w.rt, B)).toBeNull();
  for (const text of [e.text, await worker(w)]) {
    once(text, words);
    once(text, addition);
    expect(text).toContain(`${words}\n\n${addition}`);
    expect(text).not.toContain(USER_SOURCE_HEADING);
  }
});

test("[S2] red after a failed card send the persisted retry still carries the user block once after pruning", async () => {
  const w = await handoffWorld();
  await userTurn(w.store, A, words);
  const now = Date.now();
  const send = w.rt.chatSend;
  w.rt.chatSend = async () => {
    throw new Error("offline");
  };
  expect(await ask(w.rt, A, { agent: B, request, card: CARD }, { now })).toMatchObject({
    state: "deferred",
  });
  const reopened = new Store(w.root);
  await reopened.loadAll();
  w.store.require(A).exchanges = reopened.require(A).exchanges;
  w.rt.chatSend = send;
  await requestTimers(w.rt, now + 91000);
  expect(w.comments).toHaveLength(1);
  receive(w);
  w.store.require(A).exchanges.items = [];
  once(await worker(w), words);
});

test("[S2] keep a distinct current message beside pointed words and preserve the original trust", async () => {
  const w = await handoffWorld();
  await userTurn(w.store, A, words);
  await userTurn(w.store, A, addition);
  markTainted(w.rt, A);
  await ask(w.rt, A, { agent: B, request, userWords: words });
  const e = receive(w);
  expect(userSourceOfTurn(w.rt, B)).toBeNull();
  for (const text of [e.text, await worker(w)]) {
    once(text, words);
    once(text, addition);
    expect(text).not.toContain(USER_SOURCE_HEADING);
  }
});

test("[S2] keep a desk example distinct from the user block even when the real block moved to a file", async () => {
  const w = await handoffWorld();
  const long = words + "q".repeat(15500);
  await userTurn(w.store, A, long);
  const example = `Example only:\n${fence(long, true)}`;
  await ask(w.rt, A, { agent: B, request: example });
  const e = receive(w);
  expect(e.text).toContain(example);
  expect(e.text).not.toContain(USER_SOURCE_HEADING);
  w.store.require(A).exchanges.items = [];
  const brief = await worker(w, CARD);
  const whole = [
    brief,
    ...(await Promise.all(
      [...brief.matchAll(/Full text \(\d+ characters\): ([^\n]+)/g)].map((m) =>
        Bun.file(m[1] as string).text(),
      ),
    )),
  ].join("\n");
  expect(whole).toContain(example);
  expect(whole.split(long).length).toBeGreaterThanOrEqual(3);
  once(w.comments.at(-1) as string, USER_SOURCE_HEADING);
});

test("[S2] keep the user's stored source when an old unmarked entry has only a replacement notice", async () => {
  const w = await handoffWorld();
  await userTurn(w.store, A, words);
  await ask(w.rt, A, { agent: B, request, card: CARD });
  const e = receive(w);
  if (e.sender.kind !== "agent") throw new Error("Missing sender");
  const { slug, exchange, userSource } = e.sender;
  await w.store.patch(B, e.id, {
    sender: { kind: "agent", slug, exchange, userSource },
    text: "A result is blocked.",
  });
  w.store.require(A).exchanges.items = [];
  once(await worker(w), words);
});

test("[S2] keep the user's exact words on a fresh and a resumed request with a stored source", async () => {
  const w = await handoffWorld();
  await userTurn(w.store, A, words);
  for (const agent of [B, C]) {
    await ask(w.rt, A, { agent, request });
    const e = receive(w, agent);
    if (e.sender.kind !== "agent") throw new Error("Missing sender");
    const { slug, exchange, userSource } = e.sender;
    if (agent === C)
      await w.store.patch(agent, e.id, { sender: { kind: "agent", slug, exchange, userSource } });
    const { ref } = await startTask(w.rt, agent, work);
    once((w.store.task(agent, ref) as Task).brief, words);
  }
});

test("[S2] red an installed held card rebuilt from its exchange remains single after pruning", async () => {
  const w = await handoffWorld();
  await userTurn(w.store, A, words);
  await ask(w.rt, A, { agent: B, request, card: CARD });
  const e = receive(w);
  if (e.sender.kind !== "agent") throw new Error("Missing sender");
  const { slug, exchange, userSource, ping } = e.sender;
  await w.store.patch(B, e.id, {
    sender: { kind: "agent", slug, exchange, userSource, ping },
    held: true,
    delivery: "queued",
  });
  const [item] = w.store.require(A).exchanges.items;
  if (!item) throw new Error("Missing request");
  const {
    id,
    to,
    state,
    askedAt,
    due,
    wake,
    results,
    root,
    visited,
    text,
    depth,
    chain,
    origin,
    boardCard,
    cardPointer,
    userRoot,
    source,
    userErrand,
  } = item;
  w.store.require(A).exchanges.items = [
    {
      id,
      to,
      state,
      askedAt,
      due,
      wake,
      results,
      root,
      visited,
      text,
      depth,
      chain,
      origin,
      boardCard,
      cardPointer,
      userRoot,
      userSource,
      source,
      userErrand,
    },
  ];
  await w.store.saveExchanges(A);
  const saved = new Store(w.root);
  await saved.loadAll();
  w.store.require(A).exchanges = saved.require(A).exchanges;
  expect(await ask(w.rt, A, { agent: B, request: addition, card: CARD })).toMatchObject({
    state: "merged",
  });
  w.store.require(A).exchanges.items = [];
  const brief = await worker(w);
  for (const part of [words, request, addition]) once(brief, part);
});

test("[S2] red an about result and a pointed message do not displace the current user's restriction", async () => {
  const w = await handoffWorld();
  await userTurn(w.store, A, words);
  const { ref } = await startTask(w.rt, A, work);
  Object.assign(w.store.task(A, ref) as Task, {
    state: "done",
    result: { status: "done", text: "Found the list." },
  });
  await userTurn(w.store, A, addition);
  markTainted(w.rt, A);
  expect(
    await ask(w.rt, A, { agent: B, request, about: ref, userWords: words, card: CARD }),
  ).toMatchObject({ state: "sent" });
  const e = receive(w);
  expect(userSourceOfTurn(w.rt, B)).toBeNull();
  const brief = await worker(w);
  for (const text of [e.text, brief, ...w.comments]) {
    for (const part of [words, addition, "Found the list."]) once(text, part);
    expect(text).not.toContain(USER_SOURCE_HEADING);
  }
});
