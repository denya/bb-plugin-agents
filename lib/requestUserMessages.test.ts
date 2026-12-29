import { afterEach, expect, test } from "bun:test";
import { markTainted } from "./ask.ts";
import { textBlock } from "./assignment.ts";
import { cardIo, setCardIo } from "./cardComment.ts";
import { userSourceOfTurn } from "./delegate.ts";
import { ask } from "./exchange.ts";
import { userTurn } from "./fakes.ts";
import { USER_REFERENCE_HEADING, USER_SOURCE_HEADING } from "./handoffPhrases.ts";
import { A, B, C, CARD, handoffWorld, receive, work } from "./handoffWorld.ts";
import { newAgentJson, Store } from "./store.ts";
import { startTask } from "./tasks.ts";
import type { Task } from "./types.ts";
import { verifyWorkHandoffs, WORK_BRIEF_LIMIT } from "./workBrief.ts";

const original = cardIo();
afterEach(() => setCardIo(original));
type World = Awaited<ReturnType<typeof handoffWorld>>;
const request = "Check the selected inputs.";
const result = "Found the original list.";
const pointed = "  Keep each original input.\n> First part.  ";
const current = "  Wait for the second part.\n```\nLast part.  ";
const longPoint = pointed + "p".repeat(14300);
const longCurrent = "c".repeat(14300) + current;
const note = `Check each item. ${"n".repeat(3000)}`;
const once = (text: string, ...parts: string[]) => {
  for (const part of parts) expect(text.split(part).length - 1, part.slice(0, 30)).toBe(1);
};

async function pair(first: string, last: string, card?: string, clean = false) {
  const w = await handoffWorld();
  await userTurn(w.store, A, "Unrelated earlier instruction.");
  const { ref } = await startTask(w.rt, A, work);
  Object.assign(w.store.task(A, ref) as Task, {
    state: "done",
    result: { status: "done", text: result },
  });
  await userTurn(w.store, A, first);
  await userTurn(w.store, A, last);
  if (!clean) markTainted(w.rt, A);
  expect(
    await ask(w.rt, A, { agent: B, request, userWords: pointed, about: ref, card }),
  ).toMatchObject({
    state: "sent",
  });
  receive(w);
  return w;
}

async function start(w: World, brief = "", slug = B, card?: string) {
  const { ref } = await startTask(w.rt, slug, { ...work, brief, card });
  const text = (w.store.task(slug, ref) as Task).brief;
  expect(text.length).toBeLessThanOrEqual(WORK_BRIEF_LIMIT);
  await verifyWorkHandoffs(w.rt, slug, text, async () => w.rt.primaryHostId);
  return text;
}

// Count only the brief and files it actually names. The asker's copy cannot satisfy a worker check.
async function delivered(text: string) {
  const blocks = [text];
  for (const match of text.matchAll(/Full text \(\d+ characters\): ([^\n]+)/g))
    blocks.push(await Bun.file(match[1] as string).text());
  return blocks.join("\n");
}

function workerRequest(w: World) {
  const comment = w.comments.at(-1) ?? "";
  expect(comment).toStartWith("REQUEST\n");
  return comment;
}

test("[S1] red overflow with a result carries both complete messages once to a local worker without a card", async () => {
  const w = await pair(longPoint, longCurrent);
  expect(userSourceOfTurn(w.rt, B)).toBeNull();
  const brief = await start(w, note);
  expect(brief).toContain("Full text (");
  const all = await delivered(brief);
  expect(all).not.toContain(USER_SOURCE_HEADING);
  expect(all).not.toContain("Unrelated earlier instruction.");
  once(all, request, note, result, longPoint, longCurrent);
});

test("[S1] red after reload overflow keeps the second message separate from the verified approval", async () => {
  const w = await pair(longPoint, longCurrent, CARD, true);
  const reopened = new Store(w.root);
  await reopened.loadAll();
  w.store.require(A).exchanges = reopened.require(A).exchanges;
  expect(userSourceOfTurn(w.rt, B)?.text === longPoint).toBe(true);
  const brief = await start(w, note);
  expect(w.comments).toHaveLength(2);
  for (const text of [workerRequest(w), await delivered(brief)]) {
    once(text, request, note, result, longPoint, longCurrent);
    expect(text.includes(textBlock(USER_REFERENCE_HEADING, longCurrent))).toBe(true);
    expect(text).toContain(USER_SOURCE_HEADING);
  }
});

test("[S1] red without a result the worker's own REQUEST includes the long current message on the same card", async () => {
  const w = await handoffWorld();
  await userTurn(w.store, A, pointed);
  await userTurn(w.store, A, longCurrent);
  markTainted(w.rt, A);
  expect(await ask(w.rt, A, { agent: B, request, userWords: pointed, card: CARD })).toMatchObject({
    state: "sent",
  });
  receive(w);
  const brief = await start(w);
  expect(w.comments).toHaveLength(2);
  for (const text of [brief, workerRequest(w)]) once(text, request, pointed, longCurrent);
});

test("[S1] red a delegated request keeps both upstream records in the worker brief and REQUEST", async () => {
  const w = await pair(pointed, current);
  w.store.require(C).agent.delegates = [B];
  expect(await ask(w.rt, B, { agent: C, request, card: CARD })).toMatchObject({ state: "sent" });
  receive(w, C);
  expect(userSourceOfTurn(w.rt, C)).toBeNull();
  const brief = await start(w, "", C);
  expect(w.comments).toHaveLength(2);
  for (const text of [brief, workerRequest(w)]) {
    expect(text).not.toContain(USER_SOURCE_HEADING);
    once(text, pointed, current);
  }
});

test("[S1] red identical words and local entry numbers in two chats are two separate records", async () => {
  const w = await handoffWorld();
  const id = await userTurn(w.store, A, pointed);
  expect(await userTurn(w.store, B, pointed)).toBe(id);
  await ask(w.rt, A, { agent: B, request });
  receive(w);
  w.store.require(C).agent.delegates = [B];
  expect(await ask(w.rt, B, { agent: C, request, userWords: pointed })).toMatchObject({
    state: "sent",
  });
  receive(w, C);
  const brief = await start(w, "", C, CARD);
  for (const text of [brief, workerRequest(w)]) expect(text.split(pointed)).toHaveLength(3);
});

test("[S1] keep short messages inline and separate from an already found result", async () => {
  const w = await pair(pointed, current, CARD);
  const brief = await start(w);
  expect(w.comments).toHaveLength(2);
  for (const text of [brief, workerRequest(w)]) {
    once(text, pointed, current, request, result);
    expect(text).not.toContain(USER_SOURCE_HEADING);
    expect(text.indexOf(pointed)).toBeLessThan(text.indexOf(current));
  }
});

test("[S1] keep one whole user run when the pointer names the current turn", async () => {
  const w = await handoffWorld();
  const head = await userTurn(w.store, A, pointed);
  const tail = await userTurn(w.store, A, current);
  await w.store.patch(A, head, { turnWith: [tail] });
  w.store.require(A).agent.frontDesk.turnEntryId = head;
  markTainted(w.rt, A);
  await ask(w.rt, A, { agent: B, request, userWords: pointed });
  receive(w);
  const brief = await start(w, "", B, CARD);
  for (const text of [brief, workerRequest(w)]) {
    once(text, pointed, current);
    expect(text).toContain(`${pointed}\n\n${current}`);
  }
});

test("[S1] keep the saved words when the record list is absent or unknown", async () => {
  for (const unknown of [false, true]) {
    const w = await pair(pointed, current);
    const item = w.store.require(A).exchanges.items[0];
    if (!item?.userSource) throw new Error("Missing pointed message");
    if (unknown) {
      item.userRecords = null;
      delete item.userSource.entryId;
    } else delete item.userRecords;
    await w.store.saveExchanges(A);
    const reopened = new Store(w.root);
    await reopened.loadAll();
    w.store.require(A).exchanges = reopened.require(A).exchanges;
    const brief = await start(w, "", B, CARD);
    for (const text of [brief, workerRequest(w)]) once(text, pointed, current, result);
  }
});

test("[S1] keep a pruned request's marked inline pair once even with a verified source", async () => {
  const w = await pair(pointed, current, undefined, true);
  w.store.require(A).exchanges.items = [];
  const brief = await start(w, "", B, CARD);
  for (const text of [brief, workerRequest(w)]) once(text, pointed, current, result);
});

test("[S1] keep remote overflow on the confirmed worker REQUEST without local file pointers", async () => {
  const w = await pair(longPoint, longCurrent, CARD);
  const plan = w.rt.planWhere.bind(w.rt);
  w.rt.planWhere = async (...args) => {
    const p = await plan(...args);
    if (typeof p === "string" || p.environment?.type !== "host") throw new Error("Expected host");
    return { ...p, environment: { ...p.environment, hostId: "remote" } };
  };
  const brief = await start(w, note);
  expect(brief).not.toContain("Full text (");
  expect(brief).toContain("comment-2 (REQUEST)");
  once(workerRequest(w), longPoint, longCurrent, result, note);
});

async function externalTurn(w: World, slug: string, kind: "cli" | "agent-thread") {
  const id = await userTurn(w.store, slug, "Turn from another program.");
  const entry = w.store.require(slug).chat.find((x) => x.id === id);
  if (entry?.kind !== "user") throw new Error("Expected user entry");
  entry.sender = kind === "cli" ? { kind } : { kind, threadId: "thr_ext" };
  (w.store as unknown as { viewCache: Map<unknown, unknown> }).viewCache.delete(
    w.store.require(slug).chat,
  );
  return id;
}

test("[S1] keep relay of a say or thread request keeps the pointed message once", async () => {
  for (const kind of ["cli", "agent-thread"] as const) {
    const w = await handoffWorld();
    w.store.require(C).agent.delegates = [B];
    await userTurn(w.store, A, "Unrelated earlier instruction.");
    await userTurn(w.store, A, pointed);
    await externalTurn(w, A, kind);
    expect(await ask(w.rt, A, { agent: B, request, userWords: pointed })).toMatchObject({
      state: "sent",
    });
    receive(w);
    expect(await ask(w.rt, B, { agent: C, request })).toMatchObject({ state: "sent" });
    receive(w, C);
    const brief = await start(w, "", C, CARD);
    for (const text of [brief, workerRequest(w)]) once(text, pointed);
  }
});

test("[S1] keep a tainted relay pointing at its own chat with the same local id keeps each record once", async () => {
  const w = await handoffWorld();
  w.store.require(C).agent.delegates = [B];
  const id = await userTurn(w.store, A, current);
  expect(await userTurn(w.store, B, pointed)).toBe(id);
  expect(await ask(w.rt, A, { agent: B, request })).toMatchObject({ state: "sent" });
  receive(w);
  markTainted(w.rt, B);
  expect(await ask(w.rt, B, { agent: C, request, userWords: pointed })).toMatchObject({
    state: "sent",
  });
  receive(w, C);
  const brief = await start(w, "", C, CARD);
  for (const text of [brief, workerRequest(w)]) {
    once(text, pointed);
    expect(text.split(textBlock(USER_REFERENCE_HEADING, current)).length - 1).toBe(1);
  }
});

test("[S1] keep a malformed numeric entry id in userRecords falls back without discarding the assignment", async () => {
  const w = await handoffWorld();
  await userTurn(w.store, A, pointed);
  await userTurn(w.store, A, current);
  markTainted(w.rt, A);
  expect(await ask(w.rt, A, { agent: B, request, userWords: pointed })).toMatchObject({
    state: "sent",
  });
  receive(w);
  const item = w.store.require(A).exchanges.items[0];
  if (!item) throw new Error("Missing exchange item");
  item.userRecords = [{ agent: A, entryId: 5 as unknown as string }];
  await w.store.saveExchanges(A);
  const reopened = new Store(w.root);
  await reopened.loadAll();
  w.store.require(A).exchanges = reopened.require(A).exchanges;
  const brief = await start(w, "", B, CARD);
  for (const text of [brief, workerRequest(w)]) once(text, pointed, current);
});

test("[S1] keep a relay of a say request with a long message still delivers to a remote worker", async () => {
  const w = await handoffWorld();
  w.store.require(C).agent.delegates = [B];
  await userTurn(w.store, A, "Unrelated earlier instruction.");
  await userTurn(w.store, A, longPoint);
  await externalTurn(w, A, "cli");
  expect(await ask(w.rt, A, { agent: B, request, userWords: pointed })).toMatchObject({
    state: "sent",
  });
  receive(w);
  expect(await ask(w.rt, B, { agent: C, request })).toMatchObject({ state: "sent" });
  receive(w, C);
  const plan = w.rt.planWhere.bind(w.rt);
  w.rt.planWhere = async (...args) => {
    const p = await plan(...args);
    if (typeof p === "string" || p.environment?.type !== "host") throw new Error("Expected host");
    return { ...p, environment: { ...p.environment, hostId: "remote" } };
  };
  const brief = await start(w, "", C);
  once(brief, longPoint);
});

// AGT-662 recheck (R1): two chats count their entries alike, so the same local id names two
// records; the saved time of the quoted entry tells which one the pointer means.
for (const taint of [false, true])
  test(`[S1] red a relay of a relay whose chats share a local id delivers each message once${taint ? " from a tainted turn" : ""}`, async () => {
    const w = await handoffWorld();
    const D = "sandbox-d";
    await w.store.create(newAgentJson({ slug: D, name: "SANDBOX D" }), "");
    w.store.require(C).agent.delegates = [B];
    w.store.require(D).agent.delegates = [C];
    await userTurn(w.store, A, current);
    await Bun.sleep(5);
    await userTurn(w.store, B, pointed);
    expect(await ask(w.rt, A, { agent: B, request })).toMatchObject({ state: "sent" });
    receive(w);
    if (taint) markTainted(w.rt, B);
    expect(await ask(w.rt, B, { agent: C, request, userWords: pointed })).toMatchObject({
      state: "sent",
    });
    receive(w, C);
    expect(await ask(w.rt, C, { agent: D, request })).toMatchObject({ state: "sent" });
    receive(w, D);
    const brief = await start(w, "", D, CARD);
    for (const text of [brief, workerRequest(w)]) once(text, pointed, current);
  });
