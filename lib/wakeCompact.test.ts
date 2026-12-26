// AGT-448 (D-070): one question, one answer with content plus a compact result
// card. The card is one line only while the desk's wake reply carries it.

import { expect, test } from "bun:test";
import { fakeRuntime } from "./fakes.ts";
import type { MetricEvent } from "./metrics.ts";
import { chatList } from "./ops.ts";
import { WAKE_CARD_LINE } from "./stateblock.ts";
import type { TurnOutcome } from "./turns.ts";
import type { Task, TaskEntry } from "./types.ts";

type Outcome = (slug: string, task: Task, o: TurnOutcome) => Promise<void>;

const TABLE = [
  "| Item | Sum |",
  "|---|---|",
  "| Item A | 1 351,75 |",
  "| Item B | 220.10 |",
  "| Item C | 75.00 |",
].join("\n");

async function setup(opts: { busy?: boolean } = {}) {
  const rows: Array<Record<string, unknown>> = [];
  const sends: string[] = [];
  let busy = opts.busy ?? false;
  const { rt } = await fakeRuntime({
    get: async (a: Record<string, unknown>) => ({
      id: a.threadId,
      environmentId: null,
      status: a.threadId === "thr_fd" && busy ? "active" : "idle",
    }),
    storageLocation: async () => ({ storageRootPath: "/nowhere" }),
    send: async (a: Record<string, unknown>) => {
      const items = a.input as Array<{ text?: string }>;
      sends.push(items.map((i) => i.text ?? "").join("\n"));
      return { delivery: "sent", messageSequence: sends.length };
    },
    events: {
      list: async (a: Record<string, unknown>) =>
        a.threadId === "thr_fd" ? rows.filter((r) => Number(r.seq) > Number(a.afterSeq ?? 0)) : [],
    },
    interactions: { list: async () => [] },
    queuedMessages: { list: async () => [], delete: async () => ({}) },
  });
  rt.notify = async () => undefined;
  const metrics: MetricEvent[] = [];
  rt.metric = (_slug, ev) => {
    metrics.push(ev);
  };
  const task = (over: Partial<Task> = {}) => {
    const t = {
      ref: "t_test01",
      revision: 1,
      title: "Ledger totals",
      state: "running",
      threadId: "thr_t_test01",
      environmentId: "env_x",
      eventCursor: 0,
      wake: true,
      pick: null,
      brief: "Sum the ledger",
      kind: "scratch",
      createdAt: new Date().toISOString(),
      ...over,
    } as unknown as Task;
    rt.store.require("s").tasks.tasks = [t];
    return t;
  };
  const onOutcome = (rt as unknown as { onWorkerOutcome: Outcome }).onWorkerOutcome.bind(rt);
  const result = (t: Task, text: string, status = "done", turnId = "u1") =>
    onOutcome("s", t, {
      turnId,
      status: "completed",
      text: `STATUS: ${status}\n${text}`,
      error: null,
      seq: 5,
    } as TurnOutcome);
  const deskTurn = async (id: string, text: string, status = "completed") => {
    const s = rows.length;
    rows.push(
      {
        seq: s + 1,
        type: "client/turn/requested",
        scope: { kind: "thread" },
        data: { originPluginId: "agents", target: { kind: "new-turn" }, input: [] },
      },
      { seq: s + 2, type: "turn/started", scope: { kind: "turn", turnId: id }, data: {} },
      {
        seq: s + 3,
        type: "item/completed",
        scope: { kind: "turn", turnId: id },
        data: { item: { type: "agentMessage", text } },
      },
      {
        seq: s + 4,
        type: "turn/completed",
        scope: { kind: "turn", turnId: id },
        data: { status, ...(status === "failed" ? { error: "provider error" } : {}) },
      },
    );
    await rt.processThread("s", "thr_fd");
  };
  const card = () =>
    rt.store.view("s").find((e): e is TaskEntry => e.kind === "task" && e.event !== "stopped");
  const agentReplies = () => rt.store.view("s").filter((e) => e.kind === "agent");
  return {
    rt,
    sends,
    metrics,
    task,
    result,
    deskTurn,
    card,
    agentReplies,
    setBusy: (b: boolean) => {
      busy = b;
      if (!b) (rt as unknown as { awaiting: Map<string, number> }).awaiting.clear();
    },
  };
}

test("a substantive wake reply folds the card to one line; the wake line says so", async () => {
  const a = await setup();
  const t = a.task();
  await a.result(t, `Totals for the ledger.\n\n${TABLE}`);
  expect(a.card()?.compact).toBe("pending");
  expect(a.sends[0]).toContain(WAKE_CARD_LINE.pending);
  await a.deskTurn("w1", "Item A is the largest at 1 351,75; B and C are small. Next: I file it.");
  expect(a.card()?.compact).toBe("on");
  expect(t.resultCard?.compact).toBe("on");
  expect(a.agentReplies()).toHaveLength(1);
  expect(a.metrics).toContainEqual(
    expect.objectContaining({ kind: "wake-reply", compacted: true }),
  );
});

test("silent or a one-line reply leaves the card full; no wake sets nothing", async () => {
  const a = await setup();
  await a.result(a.task(), `Totals.\n\n${TABLE}`);
  await a.deskTurn("w1", "[[silent]]");
  expect(a.card()?.compact).toBeNull();

  const b = await setup();
  await b.result(
    b.task(),
    `Totals for the ledger, item by item.\n\n${TABLE}\n\n${"Notes. ".repeat(40)}`,
  );
  await b.deskTurn("w1", "Filed.");
  expect(b.card()?.compact).toBeNull();
  expect(b.agentReplies()).toHaveLength(1);

  const c = await setup();
  await c.result(c.task({ wake: false }), TABLE);
  expect(c.card()?.compact).toBeUndefined();
  expect(c.sends).toHaveLength(0);
});

test("a held wake shows the card in full; a late retelling is not published, a question is", async () => {
  const a = await setup({ busy: true });
  const t = a.task();
  await a.result(t, `Totals.\n\n${TABLE}`);
  expect(a.card()?.compact).toBeNull();
  expect(t.resultCard?.compact).toBe("full");
  a.setBusy(false);
  await a.rt.drainOutbox("s");
  expect(a.sends.at(-1)).toContain(WAKE_CARD_LINE.full);
  await a.deskTurn("w1", `Here are the totals:\n\n${TABLE}`);
  expect(a.agentReplies()).toHaveLength(0);
  expect(a.card()?.compact).toBeNull();
  expect(a.metrics).toContainEqual(
    expect.objectContaining({ kind: "dup-wake", rows: 3, rowsCovered: 3 }),
  );

  const b = await setup({ busy: true });
  await b.result(b.task(), `Totals.\n\n${TABLE}`);
  b.setBusy(false);
  await b.rt.drainOutbox("s");
  await b.deskTurn("w1", `${TABLE}\n\nShall I file it under March?`);
  expect(b.agentReplies()).toHaveLength(1);

  // The same retelling after the turn started work is a step on: published.
  const c = await setup({ busy: true });
  await c.result(c.task(), `Totals.\n\n${TABLE}`);
  c.setBusy(false);
  await c.rt.drainOutbox("s");
  c.rt.noteStep("s");
  await c.deskTurn("w1", `Started the filing for:\n\n${TABLE}`);
  expect(c.agentReplies()).toHaveLength(1);
});

test("a failed result never folds; a restart shows a pending card in full", async () => {
  const a = await setup();
  await a.result(a.task(), "The ledger file is missing.", "failed");
  expect(a.card()?.event).toBe("failed");
  expect(a.card()?.compact).toBeUndefined();
  expect(a.sends[0] ?? "").not.toContain("compact line");

  const b = await setup();
  const t = b.task();
  await b.result(t, TABLE);
  expect(b.card()?.compact).toBe("pending");
  await b.rt.releasePendingCards();
  expect(b.card()?.compact).toBeNull();
  expect(t.resultCard?.compact).toBe("full");

  // A failed wake turn that nothing takes over: the card shows in full.
  const c = await setup();
  await c.result(c.task(), TABLE);
  await c.deskTurn("w1", "", "failed");
  expect(c.card()?.compact).toBeNull();
});

test("a linked wake is one public answer and both originals remain available", async () => {
  const a = await setup();
  const t = a.task({ answer: { root: "c_000001", revision: 1 } });
  await a.result(t, "First finding.");
  await a.deskTurn("w1", "The confirmed finding includes the final total.");
  const view = chatList(a.rt, { slug: "s", limit: 50 });
  expect(view.entries.filter((e) => e.kind === "agent" || e.kind === "task")).toHaveLength(1);
  expect(view.entries.find((e) => e.parts)?.parts?.map((p) => p.text)).toEqual([
    "First finding.",
    "The confirmed finding includes the final total.",
  ]);
});

test("AGT-556: a pending card the task moved past shows in full at once, with no reload", async () => {
  // A later revision wrote an entry before the wake settled the card.
  const a = await setup();
  const t = a.task();
  await a.result(t, TABLE);
  expect(a.card()?.compact).toBe("pending");
  t.revision = 2;
  await a.rt.taskEntry("s", t, "started", `${t.ref}:2:started`);
  expect(a.card()?.compact).toBeNull();
  expect(t.resultCard).toMatchObject({ revision: 1, compact: "full" });
  // A late wake reply cannot fold it again.
  await a.deskTurn("w1", "Item A is the largest at 1 351,75; B and C are small. Next: I file it.");
  expect(a.card()?.compact).toBeNull();

  // The next run's result takes the card; the first one is released, not left spinning.
  const b = await setup();
  const u = b.task();
  await b.result(u, TABLE);
  const first = b.card()?.id;
  u.state = "running";
  u.revision = 2;
  await b.result(u, `Corrected totals.\n\n${TABLE}`, "done", "u2");
  const cards = b.rt.store
    .view("s")
    .filter((e): e is TaskEntry => e.kind === "task" && e.event === "result");
  // The first wake has not ended, so the second is held and its card is full too.
  expect(cards.map((e) => e.compact)).toEqual([null, null]);
  expect(u.resultCard).toMatchObject({ entryId: cards[1]?.id, revision: 2, compact: "full" });
  expect(cards[0]?.id).toBe(first);

  // An entry of the same revision leaves the pending card alone.
  const c = await setup();
  const v = c.task();
  await c.result(v, TABLE);
  await c.rt.taskEntry("s", v, "stopped", `${v.ref}:1:stopped`);
  expect(c.card()?.compact).toBe("pending");
});

test("AGT-647: multi-card wake and mismatched about settle each pending card independently via carries", async () => {
  const a = await setup();
  const t1 = a.task({ ref: "t_one001", title: "Invoice batch" });
  const t2 = {
    ...t1,
    ref: "t_two002",
    title: "Payment check",
    threadId: "thr_t_two002",
  } as Task;
  a.rt.store.require("s").tasks.tasks = [t1, t2];

  // Both cards are pending in the same wake turn.
  await a.result(t1, `Invoices total 48 500 EUR due 28.12.\n\n${"Details. ".repeat(30)}`);
  // Simulate second card already pending before wake turn completes.
  const e2 = await a.rt.store.append("s", {
    kind: "task",
    task: t2.ref,
    thread: t2.threadId,
    event: "result",
    title: t2.title,
    model: "test",
    audience: "user",
    text: `Payment 1404 USDT confirmed on 25.12.\n\n${"Details. ".repeat(30)}`,
    compact: "pending",
    eventKey: `${t2.ref}:1:result`,
  });
  t2.resultCard = { entryId: e2!.id, revision: 1, compact: "pending" };
  // Record both cards on turnActs (as beginTurn does when both are pending at wake start).
  const acts = a.rt.turnActs.get("s")!;
  acts.cards = [
    { taskRef: t1.ref, revision: 1, entryId: t1.resultCard!.entryId },
    { taskRef: t2.ref, revision: 1, entryId: t2.resultCard!.entryId },
  ];

  // Reply carries t1's facts (22% length, about !== t2.ref) and does NOT carry t2's facts.
  await a.deskTurn("w1", "Invoices total 48 500 EUR, due 28.12.");
  const cards = a.rt.store
    .view("s")
    .filter((e): e is TaskEntry => e.kind === "task" && e.event === "result");
  expect(cards.find((e) => e.task === t1.ref)?.compact).toBe("on");
  expect(cards.find((e) => e.task === t2.ref)?.compact).toBeNull();
  expect(a.metrics).toContainEqual(
    expect.objectContaining({
      kind: "wake-reply",
      compacted: true,
      carries: true,
      anchors: expect.any(Number),
      covered: expect.any(Number),
    }),
  );
  expect(a.metrics).toContainEqual(
    expect.objectContaining({
      kind: "wake-reply",
      compacted: false,
      carries: false,
    }),
  );
  // turnActs is cleared after turn completion.
  expect(a.rt.turnActs.has("s")).toBe(false);
});

test("AGT-647: already-full card never compacts retroactively and late wake gets English prompt line", async () => {
  const a = await setup({ busy: true });
  const t = a.task();
  await a.result(t, `Totals.\n\n${TABLE}`);
  expect(a.card()?.compact).toBeNull();
  expect(t.resultCard?.compact).toBe("full");
  a.setBusy(false);
  await a.rt.drainOutbox("s");
  expect(a.sends.at(-1)).toContain(
    "The worker's full report is already shown to the user. Reply only if you have something new to add or a question to ask; otherwise reply [[silent]].",
  );
  // Even a fact-carrying reply with a question never compacts an already-full card.
  await a.deskTurn("w1", "Item A is 1 351,75. Should we archive the March ledger?");
  expect(a.card()?.compact).toBeNull();
  expect(t.resultCard?.compact).toBe("full");
});
