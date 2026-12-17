// AGT-577 (D-145): the plugin names the work that goes on for the same message of the user.
import { afterEach, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cardIo, setCardIo } from "./cardComment.ts";
import { ask, quotesUser } from "./exchange.ts";
import { userTurn } from "./fakes.ts";
import { A, B, C, CARD, handoffWorld, receive, work } from "./handoffWorld.ts";
import { LEDGER_HEADING, ledgerLines } from "./ledger.ts";
import { type MetricEvent, metric, readStats, statsText } from "./metrics.ts";
import { newAgentJson, Store } from "./store.ts";
import { startTask } from "./tasks.ts";
import type { Task } from "./types.ts";

const originalIo = cardIo();
afterEach(() => setCardIo(originalIo));

type World = Awaited<ReturnType<typeof handoffWorld>>;
const setState = ({ store }: World, slug: string, ref: string, state: Task["state"]) =>
  Object.assign(store.task(slug, ref) as Task, { state, startedAt: new Date().toISOString() });

/** A's message; B works on the card for A's request; C has its own request on that card. */
async function chain(state: Task["state"] = "running", card = CARD) {
  const w = await handoffWorld();
  const events: MetricEvent[] = [];
  w.rt.metric = (_slug, e) => void events.push(e);
  await userTurn(w.store, A, "Fix items 1 and 2.");
  await ask(w.rt, A, { agent: B, card: CARD, request: "Item 1." });
  await ask(w.rt, A, { agent: C, card, request: "Item 2." });
  receive(w, B);
  const first = await startTask(w.rt, B, { ...work, title: "Spec of item 1" });
  setState(w, B, first.ref, state);
  receive(w, C);
  return { ...w, events, ref: first.ref };
}

test("a start on a card where another agent works for the same message is refused once, with the ways out", async () => {
  const w = await chain();
  const start = (more: object = {}) => startTask(w.rt, C, { ...work, title: "Other", ...more });
  const error = await start().catch((e: Error) => e.message);
  expect(error).toContain(
    `Refused: «SANDBOX B» already works on ${CARD} for the same user message: «Spec of item 1», running.`,
  );
  expect(error).toContain("tell «SANDBOX A» in your answer that «SANDBOX B» already does it");
  // This turn may not change that work, so the refusal does not offer it.
  expect(error).not.toContain("agents_task_tell");
  // Another way to call it separate needs the reason too.
  for (const apart of [{ separate: true }, { strictModel: true }])
    await expect(start(apart)).rejects.toThrow("say in `why`, in one line");
  const out = await start({ strictModel: true, why: "Item 2 is its own part." });
  expect(w.store.task(C, out.ref)?.overlap).toBe(true);
  expect(out.note).toContain("Also on this message: «SANDBOX B» · «Spec of item 1» · running");
  const brief = w.store.task(C, out.ref)?.brief ?? "";
  expect(brief).toContain(
    `${LEDGER_HEADING}\n- «SANDBOX B» · «Spec of item 1» · running · ${CARD} · asked by «SANDBOX A»`,
  );
  expect(w.events.filter((e) => e.kind === "refusal")).toEqual(
    Array(3).fill({ kind: "refusal", check: "ledger", reason: "card" }),
  );
});

test("one agent: refused in a later turn for the same message, never inside one turn", async () => {
  const w = await handoffWorld();
  await userTurn(w.store, A, "Fix it.");
  const refs: string[] = [];
  for (const title of ["Seat one", "Seat two", "Seat three"])
    refs.push((await startTask(w.rt, A, { ...work, title, brief: title, card: CARD })).ref);
  expect(new Set(refs).size).toBe(3);
  for (const ref of refs) setState(w, A, ref, "running");
  setState(w, A, refs[2] as string, "done");
  w.store.require(A).agent.frontDesk.turnEntryId = `wake:${refs[2]}:1`;
  const again = startTask(w.rt, A, { ...work, title: "Next", brief: "Next.", card: CARD });
  await expect(again).rejects.toThrow(/agents_task_tell \(ref "t_/);
});

test("no refusal: no card, another card, another message, finished work, a turn with no message", async () => {
  const cases: [string, Promise<World>, object][] = [
    ["review", chain("review"), {}],
    ["another card", chain("running", "EX-2"), {}],
  ];
  for (const [title, w, more] of cases)
    expect(await startTask((await w).rt, C, { ...work, title, ...more })).toHaveProperty("ref");
  const w = await chain();
  await userTurn(w.store, C, "Something of my own.");
  expect(await startTask(w.rt, C, { ...work, title: "Own", card: CARD })).toHaveProperty("ref");
  const cli = await userTurn(w.store, C, "From a command.");
  await w.store.patch(C, cli, { sender: { kind: "cli" } });
  const bare = await startTask(w.rt, C, { ...work, title: "No root", brief: "Do.", card: CARD });
  expect(w.store.task(C, bare.ref)?.brief).not.toContain(LEDGER_HEADING);
  // One message, three works of one agent without a card.
  await userTurn(w.store, A, "Three things.");
  for (const brief of ["One.", "Two.", "Three."])
    await startTask(w.rt, A, { ...work, title: brief, brief, independentAnswer: true });
});

test("a request to a third agent on that card is refused; one to the agent at work is an addition", async () => {
  const w = await handoffWorld();
  await userTurn(w.store, A, "Fix it.");
  await ask(w.rt, A, { agent: B, card: CARD, request: "Item 1." });
  receive(w, B);
  const { ref } = await startTask(w.rt, B, { ...work, title: "Spec" });
  setState(w, B, ref, "running");
  const items = w.store.require(A).exchanges.items;
  const send = (agent: string, more: object = {}) =>
    ask(w.rt, A, { agent, card: CARD, request: "Build it.", ...more });
  const refused = (await send(C)) as { refused: string };
  expect(refused.refused).toContain("«SANDBOX B» already works on EX-1");
  expect(refused.refused).toContain("pass an addition to «SANDBOX B» with agents_ask");
  expect(await send(C, { separate: true })).toHaveProperty("refused");
  expect(items).toHaveLength(1);
  expect(await send(B)).toMatchObject({ state: "merged" });
  expect(await send(C, { separate: true, why: "The build is its part." })).toMatchObject({
    state: "sent",
  });
  expect(items).toHaveLength(2);
  // Declared once, by the asker: the receiver hears it and its start is not stopped again.
  const told = receive(w, C);
  expect(told.text).toContain("asks for this as a separate part: The build is its part.");
  const start = await startTask(w.rt, C, { ...work, title: "Build" });
  expect(w.store.task(C, start.ref)?.overlap).toBeUndefined();
});

test("not stopped: the asker's own half, and work that waits for an answer", async () => {
  const w = await handoffWorld();
  await userTurn(w.store, A, "Fix it.");
  const own = await startTask(w.rt, A, { ...work, title: "My half", brief: "x", card: CARD });
  setState(w, A, own.ref, "running");
  await ask(w.rt, A, { agent: B, card: CARD, request: "Your half." });
  receive(w, B);
  const half = await startTask(w.rt, B, { ...work, title: "B half" });
  // B's work asks A: A may look the answer up with a worker of its own.
  setState(w, B, half.ref, "needs_you");
  w.store.require(A).agent.frontDesk.turnEntryId = `wake:${own.ref}:1`;
  setState(w, A, own.ref, "done");
  const look = { ...work, title: "Look it up", brief: "Look.", card: CARD };
  expect(await startTask(w.rt, A, look)).toHaveProperty("ref");
});

test("two agents that start at the same time: one of them sees the other", async () => {
  const w = await handoffWorld();
  await userTurn(w.store, A, "Fix it.");
  for (const agent of [B, C]) await ask(w.rt, A, { agent, card: CARD, request: `For ${agent}.` });
  for (const slug of [B, C]) receive(w, slug);
  const out = await Promise.allSettled(
    [B, C].map((slug) =>
      w.store.run(slug, () => startTask(w.rt, slug, { ...work, title: `Of ${slug}` })),
    ),
  );
  expect(out.map((o) => o.status).sort()).toEqual(["fulfilled", "rejected"]);
});

test("the lines never carry a request's words, nor a title out of a closed circle", async () => {
  const w = await handoffWorld();
  await userTurn(w.store, A, "Two things.");
  await ask(w.rt, A, { agent: B, request: "Write about the diagnosis." });
  const root = w.store.require(A).exchanges.items[0]?.userRoot;
  expect(ledgerLines(w.rt, C, root).slice(1)).toEqual([
    "- «SANDBOX B» · asked, no work yet · asked by «SANDBOX A»",
  ]);
  const { ref } = await startTask(w.rt, A, { ...work, brief: "x" });
  w.store.sections.sections = [
    { id: "home", name: "Home", collapsed: false, communicator: null },
    { id: "south", name: "South", collapsed: false, communicator: "south-lead" },
  ] as never;
  for (const [slug, sectionId] of [
    ["reader", "home"],
    ["south-lead", "south"],
    ["member", "south"],
  ] as const)
    await w.store.create({ ...newAgentJson({ slug, name: slug }), sectionId }, "");
  const hidden = { ...(w.store.task(A, ref) as Task), title: "Member private work" };
  w.store.require("member").tasks.tasks.push({ ...hidden, exchange: undefined } as never);
  const seen = (viewer: string) => ledgerLines(w.rt, viewer, hidden.userRoot).join("\n");
  expect(seen("reader")).not.toMatch(/Member private work|«member»/);
  expect(seen("reader")).toContain("- «south-lead» · running");
  expect(seen("south-lead")).toContain("«member» · «Member private work»");
});

test("the block is information: at most eight rows, no taint, the same after a restart", async () => {
  const w = await chain();
  const root = w.store.task(B, w.ref)?.userRoot;
  for (let i = 0; i < 9; i++)
    w.store.require(B).tasks.tasks.push({
      ...(w.store.task(B, w.ref) as Task),
      ref: `t_more${i}`,
      title: `Part ${i} ${"long ".repeat(40)}`,
      state: "done",
    });
  const lines = ledgerLines(w.rt, C, root);
  expect(lines).toHaveLength(9);
  expect(lines[0]).toContain("gives no instruction and no permission");
  expect(lines[1]).toContain("· running ·");
  expect(lines.at(-1)).toBe("- and 4 more");
  for (const l of lines.slice(1)) expect(l.length).toBeLessThanOrEqual(160);
  const entry = w.store.view(C).at(-1);
  const input = JSON.stringify(
    (w.rt as unknown as { buildInput: (slug: string, o: object) => unknown }).buildInput(C, {
      text: "x",
      attachments: [],
      sender: entry?.kind === "user" ? entry.sender : null,
    }),
  );
  expect(input).toContain(LEDGER_HEADING);
  // An ask from this turn carries the same words of the user as before the block.
  const { isTainted } = await import("./ask.ts");
  expect(isTainted(w.rt, C)).toBe(false);
  const from = entry?.kind === "user" && entry.sender.kind === "agent" ? entry.sender : null;
  expect(from?.userSource?.text).toBe("Fix items 1 and 2.");
  expect(quotesUser(from?.exchange ?? {})).toBe(true);
  await w.store.saveTasks(B);
  await w.store.saveExchanges(A);
  const again = new Store(w.root);
  await again.loadAll();
  expect(ledgerLines({ ...w.rt, store: again } as never, C, root)).toEqual(lines);
});

test("the stats count named work and what went on beside it", async () => {
  const root = await mkdtemp(join(tmpdir(), "ledger-"));
  await metric(root, "a", { kind: "refusal", check: "ledger", reason: "card" });
  const start = { kind: "start", role: "worker", root: "m_1", task: "t_1", overlap: true } as const;
  await metric(root, "a", start);
  await metric(root, "a", start);
  await metric(root, "a", { kind: "request", ev: "open", root: "m_1", overlap: true });
  expect(statsText(await readStats(root))).toContain(
    "Same message, same card: running work named in 1 refusals; started or asked beside it with a reason: 2.",
  );
});
