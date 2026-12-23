// AGT-636: the desk's line about an approval card gets the card's outcome, and a
// dispatch "result" that only says «null» is no message. Synthetic data only.

import { expect, test } from "bun:test";
import { z } from "zod";
import { fakeRuntime, startTurn, tick, userTurn, waitFor } from "./fakes.ts";
import { answerQuestion } from "./questionRoute.ts";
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
  const rows: Array<Record<string, unknown>> = [];
  const cards = new Map<string, Record<string, unknown>>();
  let sent = 0;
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
      get: async (a: { interactionId: string }) => cards.get(a.interactionId),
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
  return { rt, store, root, work, ask, says, ends, notes };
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

test("a card the desk decides in its own turn: its line is settled as it is written", async () => {
  const w = await world();
  await w.ask(w.work("t_aaaaaa"), "int_1");
  const id = w.store.require("s").exchanges.questions?.[0]?.id as string;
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
