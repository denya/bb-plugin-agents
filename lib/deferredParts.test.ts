import { afterEach, expect, test } from "bun:test";
import { markTainted } from "./ask.ts";
import { cardIo, setCardIo } from "./cardComment.ts";
import { ask, releaseAsks, requestTimers, turnReadOutside } from "./exchange.ts";
import { userTurn } from "./fakes.ts";
import { USER_REFERENCE_HEADING, USER_SOURCE_HEADING } from "./handoffPhrases.ts";
import { A, B, C, CARD, handoffWorld, receive, work } from "./handoffWorld.ts";
import { Store } from "./store.ts";
import { startTask } from "./tasks.ts";
import type { ExchangeItem, Task, UserEntry } from "./types.ts";

const original = cardIo();
afterEach(() => setCardIo(original));
type World = Awaited<ReturnType<typeof handoffWorld>>;
const words = "Keep both original files.";
const request = "Check the second one.";
const first = "Include the first draft.";
const next = "Wait for the other file.";
const items = (w: World) => w.store.require(A).exchanges.items;
const sent = (w: World) => w.store.view(C).filter((e): e is UserEntry => e.kind === "user");
const once = (text: string, part: string) => expect(text.split(part)).toHaveLength(2);
async function reload(w: World) {
  await w.store.saveExchanges(A);
  const reopened = new Store(w.root);
  await reopened.loadAll();
  w.store.require(A).exchanges = reopened.require(A).exchanges;
}
async function flattened(text: string) {
  const blocks = [text];
  for (const match of text.matchAll(/Full text \(\d+ characters\): ([^\n]+)/g)) {
    const content = await Bun.file(match[1] as string).text();
    expect(content).not.toContain("Full text (");
    blocks.push(content);
  }
  return blocks.join("\n");
}
async function wait(w: World, card?: string, why?: string) {
  await ask(w.rt, A, { agent: B, request: "Find the data." });
  const after = (items(w)[0] as ExchangeItem).id;
  expect(
    await ask(w.rt, A, { agent: C, request, after, card, ...(why ? { separate: true, why } : {}) }),
  ).toMatchObject({
    state: "deferred",
  });
  expect(sent(w)).toHaveLength(0);
}
async function release(w: World, result: string, dirty = false) {
  Object.assign(items(w)[0] as ExchangeItem, {
    state: "resolved",
    resolution: "answered",
    replies: [
      {
        key: "one",
        kind: "answer",
        title: null,
        from: B,
        text: result,
        at: new Date().toISOString(),
        tainted: dirty,
      },
    ],
  });
  await reload(w);
  await releaseAsks(w.rt);
  await releaseAsks(w.rt);
  expect(sent(w)).toHaveLength(1);
  return receive(w, C);
}
async function capped(w: World, card?: string) {
  w.rt.settings.agentAsksPerHour = 1;
  await userTurn(w.store, A, words);
  await ask(w.rt, A, { agent: B, request: "Use one slot." });
  expect(await ask(w.rt, A, { agent: C, request, card })).toMatchObject({ state: "deferred" });
  await reload(w);
  expect(await ask(w.rt, A, { agent: C, request: first, card })).toMatchObject({ state: "merged" });
  await reload(w);
  const until = items(w)[1]?.deferred?.until;
  if (!until) throw new Error("Missing deferral");
  return until + 10;
}

test("[B] red two large user entries and a prerequisite keep the assignment inline with one level of files", async () => {
  const w = await handoffWorld();
  const a = "a".repeat(15000),
    b = "b".repeat(14200);
  const id = await userTurn(w.store, A, a);
  const second = await userTurn(w.store, A, b);
  await w.store.patch(A, id, { turnWith: [second] });
  w.store.require(A).agent.frontDesk.turnEntryId = id;
  await wait(w, undefined, "Separate input. ".repeat(9));
  const result = "r".repeat(22000);
  const e = await release(w, result);
  expect(e.text.length).toBeLessThanOrEqual(30000);
  expect(e.text).toContain(request);
  expect(e.text).toContain(`${a}\n\n${b}`);
  const all = await flattened(e.text);
  for (const part of [request, a, b, result]) once(all, part);
});

test("[B] red a dirty prerequisite changes only the structural heading, preserving literal user text", async () => {
  for (const dirtyTurn of [true, false]) {
    const w = await handoffWorld();
    const literal = `Keep this example verbatim:\n${USER_SOURCE_HEADING}`;
    await userTurn(w.store, A, literal);
    if (dirtyTurn) markTainted(w.rt, A);
    await wait(w);
    const e = await release(w, "Found the data.", true);
    expect(turnReadOutside(w.rt, C)).toBe(true);
    expect(e.text).toContain(USER_REFERENCE_HEADING);
    once(e.text, literal);
    once(e.text, USER_SOURCE_HEADING);
    const { ref } = await startTask(w.rt, C, work);
    const task = w.store.task(C, ref) as Task;
    expect(task.startTainted).toBe(true);
    once(task.brief, literal);
  }
});

test("[B] red a cap-deferred card releases one updated message without replaying the addition", async () => {
  const w = await handoffWorld();
  const now = await capped(w, CARD);
  await requestTimers(w.rt, now);
  await reload(w);
  await requestTimers(w.rt, now + 91000);
  expect(sent(w)).toHaveLength(1);
  const e = receive(w, C);
  for (const part of [words, request, first]) once(e.text, part);
  expect(w.comments).toHaveLength(2);
});

test("[B] keep delayed delivery with a large prior reply and result preserves the short inline instruction", async () => {
  for (const size of [22000, 32000]) {
    const w = await handoffWorld();
    const prior = "p".repeat(29100);
    await w.store.append(A, { kind: "agent", text: prior });
    await userTurn(w.store, A, words);
    await wait(w);
    const result = "q".repeat(size);
    const e = await release(w, result);
    expect(e.text.length).toBeLessThanOrEqual(30000);
    expect(e.text).toContain(request);
    expect(e.text).toContain(words);
    const all = await flattened(e.text);
    for (const part of [request, words, result, prior]) once(all, part);
  }
});

test("[B] red the worker gets the prerequisite and previous reply through outer pointers only", async () => {
  for (const size of [22000, 32000]) {
    const w = await handoffWorld();
    const prior = "p".repeat(29100);
    await w.store.append(A, { kind: "agent", text: prior });
    await userTurn(w.store, A, words);
    await wait(w);
    const result = "q".repeat(size);
    await release(w, result);
    const { ref } = await startTask(w.rt, C, work);
    const whole = await flattened((w.store.task(C, ref) as Task).brief);
    for (const part of [request, words, result, prior]) once(whole, part);
  }
});

test("[B] keep a plain addition before release and a later held addition exactly once across reloads", async () => {
  const w = await handoffWorld();
  const now = await capped(w);
  await releaseAsks(w.rt, now);
  const e = receive(w, C);
  await w.store.patch(C, e.id, { held: true, delivery: "queued" });
  await reload(w);
  expect(await ask(w.rt, A, { agent: C, request: next })).toMatchObject({ state: "merged" });
  await reload(w);
  expect(sent(w)).toHaveLength(1);
  const text = (w.store.entry(C, e.id) as UserEntry).text;
  const { ref } = await startTask(w.rt, C, work);
  for (const body of [text, (w.store.task(C, ref) as Task).brief]) {
    for (const part of [words, request, first, next]) once(body, part);
    expect(body.indexOf(first)).toBeLessThan(body.indexOf(next));
  }
});

test("[B] keep a persisted installed delay without parts readable and deliver its result once", async () => {
  const w = await handoffWorld();
  await userTurn(w.store, A, words);
  await wait(w);
  const item = items(w)[1] as ExchangeItem;
  if (!item.deferred) throw new Error("Missing delay");
  const { until, dueSpan, send, after } = item.deferred;
  const oldText = [request, words].join("\n\n");
  item.sentText = oldText;
  item.deferred = { until, dueSpan, after, send: { ...(send as object), text: oldText } };
  const result = "Found the data.";
  const e = await release(w, result);
  for (const part of [request, words, result]) once(e.text, part);
});

test("[B] keep X2 a waiting card request keeps its assignment in the asker's own chat line", async () => {
  const w = await handoffWorld();
  w.rt.settings.agentAsksPerHour = 1;
  await userTurn(w.store, A, words);
  await ask(w.rt, A, { agent: B, request: "Use one slot." });
  expect(await ask(w.rt, A, { agent: C, request, card: CARD })).toMatchObject({
    state: "deferred",
  });
  const relay = w.store
    .view(A)
    .filter((e) => e.kind === "relay")
    .at(-1) as { text: string };
  expect(relay.text).toContain(request);
  expect(relay.text).toContain(words);
});

test("[B] keep X2b an after card request keeps its assignment in the asker's chat line before and after release", async () => {
  const w = await handoffWorld();
  await userTurn(w.store, A, words);
  await wait(w, CARD);
  const before = w.store
    .view(A)
    .filter((e) => e.kind === "relay" && e.dir === "out")
    .at(-1) as { text: string };
  expect(before.text).toContain(request);
  expect(before.text).toContain(words);
  await release(w, "Found the data.");
  const after = w.store
    .view(A)
    .filter((e) => e.kind === "relay" && e.dir === "out")
    .at(-1) as { text: string };
  expect(after.text).toBe(before.text);
});

test("[B] keep X1 the separate-part reason survives an addition to a waiting plain request", async () => {
  const w = await handoffWorld();
  w.rt.settings.agentAsksPerHour = 1;
  await userTurn(w.store, A, words);
  await ask(w.rt, A, { agent: B, request: "Use one slot." });
  expect(
    await ask(w.rt, A, { agent: C, request, separate: true, why: "It needs another access" }),
  ).toMatchObject({ state: "deferred" });
  expect(await ask(w.rt, A, { agent: C, request: first })).toMatchObject({ state: "merged" });
  await releaseAsks(w.rt, (items(w)[1]?.deferred?.until ?? 0) + 10);
  const e = receive(w, C);
  for (const part of [request, first, words]) once(e.text, part);
  expect(e.text).toContain("It needs another access");
});

test("[B] keep Z4 a waiting card above the desk limit has the card receipt and a readable file on the asker's line", async () => {
  for (const cap of [false, true]) {
    const w = await handoffWorld();
    await userTurn(w.store, A, words);
    await ask(w.rt, A, { agent: B, request: "Use one slot." });
    if (cap) w.rt.settings.agentAsksPerHour = 1;
    const huge = `BIG ${"g".repeat(30500)} END`;
    const after = cap ? undefined : items(w)[0]?.id;
    expect(await ask(w.rt, A, { agent: C, request: huge, card: CARD, after })).toMatchObject({
      state: "deferred",
    });
    const relay = w.store
      .view(A)
      .find((e) => e.kind === "relay" && e.dir === "out" && e.exchange === items(w)[1]?.id);
    if (relay?.kind !== "relay") throw new Error("Missing outgoing line");
    expect(relay.text.length).toBeLessThanOrEqual(30000);
    expect(relay.text).toContain(`Card ${CARD}, comment comment-1 (REQUEST)`);
    expect(relay.text).not.toContain(huge);
    const paths = [...relay.text.matchAll(/Full text \(\d+ characters\): ([^\n]+)/g)];
    expect(paths).toHaveLength(1);
    const body = await Bun.file(paths[0]?.[1] as string).text();
    once(body, huge);
    once(body, words);
    expect(sent(w)).toHaveLength(0);
    if (cap) await releaseAsks(w.rt, (items(w)[1]?.deferred?.until ?? 0) + 10);
    else await release(w, "Found the data.");
    expect(sent(w)).toHaveLength(1);
    const out = w.store.view(A).find((e) => e.id === relay.id);
    expect(out).toMatchObject({ text: relay.text });
    expect(w.comments).toHaveLength(1);
  }
});

test("[B] red Z6 a failed spill leaves one wait retryable, logs it and lets another delivery through", async () => {
  const w = await handoffWorld();
  const prior = `PRIOR ${"p".repeat(29900)}`;
  await w.store.append(A, { kind: "agent", text: prior });
  await userTurn(w.store, A, words);
  await ask(w.rt, A, { agent: B, request: "Use one slot." });
  w.rt.settings.agentAsksPerHour = 1;
  expect(await ask(w.rt, A, { agent: C, request })).toMatchObject({ state: "deferred" });
  const stalled = items(w)[1] as ExchangeItem;
  await userTurn(w.store, A, "A new request.");
  expect(await ask(w.rt, A, { agent: C, request: next })).toMatchObject({ state: "deferred" });
  const now = Math.max(...items(w).map((i) => i.deferred?.until ?? 0)) + 10;
  const warnings: string[] = [];
  const write = w.store.handoffText.bind(w.store);
  const warn = w.rt.bb.log.warn;
  w.rt.bb.log.warn = (m) => {
    warnings.push(String(m));
  };
  w.store.handoffText = async () => {
    throw new Error("ENOSPC");
  };
  try {
    await releaseAsks(w.rt, now);
  } finally {
    w.store.handoffText = write;
    w.rt.bb.log.warn = warn;
  }
  expect(warnings.some((m) => m.includes(stalled.id) && m.includes("ENOSPC"))).toBe(true);
  expect(stalled.deferred).toBeDefined();
  expect(stalled.pendingDelivery).toBeUndefined();
  expect(sent(w)).toHaveLength(1);
  expect(sent(w)[0]?.text).toContain(next);
  await reload(w);
  await requestTimers(w.rt, now + 91000);
  await requestTimers(w.rt, now + 182000);
  expect(sent(w)).toHaveLength(2);
  const all = await flattened(receive(w, C).text);
  for (const part of [request, words, prior]) once(all, part);
});

test("[B] red a simultaneous pair of edits to a waiting request reaches the receiver", async () => {
  for (const card of [undefined, CARD]) {
    const w = await handoffWorld();
    const now = await capped(w, card);
    const edits = ["Check the attachment.", "Keep the previous copy."];
    const results = await Promise.all(
      edits.map((text) => ask(w.rt, A, { agent: C, request: text, card })),
    );
    for (const result of results) expect(result).toMatchObject({ state: "merged" });
    await reload(w);
    await releaseAsks(w.rt, now);
    expect(sent(w)).toHaveLength(1);
    const text = receive(w, C).text;
    for (const part of [words, request, first, ...edits]) once(text, part);
  }
});

test("[B] red an A-format wait without parts appends its saved reply exactly once after upgrade", async () => {
  const w = await handoffWorld();
  const prior = "Previous reply.";
  await w.store.append(A, { kind: "agent", text: prior });
  await userTurn(w.store, A, words);
  await wait(w);
  const item = items(w)[1] as ExchangeItem;
  if (!item.deferred) throw new Error("Missing wait");
  const { until, dueSpan, after, send } = item.deferred;
  item.sentText = [request, words].join("\n\n");
  const legacy = {
    until,
    dueSpan,
    after,
    appendShown: true as const,
    send: { ...(send as object), text: item.sentText },
  };
  item.deferred = legacy;
  const result = "Found both.";
  const e = await release(w, result);
  for (const part of [request, words, prior, result]) once(e.text, part);
});

test("[B] red one unavailable owner does not stop another owner's due delivery", async () => {
  const w = await handoffWorld();
  w.rt.settings.agentAsksPerHour = 1;
  for (const [owner, peer, part] of [
    [A, B, first],
    [B, A, next],
  ] as const) {
    await userTurn(w.store, owner, words);
    await ask(w.rt, owner, { agent: peer, request: "Use one slot." });
    expect(await ask(w.rt, owner, { agent: C, request: part })).toMatchObject({
      state: "deferred",
    });
  }
  const now = Date.now() + 3601000;
  const run = w.store.run.bind(w.store);
  const warnings: string[] = [];
  const warn = w.rt.bb.log.warn;
  w.rt.bb.log.warn = (m) => {
    warnings.push(String(m));
  };
  w.store.run = async (slug, job) => {
    if (slug === A) throw new Error("owner unavailable");
    return run(slug, job);
  };
  try {
    await releaseAsks(w.rt, now);
  } finally {
    w.store.run = run;
    w.rt.bb.log.warn = warn;
  }
  expect(warnings.some((m) => m.includes(A) && m.includes("owner unavailable"))).toBe(true);
  expect(sent(w)).toHaveLength(1);
  expect(sent(w)[0]?.text).toContain(next);
  await releaseAsks(w.rt, now + 1000);
  expect(sent(w)).toHaveLength(2);
  expect(sent(w)[1]?.text).toContain(first);
});

test("[B] keep N3 a failed relay file write throws without queuing the waiting card request", async () => {
  const w = await handoffWorld();
  w.rt.settings.agentAsksPerHour = 1;
  await userTurn(w.store, A, words);
  await ask(w.rt, A, { agent: B, request: "Use one slot." });
  const write = w.store.handoffText.bind(w.store);
  w.store.handoffText = async () => {
    throw new Error("ENOSPC");
  };
  const big = `BIG ${"g".repeat(30500)}`;
  try {
    await expect(ask(w.rt, A, { agent: C, request: big, card: CARD })).rejects.toThrow("ENOSPC");
  } finally {
    w.store.handoffText = write;
  }
  expect(items(w)).toHaveLength(1);
  expect(w.store.view(A).filter((e) => e.kind === "relay" && e.peer === C)).toHaveLength(0);
});

test("[B] keep P3 retrying after a failed relay file delivers the waiting card request once with one chat line", async () => {
  const w = await handoffWorld();
  w.rt.settings.agentAsksPerHour = 1;
  await userTurn(w.store, A, words);
  await ask(w.rt, A, { agent: B, request: "Use one slot." });
  const write = w.store.handoffText.bind(w.store);
  w.store.handoffText = async () => {
    throw new Error("ENOSPC");
  };
  const big = `BIG ${"g".repeat(30500)}`;
  const go = () => ask(w.rt, A, { agent: C, request: big, card: CARD });
  try {
    await expect(go()).rejects.toThrow("ENOSPC");
  } finally {
    w.store.handoffText = write;
  }
  expect(await go()).toMatchObject({ state: "deferred" });
  expect(items(w)).toHaveLength(2);
  const until = items(w)[1]?.deferred?.until;
  if (!until) throw new Error("Missing deferral");
  await requestTimers(w.rt, until + 10);
  expect(sent(w)).toHaveLength(1);
  const all = await flattened(receive(w, C).text);
  once(all, big);
  expect(
    w.store.view(A).filter((e) => e.kind === "relay" && e.dir === "out" && e.peer === C),
  ).toHaveLength(1);
});
