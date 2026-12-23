// AGT-636: the desk's line about an approval card gets the card's outcome, and a
// dispatch "result" that only says «null» is no message. Synthetic data only.

import { expect, test } from "bun:test";
import { z } from "zod";
import { setReturnScheduler } from "./exchange.ts";
import { fakeRuntime, startTurn, tick, userTurn, waitFor } from "./fakes.ts";
import { summarize } from "./ops.ts";
import { answerQuestion, heldQuestionLines } from "./questionRoute.ts";
import { confirmedResult, saysNothing } from "./saysNothing.ts";
import { buildFrontDeskInput } from "./stateblock.ts";
import { newAgentJson, Store } from "./store.ts";
import type { AgentEntry, Task } from "./types.ts";

const NOTHING = ["", "  ", "null", "NULL", '"null"', "`None`", "«nil»", "undefined", "N/A", "-"];

test("a word that only says «nothing» is no result; a sentence with it is one", () => {
  for (const v of NOTHING) {
    expect([v, saysNothing(v)]).toEqual([v, true]);
    expect([v, confirmedResult.parse(v)]).toEqual([v, null]);
  }
  expect(confirmedResult.parse(undefined)).toBeNull();
  expect(confirmedResult.parse(null)).toBeNull();
  expect(confirmedResult.parse(" None of the three files is signed. ")).toBe(
    "None of the three files is signed.",
  );
  // The model still sees a plain string-or-null field.
  for (const io of ["input", "output"] as const)
    expect(JSON.stringify(z.toJSONSchema(z.object({ confirmedResult }), { io }))).toContain(
      '"type":"null"',
    );
});

async function world() {
  // Another file of the same process may have turned returns off.
  setReturnScheduler((run) => void setTimeout(run, 0));
  const rows: Array<Record<string, unknown>> = [];
  const cards = new Map<string, Record<string, unknown>>();
  let sent = 0;
  const read = { error: null as Error | null };
  const { rt, store, root } = await fakeRuntime({
    get: async (a: Record<string, unknown>) => ({
      id: a.threadId,
      environmentId: null,
      status: "idle",
      queuedMessageCount: 0,
    }),
    send: async () => ({ delivery: "sent", messageSequence: ++sent }),
    events: {
      list: async (a: Record<string, unknown>) =>
        a.threadId === "thr_fd" ? rows.filter((r) => Number(r.seq) > Number(a.afterSeq ?? 0)) : [],
    },
    interactions: {
      list: async () => [...cards.values()],
      get: async (a: { interactionId: string; threadId: string }) => {
        if (read.error) throw read.error;
        const card = cards.get(a.interactionId);
        if (card?.threadId !== a.threadId)
          throw Object.assign(new Error("not found"), { status: 404 });
        return card;
      },
      resolve: async (a: { interactionId: string; resolution: object }) => {
        const card = cards.get(a.interactionId);
        Object.assign(card ?? {}, { status: "resolved", resolution: a.resolution });
        return {};
      },
    },
    queuedMessages: { list: async () => [], delete: async () => ({}) },
  });
  const work = (ref: string, over: object = {}, slug = "s") => {
    const t = {
      ref,
      revision: 1,
      title: `Work ${ref}`,
      kind: "code",
      state: "running",
      threadId: `thr_${ref}`,
      eventCursor: 0,
      wake: false,
      brief: "b",
      model: "m",
      modelLabel: "M",
      provider: "claude-code",
      reasoning: null,
      authorised: [],
      needsYou: null,
      result: null,
      createdAt: new Date().toISOString(),
      ...over,
    } as unknown as Task;
    store.require(slug).tasks.tasks.push(t);
    rt.roles.set(`thr_${ref}`, { slug, role: "worker", ref });
    return t;
  };
  const ask = async (t: Task, id: string, slug = "s") => {
    const card = {
      id,
      threadId: t.threadId,
      status: "pending",
      origin: { kind: "provider" },
      payload: {
        kind: "approval",
        availableDecisions: ["allow_once", "deny"],
        reason: null,
        subject: { kind: "command", command: "bun run build", cwd: null, itemId: id, actions: [] },
      },
    };
    cards.set(id, card);
    rt.onInteractionPending({ id: t.threadId } as never, card as never);
    await store.run(slug, async () => undefined);
  };
  let turns = 0;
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
      { seq: s + 3, type: "item/completed", scope, data: { item: { type: "agentMessage", text } } },
      { seq: s + 4, type: "turn/completed", scope, data: { status: "completed" } },
    );
    (rt as unknown as { awaiting: Map<string, number> }).awaiting.clear();
    await rt.processThread("s", "thr_fd");
    await tick();
    await store.run("s", async () => undefined);
  };
  const ends = async (id: string, end: object, slug = "s") => {
    Object.assign(cards.get(id) ?? {}, end);
    await store.run(slug, () => rt.checkInteractions(slug));
  };
  const notes = () => store.view("s").filter((e): e is AgentEntry => e.kind === "agent");
  return { rt, store, root, cards, read, work, ask, says, ends, notes };
}

const ALLOWED = { status: "resolved", resolution: { decision: "allow_once" } };

test("the desk's line about a card is settled with it, once, however it ends", async () => {
  for (const [end, outcome] of [
    [ALLOWED, "done"],
    [{ status: "resolved", resolution: { decision: "deny" } }, "declined"],
    [{ status: "interrupted", statusReason: "timeout" }, "expired"],
    [{ status: "interrupted", statusReason: "thread-stopped" }, "cancelled"],
  ] as const) {
    const w = await world();
    const t = w.work("t_aaaaaa");
    await w.ask(t, "int_1");
    await w.says("The work waits on a card here in the chat.");
    expect(w.notes()).toMatchObject([{ aboutCard: ["int_1"] }]);
    expect(w.notes()[0]?.cardOutcome).toBeUndefined();
    await w.ends("int_1", end);
    expect(w.notes()).toMatchObject([
      { cardOutcome: outcome, cardSettledAt: expect.stringMatching(/^\d{4}-.*Z$/) },
    ]);
    const lines = w.store.require("s").chat.length;
    await w.rt.settleCards("s");
    expect(w.store.require("s").chat).toHaveLength(lines);
    // Another start of the plugin reads the same from the file and adds nothing.
    const fresh = new Store(w.root);
    await fresh.loadAll();
    expect(fresh.view("s").find((e) => e.kind === "agent")).toEqual(w.notes()[0] as AgentEntry);
  }
});

test("a line that names two cards is settled by the last of them", async () => {
  const w = await world();
  await w.ask(w.work("t_aaaaaa"), "int_1");
  await w.says("One card waits.");
  await w.ask(w.work("t_bbbbbb"), "int_2");
  await w.says("Two cards wait.");
  expect(w.notes().map((e) => e.aboutCard)).toEqual([["int_1"], ["int_1", "int_2"]]);
  await w.ends("int_1", ALLOWED);
  expect(w.notes().map((e) => e.cardOutcome)).toEqual(["done", undefined]);
  await tick(2);
  await w.ends("int_2", { status: "interrupted", statusReason: "timeout" });
  expect(w.notes().map((e) => e.cardOutcome)).toEqual(["done", "expired"]);
});

test("a reply in a wake that also carries something else is about no card", async () => {
  const question = { type: "question", viaAgent: true, text: "Which date?", interactionId: null };
  const other: Array<(w: Awaited<ReturnType<typeof world>>) => unknown> = [
    (w) => w.work("t_bbbbbb", { state: "needs_you", needsYou: { ...question } }),
    // A question card an earlier turn already told of: it still waits on the user.
    async (w) => {
      const needsYou = { type: "native-question", text: question.text, interactionId: "int_0" };
      const t = w.work("t_bbbbbb", { state: "needs_you", needsYou });
      const e = await w.rt.taskEntry("s", t, "needs_you", "b:asks", {
        text: question.text,
        needsType: "native-question",
        cardId: "int_0",
      });
      w.store.require("s").agent.stateCursor = e?.id ?? null;
    },
    ...(["result", "failed"] as const).map((event) => (w: Awaited<ReturnType<typeof world>>) => {
      const t = w.work("t_bbbbbb", { state: "done" });
      return w.rt.taskEntry("s", t, event, `b:${event}`, { text: "Two pages are missing." });
    }),
    (w) =>
      w.store.append("s", {
        kind: "user",
        text: "And the invoice?",
        clientKey: "ck_0000000000000001",
        sender: { kind: "user" },
        replyTo: null,
        attachments: [],
        delivery: "queued",
        held: true,
      } as never),
  ];
  for (const add of other) {
    const w = await world();
    await add(w);
    await w.ask(w.work("t_aaaaaa"), "int_1");
    await w.says("Which date do you want?");
    await w.ends("int_1", ALLOWED);
    expect(w.notes()).toHaveLength(1);
    expect(w.notes()[0]?.aboutCard).toBeUndefined();
    expect(w.notes()[0]?.cardOutcome).toBeUndefined();
    expect(summarize(w.rt, "s").lastLine).toBe("Which date do you want?");
  }
  // Once the question is answered, the next card alone is what its reply is about.
  const w = await world();
  const asking = w.work("t_bbbbbb", { state: "needs_you", needsYou: { ...question } });
  await w.ask(w.work("t_aaaaaa"), "int_1");
  await w.says("Which date do you want?");
  await w.ends("int_1", ALLOWED);
  Object.assign(asking, { state: "running", needsYou: null });
  await w.ask(w.work("t_cccccc"), "int_2");
  await w.says("A card waits here.");
  expect(w.notes().map((e) => e.aboutCard)).toEqual([undefined, ["int_2"]]);
});

test("a card is read in the thread that raised it; only a card surely gone is closed", async () => {
  const w = await world();
  const t = w.work("t_aaaaaa");
  await w.ask(t, "int_1");
  await w.says("A card waits here.");
  // Another thread does the work now, and the first read of the old one fails.
  Object.assign(t, { threadId: "thr_new", state: "running", needsYou: null });
  w.read.error = new Error("network");
  await w.ends("int_1", ALLOWED);
  w.read.error = Object.assign(new Error("busy"), { status: 503 });
  await w.rt.settleCards("s");
  expect(w.notes()[0]?.cardOutcome).toBeUndefined();
  w.read.error = null;
  await w.rt.settleCards("s");
  expect(w.notes()).toMatchObject([{ cardOutcome: "done" }]);
  // Neither thread has the next card any more.
  await w.ask(w.work("t_bbbbbb"), "int_2");
  await w.says("Another card waits here.");
  Object.assign(w.store.require("s").tasks.tasks[1] ?? {}, { state: "running", needsYou: null });
  w.cards.delete("int_2");
  await w.rt.settleCards("s");
  expect(w.notes()[1]).toMatchObject({ aboutCard: ["int_2"], cardOutcome: "closed" });
  // Closed or forgotten work: one failed read settles nothing, the next good one does, once.
  for (const forgotten of [false, true]) {
    const c = await world();
    const done = c.work("t_aaaaaa");
    await c.ask(done, "int_3");
    await c.says("A card waits here.");
    Object.assign(done, { state: "closed", needsYou: null });
    if (forgotten) c.store.require("s").tasks.tasks = [];
    c.read.error = Object.assign(new Error("busy"), { status: 503 });
    await c.ends("int_3", ALLOWED);
    expect(c.notes()[0]?.cardOutcome).toBeUndefined();
    c.read.error = null;
    const lines = c.store.require("s").chat.length;
    for (let i = 0; i < 2; i++) await c.rt.settleCards("s");
    expect(c.notes()).toMatchObject([{ cardOutcome: "done" }]);
    // One patch on the card's line and one on the notice.
    expect(c.store.require("s").chat).toHaveLength(lines + 2);
  }
});

test("a card the desk decides in its own turn: its line is settled as it is written", async () => {
  const w = await world();
  await w.ask(w.work("t_aaaaaa"), "int_1");
  const id = w.store.require("s").exchanges.questions?.[0]?.id as string;
  // What it is told it may decide is what the check of commands lets it (lib/bans.ts).
  const told = heldQuestionLines(w.rt, "s").join("\n");
  expect(told).toContain("files in temporary folders and in the work's own folder;");
  expect(told).toContain("A step about money, messages to people or privacy is the user's:");
  expect(told).toContain("Deleting anything else inside the user's folders is the user's too");
  await answerQuestion(w.rt, "s", { id, decision: "deny", answer: "not now" });
  await w.says("I declined that step.");
  expect(w.notes()).toMatchObject([{ aboutCard: ["int_1"], cardOutcome: "declined" }]);
  // The next reply, in the user's own turn, is about no card.
  await userTurn(w.store);
  await w.says("Anything else?");
  expect(w.notes()[1]?.aboutCard).toBeUndefined();
});

test("a card of work another agent does: the asker's line is settled from that agent's chat", async () => {
  const w = await world();
  await w.store.create(newAgentJson({ slug: "builder", name: "Builder" }), "");
  const exchange = { id: "x_1", asker: "s", depth: 1, chain: ["s", "builder"], origin: "user" };
  const t = w.work("t_cccccc", { exchange }, "builder");
  await w.ask(t, "int_9", "builder");
  const asked = () =>
    w.store.view("s").find((e) => e.kind === "user" && e.sender.kind === "agent")?.id;
  await waitFor(() => !!asked());
  startTurn(w.store.require("s").agent.frontDesk, asked() as string);
  await w.says("Builder waits on a card.");
  expect(w.notes()).toMatchObject([{ aboutCard: ["int_9"] }]);
  await w.ends("int_9", ALLOWED, "builder");
  expect(w.notes()).toMatchObject([{ cardOutcome: "done" }]);
  // Its next card comes together with a result of the asker's own work.
  const own = w.work("t_dddddd", { state: "done" });
  await w.rt.taskEntry("s", own, "result", "d:result", { text: "Two pages are missing." });
  const first = asked();
  startTurn(w.store.require("s").agent.frontDesk, null);
  await w.ask(w.work("t_eeeeee", { exchange }, "builder"), "int_10", "builder");
  const next = () =>
    w.store.view("s").find((e) => e.kind === "user" && e.sender.kind === "agent" && e.id !== first)
      ?.id;
  await waitFor(() => !!next());
  await w.store.run("s", async () => undefined);
  startTurn(w.store.require("s").agent.frontDesk, next() as string);
  await w.says("Two pages are missing.");
  expect(w.notes()[1]?.text).toBe("Two pages are missing.");
  expect(w.notes()[1]?.aboutCard).toBeUndefined();
});

test("a card that comes with another branch's result: the reply about the result stays", async () => {
  const w = await world();
  for (const slug of ["builder", "checker"])
    await w.store.create(newAgentJson({ slug, name: slug }), "");
  const root = await userTurn(w.store);
  startTurn(w.store.require("s").agent.frontDesk, null);
  w.store.require("s").agent.stateCursor = root;
  const at = new Date().toISOString();
  const item = (id: string, to: string, over: object) => ({
    id,
    asker: "s",
    to,
    text: "Check the pages.",
    depth: 1,
    chain: ["s", to],
    origin: "user",
    reportRoot: root,
    askedAt: at,
    due: Date.now() + 60_000,
    state: "open",
    ...over,
  });
  const reply = { kind: "result", from: "checker", title: "Pages", text: "Two pages are missing." };
  w.store
    .require("s")
    .exchanges.items.push(
      item("x_1", "builder", {}) as never,
      item("x_2", "checker", { replies: [{ ...reply, key: "x_2:result:1", at }] }) as never,
    );
  const exchange = { id: "x_1", asker: "s", depth: 1, chain: ["s", "builder"], origin: "user" };
  await w.ask(w.work("t_cccccc", { exchange }, "builder"), "int_1", "builder");
  const asked = () =>
    w.store.view("s").find((e) => e.kind === "user" && e.sender.kind === "agent")?.id;
  await waitFor(() => !!asked());
  await w.store.run("s", async () => undefined);
  startTurn(w.store.require("s").agent.frontDesk, asked() as string);
  await w.says("Two pages are missing.");
  await w.ends("int_1", ALLOWED, "builder");
  expect(w.notes()).toHaveLength(1);
  expect(w.notes()[0]).not.toHaveProperty("aboutCard");
  expect(w.notes()[0]).not.toHaveProperty("cardOutcome");
  expect(summarize(w.rt, "s").lastLine).toBe("Two pages are missing.");
});

test("the desk's own history marks a settled line, and only that one", async () => {
  const w = await world();
  await w.ask(w.work("t_aaaaaa"), "int_1");
  await w.says("The work waits on a card.");
  const history = () => {
    const agent = w.store.require("s").agent;
    return JSON.stringify(
      buildFrontDeskInput({
        agent: { ...agent, frontDesk: { ...agent.frontDesk, historySentForGeneration: -1 } },
        entries: w.store.view("s"),
        tasks: [],
        tailEntries: 20,
        now: Date.now(),
        sender: { kind: "user" },
        replyToRef: null,
        attachments: [],
        correlationKey: "k",
        wakeRef: null,
        userText: null,
      } as never),
    );
  };
  expect(history()).toContain("You: The work waits on a card.");
  expect(history()).not.toContain("settled since");
  await w.ends("int_1", ALLOWED);
  expect(history()).toContain(
    "You: The work waits on a card. (settled since: the approval card is done)",
  );
});

test("«null» as a confirmed result is not published, and stored ones are not shown", async () => {
  const w = await world();
  const turn = await userTurn(w.store);
  w.work("t_aaaaaa", { turn });
  for (const v of NOTHING) await w.rt.dispatched("s", "t_aaaaaa", v);
  expect(w.notes()).toEqual([]);
  await w.rt.dispatched("s", "t_aaaaaa", "The file has 3 pages.");
  expect(w.notes().map((e) => e.text)).toEqual(["The file has 3 pages."]);
  const old = { kind: "agent", audience: "user", text: "null" } as const;
  await w.store.append("s", { ...old, eventKey: `confirmed:${turn}:${turn}:old` });
  // Only that kind of record: the agent's own reply stays, whatever it says.
  await w.store.append("s", { ...old, eventKey: "thr_fd:turn9:agent" });
  expect(w.notes().map((e) => e.eventKey?.split(":")[0])).toEqual(["confirmed", "thr_fd"]);
  expect(w.store.require("s").chat.filter((e) => e.kind === "agent")).toHaveLength(3);
});
