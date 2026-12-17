// AGT-574 (the owner, 17.12): the agent's words about the user's own request are
// messages, at once, also while another agent still works on it; a shown reply is
// never rewritten. SPEC clean chat v3, acceptance 21–33. Synthetic data only.

import { expect, test } from "bun:test";
import { deskAudience, ownRequest } from "./audience.ts";
import { markCarried } from "./chatReturn.ts";
import { chatTier, feedPlan, oneLineResult } from "./chatTier.ts";
import { fakeRuntime, startTurn, userTurn } from "./fakes.ts";
import { chatList } from "./ops.ts";
import type { ExchangeItem, PublicEntry, Task, TaskEntry } from "./types.ts";
import { countsForUnread } from "./unread.ts";

async function setup() {
  const rows: Array<Record<string, unknown>> = [];
  const pushes: string[] = [];
  const { rt } = await fakeRuntime({
    get: async (a: Record<string, unknown>) => ({
      id: a.threadId,
      environmentId: null,
      status: "idle",
    }),
    send: async () => ({ delivery: "sent", messageSequence: 1 }),
    events: {
      list: async (a: Record<string, unknown>) =>
        a.threadId === "thr_fd" ? rows.filter((r) => Number(r.seq) > Number(a.afterSeq ?? 0)) : [],
    },
    interactions: { list: async () => [] },
    queuedMessages: { list: async () => [], delete: async () => ({}) },
  });
  rt.settings = { ...rt.settings, notifyResults: true, notifyNeedsYou: true };
  (rt as unknown as { sendPush: unknown }).sendPush = async (_s: string, _k: string, b: string) => {
    pushes.push(b);
    return true;
  };
  const record = rt.store.require("s");
  const root = await userTurn(rt.store);
  let turns = 0;
  /** The desk's turn ends with this text. */
  const says = async (text: string) => {
    const id = `turn${++turns}`;
    const s = rows.length;
    const scope = { kind: "turn", turnId: id };
    rows.push(
      {
        seq: s + 1,
        type: "client/turn/requested",
        scope: { kind: "thread" },
        data: { originPluginId: "agents", target: { kind: "new-turn" }, input: [] },
      },
      { seq: s + 2, type: "turn/started", scope, data: {} },
      {
        seq: s + 3,
        type: "item/completed",
        scope,
        data: { item: { type: "agentMessage", text } },
      },
      { seq: s + 4, type: "turn/completed", scope, data: { status: "completed" } },
    );
    await rt.processThread("s", "thr_fd");
  };
  /** The running turn asks another agent, as lib/exchange.ts records it. */
  const asks = async (to: string) => {
    const item = {
      id: `x_${to}`,
      to,
      depth: 1,
      chain: ["s", to],
      reportRoot: root,
      state: "sent",
      origin: "user",
      askedAt: new Date().toISOString(),
      text: "check",
      results: 0,
      wake: true,
    } as unknown as ExchangeItem;
    record.exchanges.items.push(item);
    await rt.append("s", {
      kind: "relay",
      dir: "out",
      peer: to,
      text: "check",
      title: null,
      exchange: item.id,
    });
    return item;
  };
  /** An answer comes back and its turn starts. */
  const returns = async (item: ExchangeItem, text: string, kind = "result") => {
    if (kind === "result") {
      item.state = "resolved";
      item.resolution = "done";
      item.replies = [
        { key: item.id, from: item.to, text, kind: "result", title: null, at: item.askedAt },
      ] as ExchangeItem["replies"];
    }
    const e = await rt.store.append("s", {
      kind: "user",
      text,
      sender: {
        kind: "agent",
        slug: item.to,
        exchange: { id: item.id, asker: "s", depth: 1, chain: item.chain, origin: "user" },
        returnOf: { kind, title: null },
      },
      replyTo: null,
    } as never);
    startTurn(record.agent.frontDesk, (e as unknown as PublicEntry).id);
  };
  const replies = () => rt.store.view("s").filter((e) => e.kind === "agent");
  return { rt, record, root, pushes, says, asks, returns, replies };
}

const row = (id: string) => ({ kind: "row" as const, id });

test("acceptance 21, 22, 30, 32a, 33: every turn's reply is its own message, at once", async () => {
  const a = await setup();
  const design = await a.asks("design");
  // The line about the hand-off is a message while the other agent works.
  await a.says("Passed to Design: they check the layout.");
  expect(a.replies()).toMatchObject([
    { audience: "user", reportRoot: a.root, text: "Passed to Design: they check the layout." },
  ]);
  // Design returns; the agent passes it on to a third one and tells the user.
  await a.returns(design, "The layout is fine.");
  const build = await a.asks("build");
  a.rt.noteStep("s");
  await a.says("Design approved the layout. Build is making it now.");
  await a.returns(build, "Built and checked.");
  await a.says("It is built.");
  expect(a.replies().map((e) => ("text" in e ? e.text : ""))).toEqual([
    "Passed to Design: they check the layout.",
    "Design approved the layout. Build is making it now.",
    "It is built.",
  ]);
  expect(a.replies().every((e) => e.audience === "user" && countsForUnread(e))).toBe(true);
  // Nothing rewrote a shown reply.
  expect(a.record.chat.filter((e) => e.kind === "patch" && "text" in e.set)).toEqual([]);
  // Each return stands with the reply that came to it, once.
  const details = a.replies().map((e) => (e.kind === "agent" ? (e.details ?? "") : ""));
  expect(details.map((d) => d.includes("The layout is fine."))).toEqual([false, true, false]);
  expect(details.map((d) => d.includes("Built and checked."))).toEqual([false, false, true]);
  // The quick line is read in the chat; the closing answer is pushed.
  expect(a.pushes).toEqual(["It is built."]);
  // On the page: message, request line, reply, … every reply in the conversation.
  const page = chatList(a.rt, { slug: "s", limit: 50 }).entries;
  const rows = feedPlan(page, { tasks: new Map() });
  for (const r of a.replies()) expect(rows).toContainEqual(row(r.id));
});

test("the first answer and the closing one push; those between do not", async () => {
  const a = await setup();
  const items = [await a.asks("one"), await a.asks("two"), await a.asks("three")];
  for (const [i, item] of items.entries()) {
    await a.returns(item, `Finding ${i + 1} of the check.`);
    await a.says(`Answer ${i + 1}.`);
  }
  expect(a.replies()).toHaveLength(3);
  expect(a.pushes).toEqual(["Answer 1.", "Answer 3."]);
});

test("acceptance 31: the same words again publish nothing new", async () => {
  const a = await setup();
  const [one, two] = [await a.asks("one"), await a.asks("two")];
  await a.returns(one, "First.");
  await a.says("All is fine.");
  await a.returns(two, "Second.");
  await a.says("All is fine.");
  expect(a.replies()).toHaveLength(1);
  expect(a.replies()[0]).toMatchObject({ details: expect.stringContaining("Second.") });
});

test("acceptance 23, 24: a question's turn speaks to the user, an answer to an agent does not", async () => {
  const a = await setup();
  const one = await a.asks("one");
  await a.returns(one, "Which colour?", "question");
  await a.says("I told them to take blue.");
  expect(a.replies()).toMatchObject([{ audience: "user" }]);
  // Another agent's request: its answer stays between the agents.
  const ask = (await a.rt.store.append("s", {
    kind: "user",
    text: "check",
    sender: {
      kind: "agent",
      slug: "peer",
      exchange: { id: "x_in", asker: "peer", depth: 1, chain: ["peer", "s"], origin: "user" },
    },
    replyTo: null,
  } as never)) as unknown as PublicEntry;
  expect(deskAudience(a.record, "s", ask.id, false).audience).toBe("internal");
});

test("acceptance 32: a silent hand-off leaves the plugin's own line in the conversation", async () => {
  const a = await setup();
  await a.asks("design");
  await a.says("[[silent]]");
  const relay = a.rt.store.view("s").find((e) => e.kind === "relay") as PublicEntry;
  expect(relay).toMatchObject({ handOff: true });
  expect(chatTier(relay)).toBe("talk");
  expect(countsForUnread(relay)).toBe(false);
  // With a line from the agent it stays in the block.
  const b = await setup();
  await b.asks("design");
  await b.says("Passed to Design.");
  expect(chatTier(b.rt.store.view("s").find((e) => e.kind === "relay") as PublicEntry)).toBe(
    "activity",
  );
});

test("acceptance 26, 27: an old note about the user's request shows; its unread count does not grow", async () => {
  const a = await setup();
  const note = (over: Record<string, unknown>) =>
    a.rt.append("s", { kind: "agent", text: "A reply.", audience: "internal", ...over } as never);
  await note({ reportRoot: a.root });
  await note({ reportRoot: a.root, answers: "peer" });
  await note({ reportRoot: "c_999999" });
  await note({});
  const seen = a.replies();
  expect(seen.map((e) => chatTier(e))).toEqual(["talk", "activity", "activity", "activity"]);
  expect(seen.some(countsForUnread)).toBe(false);
  expect(a.record.chat.some((e) => "ownNote" in e)).toBe(false);
});

test("work started on the result of earlier work leads back to the user's message", () => {
  const tasks = [
    { ref: "t_aaaaaa", turn: "c_000001" },
    { ref: "t_bbbbbb", turn: "wake:t_aaaaaa:1" },
    { ref: "t_rrrrrr", turn: "c_000001", routine: { id: "rt_1" } },
    { ref: "t_cccccc", turn: "wake:t_cccccc:1" },
  ] as unknown as Task[];
  const own = (root: string) => ownRequest(root, tasks, (id) => id === "c_000001");
  expect(own("wake:t_bbbbbb:1")).toBe(true);
  expect(own("wake:t_rrrrrr:1")).toBe(false);
  expect(own("wake:t_cccccc:1")).toBe(false);
  expect(own("t_bbbbbb")).toBe(false);
});

test("acceptance 28, 29: a folded result shows in full unless a visible reply stands below it", () => {
  const at = "2026-12-17T10:00:00.000Z";
  const card = {
    id: "c_000002",
    ts: at,
    kind: "task",
    event: "result",
    task: "t_aaaaaa",
    audience: "user",
    compact: "on",
    text: "Total: 42.",
  } as unknown as PublicEntry;
  const reply = (over: Record<string, unknown>) =>
    ({ id: "c_000004", ts: at, kind: "agent", text: "It is 42.", ...over }) as PublicEntry;
  const user = { id: "c_000003", ts: at, kind: "user", sender: { kind: "user" } } as PublicEntry;
  const folded = (...after: PublicEntry[]) =>
    oneLineResult(markCarried([card, ...after], [])[0] as TaskEntry);
  expect(folded(reply({ audience: "user" }))).toBe(true);
  expect(folded(reply({ audience: "internal" }))).toBe(false);
  expect(folded()).toBe(false);
  expect(folded(user, reply({ audience: "user" }))).toBe(false);
  // The user wrote on while the agent was answering about this very work.
  expect(folded(user, reply({ audience: "user", about: "t_aaaaaa" }))).toBe(true);
});

test("CEO's decision 3: a silent start of the agent's own worker is one line in the conversation", async () => {
  const at = "2026-12-17T10:00:00.000Z";
  const line = (n: number, event: string, task = "t_aaaaaa") =>
    ({ id: `c_00000${n}`, ts: at, kind: "task", event, task, title: "Ledger" }) as PublicEntry;
  const user = (over: object) =>
    ({ id: "c_000001", ts: at, kind: "user", sender: { kind: "user" }, ...over }) as PublicEntry;
  const talk = (entries: PublicEntry[]) =>
    feedPlan(markCarried(entries, []), { tasks: new Map() }).map((p) =>
      p.kind === "row" ? p.id : p,
    );
  const asked = user({ handedTo: ["t_aaaaaa"] });
  expect(talk([asked, line(2, "started"), line(3, "started", "t_bbbbbb")])).toEqual([
    "c_000001",
    "c_000002",
  ]);
  // Queued first: one line, the newest of that start; it stays once the result is in.
  expect(talk([asked, line(2, "queued"), line(3, "started"), line(4, "result")])).toEqual([
    "c_000001",
    "c_000003",
    "c_000004",
  ]);
  // The agent said so itself: no second line.
  expect(talk([user({}), line(2, "started")])).toEqual(["c_000001"]);

  const a = await setup();
  a.record.tasks.tasks.push({
    ref: "t_aaaaaa",
    revision: 1,
    title: "Ledger",
    state: "running",
    turn: a.root,
  } as unknown as Task);
  await a.rt.dispatched("s", "t_aaaaaa", null);
  await a.says("[[silent]]");
  expect(a.rt.store.entry("s", a.root)).toMatchObject({ handedTo: ["t_aaaaaa"] });
});
