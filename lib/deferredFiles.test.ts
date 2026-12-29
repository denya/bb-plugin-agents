import { afterEach, expect, test } from "bun:test";
import { textBlock } from "./assignment.ts";
import { cardIo, setCardIo } from "./cardComment.ts";
import { ask, releaseAsks, setReturnScheduler } from "./exchange.ts";
import { userTurn } from "./fakes.ts";
import { A, B, C, handoffWorld, receive } from "./handoffWorld.ts";
import { Store } from "./store.ts";

const original = cardIo();
afterEach(() => {
  setCardIo(original);
  setReturnScheduler((run) => setTimeout(run, 0));
});
const request = "Compare both versions.";
const words = "Keep the original order.";
const result = `First line.\n${"r".repeat(22000)}\nLast line.`;

async function checkFiles(text: string, parts: string[]) {
  expect(text.length).toBeLessThanOrEqual(30000);
  const files = [...text.matchAll(/Full text \(\d+ characters\): ([^\n]+)/g)];
  expect(files.length).toBeGreaterThan(0);
  const blocks = [text];
  for (const match of files) {
    const body = await Bun.file(match[1] as string).text();
    expect(body.includes("Full text (")).toBe(false);
    blocks.push(body);
  }
  for (const part of parts) expect(blocks.join("\n").split(part).length).toBe(2);
}

async function release(size: number, legacy: boolean, addition?: string) {
  const w = await handoffWorld();
  const { rt, store } = w;
  const message = words + "v".repeat(size);
  await userTurn(store, A, message);
  await ask(rt, A, { agent: B, request: "Find the inputs." });
  const items = store.require(A).exchanges.items;
  const first = items[0];
  if (!first) throw new Error("Missing prerequisite");
  expect(await ask(rt, A, { agent: C, request, after: first.id })).toMatchObject({
    state: "deferred",
  });
  const item = items[1];
  if (!item?.deferred) throw new Error("Missing wait");
  if (legacy) {
    // Older builds saved the rendered message in both places, without parts.
    const { until, dueSpan, after, send, parts } = item.deferred;
    if (!parts?.words) throw new Error("Missing user message");
    const text = [parts.assignment, textBlock(parts.words.heading, parts.words.text), parts.source]
      .filter(Boolean)
      .join("\n\n");
    expect(text.length).toBeLessThanOrEqual(30000);
    expect(text.includes("Full text (")).toBe(false);
    item.sentText = text;
    item.deferred = { until, dueSpan, after, send: { ...(send as object), text } };
    delete item.userRecords;
    if (addition) item.updates = [{ at: new Date().toISOString(), text: addition }];
  }
  Object.assign(first, {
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
      },
    ],
  });
  await store.saveExchanges(A);
  const reopened = new Store(w.root);
  await reopened.loadAll();
  store.require(A).exchanges = reopened.require(A).exchanges;
  expect(!!store.require(A).exchanges.items[1]?.deferred?.parts).toBe(!legacy);
  await releaseAsks(rt);
  await releaseAsks(rt);
  expect(store.view(C).filter((e) => e.kind === "user")).toHaveLength(1);
  const { text } = receive(w, C);
  await checkFiles(text, [request, message, result, ...(addition ? [addition] : [])]);
  return text;
}

test("[S2] red a pre-parts wait delivers a large result without nesting after reload", async () => {
  await release(29200, true);
});

test("[S2] red a saved addition leaves one result even when its separate pointer would overflow", async () => {
  await release(29200, true, `Additional checks. ${"u".repeat(1500)}`);
});

test("[S2] keep a current wait keeps the large user message and assignment inline", async () => {
  const text = await release(29200, false);
  expect(text.includes(words + "v".repeat(29200))).toBe(true);
  expect(text).toContain(request);
});

test("[S2] keep a large held addition and an earlier reply need only outer files", async () => {
  const w = await handoffWorld();
  const { rt, store } = w;
  const prior = "p".repeat(31000);
  const addition = "z".repeat(30000);
  await store.append(A, { kind: "agent", text: prior });
  await userTurn(store, A, words);
  await ask(rt, A, { agent: B, request });
  const entry = receive(w);
  await store.patch(B, entry.id, { held: true, delivery: "queued" });
  expect(await ask(rt, A, { agent: B, request: addition })).toMatchObject({ state: "merged" });
  const held = store.entry(B, entry.id);
  if (held?.kind !== "user") throw new Error("Missing held request");
  expect(store.view(B).filter((e) => e.kind === "user")).toHaveLength(1);
  await checkFiles(held.text, [request, words, prior, addition]);
});
