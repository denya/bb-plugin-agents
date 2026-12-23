import { expect, test } from "bun:test";
import { fakeRuntime, startTurn, userTurn } from "./fakes.ts";
import {
  type MetricEvent,
  type MetricLine,
  readMetricsText,
  TurnMetrics,
  tokenFields,
} from "./metrics.ts";
import { tokenStats } from "./tokenStats.ts";
import { countTurns, unstarted } from "./tokenUsage.ts";
import type { EventRowLike } from "./turns.ts";
import type { Task, UserEntry } from "./types.ts";

test("desk-turn records sender or work origin and the circle at the time of the turn", async () => {
  const events: EventRowLike[] = [];
  const { rt, store } = await fakeRuntime({
    events: {
      list: async ({ afterSeq }: { afterSeq?: number }) =>
        events.filter((event) => event.seq > (afterSeq ?? 0)),
    },
  });
  const lines: MetricEvent[] = [];
  rt.turnMetric = async (_slug, line) => void lines.push(line);
  const agent = store.require("s").agent;
  agent.sectionId = "section-one";
  const send = async (entryId: string) => {
    startTurn(agent.frontDesk, entryId);
    const seq = events.length;
    const turnId = String(seq);
    const scope = { kind: "turn", turnId };
    events.push(
      {
        seq: seq + 1,
        type: "client/turn/requested",
        scope: { kind: "thread" },
        data: { originPluginId: "agents", target: { kind: "new-turn" }, input: [] },
      },
      { seq: seq + 2, type: "turn/started", scope },
      {
        seq: seq + 3,
        type: "thread/tokenUsage/updated",
        scope,
        data: { tokenUsage: { last: { inputTokens: 10 } } },
      },
      {
        seq: seq + 4,
        type: "item/completed",
        scope,
        data: { item: { type: "agentMessage", text: "[[silent]]" } },
      },
      { seq: seq + 5, type: "turn/completed", scope },
    );
    await rt.processThread("s", "thr_fd");
  };

  const ownerEntry = await userTurn(store);
  await send(ownerEntry);
  const sendAs = async (sender: UserEntry["sender"]) => {
    const id = await userTurn(store);
    const entry = store.entry("s", id);
    if (entry?.kind !== "user") throw new Error("Missing test entry");
    entry.sender = sender;
    await send(id);
  };
  await sendAs({
    kind: "agent",
    slug: "peer",
    exchange: { id: "request", asker: "peer", chain: ["peer"], depth: 1 },
  });
  await sendAs({ kind: "agent-thread", threadId: "thread" });
  await sendAs({ kind: "cli" });
  store
    .require("s")
    .tasks.tasks.push(
      { ref: "t_aaaaaa", state: "closed", fromRoutine: true } as Task,
      { ref: "t_bbbbbb", state: "closed", turn: ownerEntry } as Task,
      { ref: "t_cccccc", state: "closed", turn: "wake:t_bbbbbb:1" } as Task,
    );
  await send("wake:t_aaaaaa:1");
  agent.sectionId = "section-two";
  await send("wake:t_bbbbbb:1");
  await send("wake:t_cccccc:1");
  expect(
    lines.filter((line) => line.kind === "desk-turn").map(({ origin, circle }) => [origin, circle]),
  ).toEqual([
    ["user", "section-one"],
    ["agent", "section-one"],
    ["thread", "section-one"],
    ["cli", "section-one"],
    ["routine", "section-one"],
    ["user", "section-two"],
    ["user", "section-two"],
  ]);
});

test("worker turns record last usage just once, including a turn with no usage", async () => {
  const { root } = await fakeRuntime({});
  const events: EventRowLike[] = [];
  for (const [index, measured] of [true, true, false].entries()) {
    const scope = { kind: "turn", turnId: `turn-${index}` };
    events.push({ seq: events.length + 1, type: "turn/started", scope });
    if (measured) {
      for (const inputTokens of [1, 10 + index])
        events.push({
          seq: events.length + 1,
          type: "thread/tokenUsage/updated",
          scope,
          data: {
            tokenUsage: { last: { inputTokens, outputTokens: 2, cacheWriteInputTokens: 3 } },
          },
        });
    }
    events.push({
      seq: events.length + 1,
      type: "turn/completed",
      scope,
      data: { status: index === 1 ? "interrupted" : "completed" },
    });
  }
  for (let replay = 0; replay < 2; replay++) {
    const ledger = new TurnMetrics(root, (message) => {
      throw new Error(message);
    });
    for (const turn of countTurns(events, unstarted("thr_w")).turns)
      await ledger.write("s", {
        kind: "worker-turn",
        task: "t_aaaaaa",
        circle: null,
        origin: "user",
        ...tokenFields("thr_w", turn),
        turnId: turn.turnId,
      });
  }
  const lines = await readMetricsText(root);
  expect(lines.trim().split("\n")).toHaveLength(3);
  expect(lines).not.toContain('"text"');
  expect(tokenStats(lines, "agent", new Map(), Date.now(), 7).rows[0]).toMatchObject({
    measured: 2,
    runs: 3,
    input: 21,
    output: 4,
    cacheWrite: 6,
    total: 31,
    shares: { user: 100, agent: 0, routine: 0, other: 0 },
  });
});

test("grouped token stats keep historical circles, usage coverage and currencies", () => {
  const now = Date.parse("2026-12-03T12:00Z");
  const lines: MetricLine[] = Array.from({ length: 49 }, (_, i) => ({
    at: "2026-12-03T00:00Z",
    slug: "demo",
    kind: "desk-turn",
    wake: false,
    silent: false,
    circle: i < 30 ? "first" : "second",
    origin: i % 2 === 0 ? "user" : "agent",
    input: 4,
    output: 1,
    cacheWrite: 5,
    cacheRead: 90,
    ...(i === 0 ? { cost: { currency: "EUR", amount: 1 } } : {}),
    ...(i === 1 ? { cost: { currency: "USD", amount: 2 } } : {}),
  }));
  lines.push({
    at: "2026-12-03T00:00Z",
    slug: "demo",
    kind: "worker-turn",
    task: "t_aaaaaa",
    turnId: "last",
    origin: "routine",
    circle: "first",
    usage: "none",
  });
  const result = tokenStats(
    lines.map((line) => JSON.stringify(line)).join("\n"),
    "circle",
    new Map([["first", "First"]]),
    now,
    7,
  );
  expect(result.rows).toMatchObject([
    {
      name: "First",
      total: 300,
      cacheRead: 2700,
      measured: 30,
      runs: 31,
      shares: { user: 50, agent: 50, routine: 0, other: 0 },
      cost: { EUR: 1, USD: 2 },
    },
    {
      name: "second",
      total: 190,
      cacheRead: 1710,
      measured: 19,
      runs: 19,
      shares: { user: 53, agent: 47, routine: 0, other: 0 },
      cost: {},
    },
  ]);
});
