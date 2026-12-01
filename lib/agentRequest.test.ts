// B-144: technical work one agent asks another for runs without the user and
// comes back to the asker through the exchange return: no push to the user's
// phone for its result, review or question, and no message into an agent's
// own thread. A question only the user can answer still pushes once.

import { expect, test } from "bun:test";
import { delegateBriefLine } from "./delegate.ts";
import { drainReturns, exchangeBriefLine, setReturnScheduler } from "./exchange.ts";
import { fakeRuntime } from "./fakes.ts";
import { newAgentJson } from "./store.ts";
import type { TurnOutcome } from "./turns.ts";
import type { Task, TaskEntry, UserEntry } from "./types.ts";
import { unreadSummary } from "./unread.ts";

type Rt = Awaited<ReturnType<typeof fakeRuntime>>["rt"];
type Outcome = (slug: string, task: Task, o: TurnOutcome) => Promise<void>;

// Not sandbox agents: those never push, and this test counts pushes.
const LEAD = "lead-b144";
const TINK = "forge-b144";

async function world() {
  const pushes: string[] = [];
  const sends: string[] = [];
  const { rt } = await fakeRuntime(
    {
      get: async (a: Record<string, unknown>) => ({ id: a.threadId, environmentId: null }),
      send: async (a: Record<string, unknown>) => {
        sends.push(String(a.threadId));
        return { delivery: "sent", messageSequence: sends.length };
      },
      interactions: { list: async () => [] },
      queuedMessages: { list: async () => [], delete: async () => ({}) },
    },
    {
      plugins: {
        callRpc: async (a: { method: string; input: { body: string } }) => {
          if (a.method === "notifications.send") pushes.push(a.input.body);
          return { ok: true };
        },
      },
    },
  );
  rt.settings.notifyResults = true;
  rt.settings.notifyNeedsYou = true;
  for (const [slug, name] of [
    [LEAD, "Lead"],
    [TINK, "Forge"],
  ] as const)
    await rt.store.create(newAgentJson({ slug, name }), "Rules.");
  setReturnScheduler(() => undefined);
  rt.chatSend = (async (
    slug: string,
    input: { text: string; sender: UserEntry["sender"]; clientKey: string },
  ) =>
    rt.store.run(slug, async () =>
      rt.store.append(slug, {
        kind: "user",
        text: input.text,
        clientKey: input.clientKey,
        sender: input.sender,
        replyTo: null,
        attachments: [],
        delivery: "sent",
        queuedMessageId: null,
        messageSequence: 1,
        intentSeq: 0,
        stateRange: null,
        historyFor: null,
        tasksHash: null,
      }),
    )) as unknown as Rt["chatSend"];
  const onOutcome = (rt as unknown as { onWorkerOutcome: Outcome }).onWorkerOutcome.bind(rt);
  let n = 0;
  const work = async (asker: string) => {
    n += 1;
    const ref = `t_b144a${n}`;
    const t = {
      ref,
      revision: 1,
      title: `Build ${n}`,
      kind: "scratch",
      state: "running",
      threadId: `thr_${ref}`,
      environmentId: "env_x",
      eventCursor: 0,
      wake: false,
      pick: null,
      brief: "b",
      model: "m",
      modelLabel: "M",
      provider: "p",
      reasoning: null,
      authorised: [],
      needsYou: null,
      result: null,
      createdAt: new Date().toISOString(),
      exchange: { id: `x_${ref}`, asker, depth: 1, chain: [asker, TINK], origin: "routine" },
    } as unknown as Task;
    if (asker === TINK) t.exchange = undefined;
    rt.store.require(TINK).tasks.tasks.push(t);
    rt.store.require(LEAD).exchanges.items.push({
      id: `x_${ref}`,
      to: TINK,
      text: "build",
      depth: 1,
      chain: [LEAD, TINK],
      wake: true,
      state: "sent",
      askedAt: new Date().toISOString(),
      answered: false,
      results: 0,
    });
    await rt.store.saveTasks(TINK);
    return t;
  };
  const ends = (t: Task, text: string) =>
    rt.store.run(TINK, () =>
      onOutcome(TINK, t, {
        turnId: `u${Math.random()}`,
        status: "completed",
        text,
        error: null,
        seq: 5,
        ranMs: 1,
      } as TurnOutcome),
    );
  const fromForge = () =>
    rt.store
      .view(LEAD)
      .filter((e): e is UserEntry => e.kind === "user" && e.sender.kind === "agent");
  return { rt, pushes, sends, work, ends, fromForge };
}

test("B-144: Lead's technical request to Forge: result, review and question go to Lead, zero pushes", async () => {
  const w = await world();
  // A result.
  const a = await w.work(LEAD);
  await w.ends(a, "STATUS: done\nBuilt and reloaded.");
  // An unclassified reply (review).
  const b = await w.work(LEAD);
  await w.ends(b, "Built, I think.");
  // A technical question.
  const c = await w.work(LEAD);
  await w.ends(c, "STATUS: question\nWhich branch: main or b144?");
  await drainReturns(w.rt);
  expect(w.pushes).toEqual([]);
  // Nothing was sent into Lead's own thread; everything came back as returns.
  expect(w.sends).toEqual([]);
  const back = w
    .fromForge()
    .map((e) => (e.sender.kind === "agent" ? e.sender.returnOf?.kind : null));
  expect(back).toEqual(["result", "result", "question"]);
  expect(c.needsYou?.askedOf).toBe(LEAD);
  // Forge's chat keeps the cards, but nothing there is unread for the user.
  const cards = w.rt.store
    .view(TINK)
    .filter((e): e is TaskEntry => e.kind === "task" && e.event !== "needs_you");
  expect(cards.map((e) => [e.event, e.returnedTo])).toEqual([
    ["result", "Lead"],
    ["review", "Lead"],
  ]);
  expect(unreadSummary(w.rt.store.view(TINK), { cursor: null, ahead: [] }).count).toBe(0);
});

test("B-144: when the asker is archived, the user is told as before", async () => {
  const w = await world();
  w.rt.store.require(LEAD).agent.archivedAt = new Date().toISOString();
  const a = await w.work(LEAD);
  await w.ends(a, "STATUS: done\nBuilt.");
  expect(w.pushes).toHaveLength(1);
});

test("B-144: Forge's own work still pushes its result to the user", async () => {
  const w = await world();
  const own = await w.work(TINK);
  await w.ends(own, "STATUS: done\nDone.");
  expect(w.pushes).toHaveLength(1);
});

test("B-144: the brief of agent-requested work says the result goes back by itself", () => {
  const line = exchangeBriefLine("Lead");
  expect(line).toContain("Your result goes back to «Lead» by itself; do not message its thread.");
  expect(line).toContain("answers and approvals count for technical steps");
  expect(line).not.toContain("wait for them");
  // Lead is Forge's delegate: its brief line says the same.
  expect(delegateBriefLine("Lead")).toContain("Your result goes back to «Lead» by itself");
  expect(delegateBriefLine("Lead", false)).toContain("Your result goes back to «Lead» by itself");
});
