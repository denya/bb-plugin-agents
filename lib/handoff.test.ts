// B-181: a worker's result meant for another agent goes there through
// agents_ask by itself (Designer → Forge), not relayed by the requester.

import { expect, test } from "bun:test";
import { setReturnScheduler } from "./exchange.ts";
import { fakeRuntime, waitFor } from "./fakes.ts";
import type { MetricEvent } from "./metrics.ts";
import { newAgentJson } from "./store.ts";
import type { TurnOutcome } from "./turns.ts";
import type { NoticeEntry, Task, UserEntry } from "./types.ts";

type Rt = Awaited<ReturnType<typeof fakeRuntime>>["rt"];
type Outcome = (slug: string, task: Task, o: TurnOutcome) => Promise<void>;
const LEAD = "lead-b181";
const DES = "designer-b181";
const BUILDER = "forge-b181";

async function world(handoff: string, ownWork = false) {
  const { rt } = await fakeRuntime({
    get: async (a: Record<string, unknown>) => ({ id: a.threadId, environmentId: null }),
    send: async () => ({ delivery: "sent", messageSequence: 1 }),
  });
  const metrics: MetricEvent[] = [];
  rt.metric = (_slug: string, ev: MetricEvent) => void metrics.push(ev);
  for (const [slug, name] of [
    [LEAD, "Lead"],
    [DES, "Designer"],
    [BUILDER, "Forge"],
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
  const task = {
    ref: "t_b18101",
    revision: 1,
    title: "UI check of 0.2.61",
    kind: "ui",
    state: "running",
    threadId: "thr_des",
    environmentId: "env_x",
    eventCursor: 0,
    wake: false,
    brief: "b",
    model: "m",
    modelLabel: "M",
    provider: "p",
    reasoning: null,
    authorised: [],
    needsYou: null,
    result: null,
    createdAt: new Date().toISOString(),
    ...(ownWork
      ? {}
      : { exchange: { id: "x_lead181", asker: LEAD, depth: 1, chain: [LEAD, DES] } }),
    handoff,
  } as unknown as Task;
  rt.store.require(DES).tasks.tasks.push(task);
  const onOutcome = (rt as unknown as { onWorkerOutcome: Outcome }).onWorkerOutcome.bind(rt);
  await rt.store.run(DES, () =>
    onOutcome(DES, task, {
      turnId: "u1",
      status: "completed",
      text: "STATUS: done\nB-176: the card footer breaks inside words at 360 px.",
      error: null,
      seq: 5,
      ranMs: 1,
    } as TurnOutcome),
  );
  const notices = () =>
    rt.store.view(DES).filter((e): e is NoticeEntry => e.kind === "notice") as NoticeEntry[];
  // A redirect counts its metric before its notice lands (after the return is
  // queued), so only a quiet stay ends the wait on the metric alone; under a
  // loaded full run the notice came later than the wait (0.4.3 flake).
  await waitFor(
    () =>
      notices().some((n) => /passed to|goes back to|stays here/.test(n.text)) ||
      metrics.some((m) => m.kind === "refusal" && (m as { reason?: string }).reason !== "redirect"),
  );
  return { rt, task, notices, metrics };
}

test("B-188: Designer's own work names Forge: its result reaches Forge as an ask", async () => {
  const { rt, task, notices } = await world(BUILDER, true);
  const inForge = rt.store.view(BUILDER).filter((e): e is UserEntry => e.kind === "user");
  expect(inForge).toHaveLength(1);
  expect(inForge[0]?.text).toContain("the card footer breaks inside words");
  const sender = inForge[0]?.sender as Extract<UserEntry["sender"], { kind: "agent" }>;
  expect(sender.slug).toBe(DES);
  expect(sender.exchange.chain).toEqual([DES, BUILDER]);
  expect(sender.exchange.depth).toBe(1);
  // B-196: a worker's result is data, not a clean request.
  expect(sender.exchange).toMatchObject({ origin: "wake", tainted: true });
  const item = rt.store.require(DES).exchanges.items[0];
  expect(item).toMatchObject({ to: BUILDER, wake: false });
  expect(notices().at(-1)?.text).toBe("«UI check of 0.2.61» was passed to «Forge».");
  expect(task.handoff).toBeNull();
});

test("red alerts: work done for Lead names Forge: the result goes back to Lead with a line naming Forge, no refusal", async () => {
  const { rt, notices, metrics } = await world(BUILDER);
  expect(rt.store.view(BUILDER).filter((e) => e.kind === "user")).toHaveLength(0);
  expect(notices().at(-1)).toMatchObject({
    level: "info",
    text: "«UI check of 0.2.61» goes back to «Lead» with its result, naming «Forge».",
  });
  expect(notices().some((n) => n.level === "error")).toBe(false);
  expect(rt.store.require(DES).exchanges.items).toHaveLength(0);
  // Lead gets a line naming Forge (no wake: the result itself wakes Lead).
  const { drainReturns } = await import("./exchange.ts");
  await drainReturns(rt);
  const lines = rt.store.view(LEAD).filter((e) => e.kind === "relay");
  expect(lines.map((e) => (e.kind === "relay" ? e.text : ""))).toEqual([
    "The work «UI check of 0.2.61» says its result is for «Forge». Ask «Forge» yourself if it should go there.",
  ]);
  expect(metrics.filter((m) => m.kind === "refusal")).toEqual([
    { kind: "refusal", check: "handoff", reason: "redirect" },
  ]);
});

test("red alerts: a hand-off to the agent that asked for the work is quiet: no notice, one metric", async () => {
  const { rt, notices, metrics } = await world(LEAD);
  expect(notices().filter((n) => /passed|goes back|stays/.test(n.text))).toHaveLength(0);
  expect(rt.store.require(DES).exchanges.items).toHaveLength(0);
  const refusals = metrics.filter((m) => m.kind === "refusal");
  expect(refusals).toEqual([{ kind: "refusal", check: "handoff", reason: "cycle" }]);
  // Counts and codes only: no text, names or ids.
  expect(JSON.stringify(refusals)).not.toMatch(/Lead|UI check|t_b181/);
});

test("B-219: a hand-off that goes through writes no refusal metric", async () => {
  const { metrics } = await world(BUILDER, true);
  expect(metrics.filter((m) => m.kind === "refusal")).toHaveLength(0);
});

test("red alerts: a routine run's result stays with its agent, quietly", async () => {
  const { planHandoff } = await import("./handoffPlan.ts");
  const routine = { routine: { id: "rt_x" }, exchange: undefined } as never;
  expect(planHandoff(DES, routine, BUILDER)).toEqual({ kind: "stay", why: "routine" });
  const born = { fromRoutine: true } as never;
  expect(planHandoff(DES, born, BUILDER)).toEqual({ kind: "stay", why: "routine" });
});

test("red alerts: old «was not passed to» error notices are shown grey; real faults stay red", async () => {
  const { shownLevel } = await import("./handoffPlan.ts");
  expect(
    shownLevel({
      level: "error",
      text: "«Agents: блокеры» was not passed to «security»: A routine run's result is not handed on to another agent.",
    }),
  ).toBe("info");
  expect(shownLevel({ level: "error", text: "The agent's turn failed: boom" })).toBe("error");
  expect(shownLevel({ level: "info", text: "x" })).toBe("info");
});

test("B-196: a routine run's result is not handed on", async () => {
  const { ask } = await import("./exchange.ts");
  const { rt } = await world(LEAD);
  const out = await ask(
    rt,
    DES,
    { agent: BUILDER, request: "x", wake: false },
    { handoff: { ref: "t_r", routine: { id: "rt_x" } } as never },
  );
  expect(JSON.stringify(out)).toContain("routine run");
});
