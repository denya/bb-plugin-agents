// AGT-631: a turn's tokens are the growth of its thread's running counter.
import { expect, test } from "bun:test";
import { fakeRuntime, startTurn, userTurn, waitFor } from "./fakes.ts";
import { type MetricEvent, type MetricLine, readMetricsText } from "./metrics.ts";
import { tokenStats, tokenStatsText } from "./tokenStats.ts";
import { NO_TOKENS, type TokenMark } from "./tokenUsage.ts";
import { type EventRowLike, reduceTurns } from "./turns.ts";
import type { Task } from "./types.ts";
import { runCheck, runPrompt } from "./verify.ts";

type Counts = [input: number, read: number, write: number, output: number];

/** Cached tokens inside `inputTokens`, as Codex reports them. */
const inside = ([input, read, write, output]: Counts) => ({
  totalTokens: input + read + write + output,
  inputTokens: input + read + write,
  cachedInputTokens: read + write,
  cacheReadInputTokens: read,
  cacheWriteInputTokens: write,
  outputTokens: output,
  reasoningOutputTokens: 0,
});
/** Cached tokens beside `inputTokens`, as Claude Code and Antigravity report them. */
const beside = (c: Counts) => ({ ...inside(c), inputTokens: c[0] });

type Shape = typeof inside;
const report = (shape: Shape, total: Counts, last: Counts, thread = "p1") => ({
  providerThreadId: thread,
  tokenUsage: { total: shape(total), last: shape(last) },
});
const used = ([input, cacheRead, cacheWrite, output]: Counts) => ({
  input,
  cacheRead,
  cacheWrite,
  output,
});

/** Rows of one turn after `seq`. */
function turn(seq: number, id: string, reports: unknown[]): EventRowLike[] {
  const scope = { kind: "turn", turnId: id };
  return [
    { type: "turn/started", scope, data: {} },
    ...reports.map((data) => ({ type: "thread/tokenUsage/updated", scope, data })),
    { type: "item/completed", scope, data: { item: { type: "agentMessage", text: "ok" } } },
    { type: "turn/completed", scope, data: { status: "completed" } },
  ].map((row, i) => ({ seq: seq + i + 1, ...row }));
}
const usages = (rows: EventRowLike[], from?: TokenMark) =>
  reduceTurns(rows, from).map((o) => o.usage);

test("many requests, cache inside input: the whole turn, also when only its newest row is left", () => {
  const first = [
    report(inside, [100, 1000, 0, 10], [100, 1000, 0, 10]),
    report(inside, [150, 3000, 0, 30], [50, 2000, 0, 20]),
  ];
  const second = [
    report(inside, [170, 6000, 0, 35], [20, 3000, 0, 5]),
    report(inside, [250, 10_000, 0, 80], [80, 4000, 0, 45]),
  ];
  const want = [used([150, 3000, 0, 30]), used([100, 7000, 0, 50])];
  expect(usages([...turn(0, "a", first), ...turn(10, "b", second)], NO_TOKENS)).toEqual(want);
  const pruned = [...turn(0, "a", first.slice(1)), ...turn(10, "b", second.slice(1))];
  expect(usages(pruned, NO_TOKENS)).toEqual(want);
  // Read turn by turn, the saved mark carries the counter over.
  const mark = reduceTurns(turn(0, "a", first), NO_TOKENS)[0]?.tokenMark;
  expect(usages(turn(10, "b", second.slice(1)), mark)).toEqual([want[1]]);
});

test("many requests, cache beside input: `last` is only a part of the turn", () => {
  const before = { ...NO_TOKENS, seq: 5, thread: "p1", ...used([400_000, 12_000_000, 0, 50_000]) };
  const row = report(beside, [401_851, 12_838_873, 0, 53_694], [900, 400_000, 0, 1500]);
  expect(usages(turn(10, "a", [row]), before)).toEqual([used([1851, 838_873, 0, 3694])]);
  // Reasoning tokens counted in the sum do not change where the cache is.
  const plus = (c: Counts, shape: Shape) => ({
    ...shape(c),
    totalTokens: shape(c).totalTokens + 7,
    reasoningOutputTokens: 7,
  });
  for (const shape of [inside, beside]) {
    const c: Counts = [40, 900, 0, 10];
    const data = { tokenUsage: { total: plus(c, shape), last: plus(c, shape) } };
    expect(usages(turn(0, "a", [data]), NO_TOKENS)).toEqual([used(c)]);
  }
});

test("`last` is the whole turn: the same numbers, over a restart of the process too", () => {
  const a: Counts = [8, 674_642, 200_609, 4654];
  const b: Counts = [4, 900_000, 1000, 300];
  const small: Counts = [2, 50_000, 10, 20];
  const large: Counts = [30, 2_000_000, 300_000, 9000];
  const sum = a.map((n, i) => n + (b[i] ?? 0)) as Counts;
  const rows = [
    ...turn(0, "a", [report(beside, a, a)]),
    ...turn(10, "b", [report(beside, sum, b)]),
    // Restarted: smaller than before, then again with every counter above the old one.
    ...turn(20, "c", [report(beside, small, small)]),
    ...turn(30, "d", [report(beside, large, large)]),
    // Restarted with nothing used.
    ...turn(40, "e", [report(beside, [0, 0, 0, 0], [0, 0, 0, 0])]),
    ...turn(50, "f", [report(beside, a, a)]),
  ];
  expect(usages(rows, NO_TOKENS)).toEqual(
    ([a, b, small, large, [0, 0, 0, 0], a] as Counts[]).map(used),
  );
});

test("a new provider thread counts from zero; a report repeated adds nothing", () => {
  const old = { ...NO_TOKENS, seq: 5, thread: "p1", ...used([10, 100, 0, 5]) };
  const now = report(inside, [500, 9000, 0, 70], [200, 5000, 0, 30], "p2");
  expect(usages(turn(10, "a", [now, now]), old)).toEqual([used([500, 9000, 0, 70])]);
});

test("earlier turns nobody counted are not this turn's; a turn with no report has no usage", () => {
  const row = report(inside, [9000, 800_000, 0, 700], [100, 2000, 0, 40]);
  const [a, b, c] = reduceTurns([
    ...turn(10, "a", []),
    ...turn(20, "b", [row]),
    ...turn(30, "c", [report(inside, [9300, 806_000, 0, 790], [100, 3000, 0, 30])]),
  ]);
  expect(a?.usage).toBeUndefined();
  expect(b?.usage).toEqual(used([100, 2000, 0, 40]));
  expect(c?.usage).toEqual(used([300, 6000, 0, 90]));
});

test("the desk keeps the counter between reads and names the provider and model", async () => {
  const events: EventRowLike[] = [];
  const { rt, store } = await fakeRuntime({
    events: {
      list: async ({ afterSeq }: { afterSeq?: string }) =>
        events.filter((e) => e.seq > Number(afterSeq ?? 0)),
    },
  });
  const lines: MetricEvent[] = [];
  rt.metric = (_slug, line) => lines.push(line);
  const fd = store.require("s").agent.frontDesk;
  fd.provider = "codex";
  const say = async (model: string, total: Counts, last: Counts, origin = "agents") => {
    startTurn(fd, await userTurn(store));
    const seq = events.length;
    events.push(
      {
        seq: seq + 1,
        type: "client/turn/requested",
        scope: { kind: "thread" },
        data: {
          originPluginId: origin,
          target: { kind: "new-turn" },
          input: [],
          execution: { model },
        },
      },
      ...turn(seq + 1, `t${seq}`, [report(inside, total, last)]),
    );
    await rt.processThread("s", "thr_fd");
  };
  await say("m1", [100, 3000, 0, 30], [40, 2000, 0, 10]);
  // Not published and not counted as the desk's, yet the counter moves past it.
  await say("m1", [200, 5000, 0, 50], [40, 2000, 0, 10], "another");
  await say("m2", [260, 9000, 0, 90], [30, 3000, 0, 20]);
  expect(lines.filter((l) => l.kind === "desk-turn")).toMatchObject([
    { provider: "codex", model: "m1", ...used([100, 3000, 0, 30]) },
    { provider: "codex", model: "m2", ...used([60, 4000, 0, 40]) },
  ]);
  // The marks do not pile up.
  expect(fd.tokenMarks?.length).toBeLessThanOrEqual(2);
});

test("a worker's line names its provider and the model of the turn", async () => {
  const events: EventRowLike[] = [];
  const { rt, store, root } = await fakeRuntime({
    events: {
      list: async ({ afterSeq }: { afterSeq?: string }) =>
        events.filter((e) => e.seq > Number(afterSeq ?? 0)),
    },
  });
  // A closed routine run: its turns are counted and publish nothing.
  const task = { ref: "t_aaaaaa", title: "T", state: "closed", routine: {}, threadId: "thr_w" };
  store
    .require("s")
    .tasks.tasks.push({ ...task, eventCursor: 0, provider: "p", model: "m" } as unknown as Task);
  rt.roles.set("thr_w", { slug: "s", role: "worker", ref: "t_aaaaaa" });
  events.push(...turn(0, "a", [report(inside, [100, 3000, 0, 30], [40, 2000, 0, 10])]));
  await rt.processThread("s", "thr_w");
  events.push(
    {
      seq: 11,
      type: "client/turn/requested",
      scope: { kind: "thread" },
      data: { target: { kind: "new-turn" }, input: [], execution: { model: "m2" } },
    },
    ...turn(11, "b", [report(inside, [160, 9000, 0, 90], [10, 2000, 0, 20])]),
  );
  await rt.processThread("s", "thr_w");
  const lines = (await readMetricsText(root)).trim().split("\n");
  expect(lines.map((l) => JSON.parse(l))).toMatchObject([
    { kind: "worker-turn", provider: "p", model: "m", ...used([100, 3000, 0, 30]) },
    { kind: "worker-turn", provider: "p", model: "m2", ...used([60, 6000, 0, 60]) },
  ]);
});

test("a check's turn writes its line; a stopped one is counted as well", async () => {
  let rows = turn(0, "a", [
    report(inside, [10, 100, 0, 1], [10, 100, 0, 1]),
    report(inside, [30, 300, 0, 9], [20, 200, 0, 8]),
  ]);
  const { rt } = await fakeRuntime({
    spawn: async () => ({ id: "thr_c" }),
    stop: async () => ({}),
    archive: async () => ({}),
    events: { list: async () => rows },
  });
  Object.assign(rt.settings, { verifierProvider: "codex", verifierModel: "check-model" });
  const lines: [string | null, MetricEvent][] = [];
  rt.metric = (slug, line) => lines.push([slug, line]);
  const line = { kind: "check-turn" as const, provider: "codex", model: "check-model" };
  await runCheck(rt, "Is it fine?", "Agents · result check");
  expect(lines).toEqual([[null, { ...line, check: "result check", ...used([30, 300, 0, 9]) }]]);
  rows = [
    ...rows.slice(0, 1),
    {
      seq: 2,
      type: "item/started",
      scope: { kind: "turn", turnId: "a" },
      data: { item: { type: "commandExecution" } },
    },
  ];
  expect(await runPrompt(rt, "Is it fine?", "Agents · ban check")).toMatchObject({
    tool: "commandExecution",
  });
  await waitFor(() => lines.length === 2);
  expect(lines[1]).toEqual([null, { ...line, check: "ban check", usage: "none" }]);
});

test("token stats read old and new lines together", () => {
  const at = "2026-12-23T00:00:00Z";
  const desk = { at, slug: "one", kind: "desk-turn", origin: "user", wake: false, silent: false };
  const lines = [
    { ...desk, circle: "c", ...used([4, 90, 5, 1]) },
    { ...desk, circle: "c", provider: "p", model: "m", ...used([10, 900, 0, 2]) },
    { at, slug: null, kind: "check-turn", check: "ban check", provider: "p", model: "m" },
    {
      ...{ at, slug: null, kind: "check-turn", check: "ban check", provider: "p", model: "m" },
      ...used([20, 0, 0, 3]),
    },
  ] as unknown as MetricLine[];
  const text = lines.map((l) => JSON.stringify(l)).join("\n");
  const stats = (by: "agent" | "circle" | "model") =>
    tokenStats(text, by, new Map([["one", "One"]]), Date.parse(at) + 1000, 7);
  expect(stats("agent").rows).toMatchObject([
    { name: "Checks", runs: 2, measured: 1, total: 23, shares: { other: 100 } },
    { name: "One", runs: 2, measured: 2, input: 14, cacheRead: 990, total: 22 },
  ]);
  expect(stats("circle").rows.map((r) => r.name)).toEqual(["Checks", "c"]);
  expect(stats("model").rows).toMatchObject([
    { name: "p/m", runs: 3, total: 35 },
    { name: "Unassigned or unknown", runs: 1, total: 10 },
  ]);
  expect(tokenStatsText(stats("agent"))).toContain(
    "One: 22 tokens (input 14, output 3, cache write 5); cache read 990; measured 2 of 2 runs",
  );
});
