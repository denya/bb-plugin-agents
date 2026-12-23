// AGT-631: a turn's tokens are the growth of its thread's running counter.
import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { fakeRuntime, startTurn, userTurn, waitFor } from "./fakes.ts";
import { type MetricLine, readMetricsText, readStats, statsText } from "./metrics.ts";
import { tokenStats, tokenStatsText } from "./tokenStats.ts";
import { countTurns, type TokenMark, unstarted } from "./tokenUsage.ts";
import type { EventRowLike } from "./turns.ts";
import type { Task } from "./types.ts";
import { runCheck, runPrompt } from "./verify.ts";

afterEach(() => mock.restore());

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
const START = unstarted("thr");
const at = (total: Counts | null, turn = "z"): TokenMark => ({
  ...START,
  turn,
  seq: 5,
  session: "p1",
  total: total && used(total),
});
const usages = (rows: EventRowLike[], from: TokenMark) =>
  countTurns(rows, from).turns.map((t) => t.usage);
/** As BB leaves them: only the thread's newest report. */
const pruned = (rows: EventRowLike[]) => {
  const newest = rows.filter((r) => r.type === "thread/tokenUsage/updated").at(-1);
  return rows.filter((r) => r.type !== "thread/tokenUsage/updated" || r === newest);
};
const listing = (events: EventRowLike[] | (() => EventRowLike[])) => ({
  events: {
    list: async ({ afterSeq, types }: { afterSeq?: string; types?: string[] }) =>
      (typeof events === "function" ? events() : events).filter(
        (e) => e.seq > Number(afterSeq ?? 0) && (!types || types.includes(e.type)),
      ),
  },
});
type World = Awaited<ReturnType<typeof fakeRuntime>>;
/** A closed routine run: its turns are counted and publish nothing. */
function addWorker(rt: World["rt"], store: World["store"], more: object) {
  const task = { ref: "t_aaaaaa", title: "T", state: "closed", routine: {}, threadId: "thr_w" };
  store.require("s").tasks.tasks.push({
    ...{ ...task, eventCursor: 0, provider: "p", model: "m" },
    ...more,
  } as unknown as Task);
  rt.roles.set("thr_w", { slug: "s", role: "worker", ref: "t_aaaaaa" });
}
const journal = async (root: string) =>
  (await readMetricsText(root))
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));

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
  expect(usages([...turn(0, "a", first), ...turn(10, "b", second)], START)).toEqual(want);
  // Read turn by turn, the saved mark carries the counter over.
  const { mark } = countTurns(turn(0, "a", first), START);
  expect(usages(pruned(turn(10, "b", second)), mark)).toMatchObject([{ ...want[1] }]);
  // First read together: one line for both, and it says so.
  const both = pruned([...turn(0, "a", first), ...turn(10, "b", second)]);
  expect(countTurns(both, START).turns).toEqual([
    { turnId: "b", seq: 15, usage: used([250, 10_000, 0, 80]), covers: ["a"], partial: false },
  ]);
  // Read again behind the mark: nothing twice.
  expect(countTurns(both, mark).turns).toMatchObject([{ usage: want[1], covers: [] }]);
});

test("many requests, cache beside input: `last` is only a part of the turn", () => {
  const before = at([400_000, 12_000_000, 0, 50_000]);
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
    expect(usages(turn(0, "a", [data]), START)).toEqual([used(c)]);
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
  expect(usages(rows, START)).toEqual(
    ([a, b, small, large, [0, 0, 0, 0], a] as Counts[]).map(used),
  );
});

test("a new provider thread and a restart count from zero; a repeated report adds nothing", () => {
  const c: Counts = [500, 9000, 0, 70];
  const now = report(inside, c, [200, 5000, 0, 30], "p2");
  expect(usages(turn(10, "a", [now, now]), at([10, 100, 0, 5]))).toEqual([used(c)]);
  // The same counters after another turn: the process started again.
  const same = report(inside, c, c);
  expect(usages([...turn(10, "a", [same]), ...turn(20, "b", [same])], START)).toEqual(
    [c, c].map(used),
  );
  // A turn that only repeats a counter of many reports used nothing.
  const many = report(inside, c, [200, 5000, 0, 30]);
  expect(usages([...turn(10, "a", [many]), ...turn(20, "b", [many])], START)).toEqual(
    [c, [0, 0, 0, 0] as Counts].map(used),
  );
  // A turn that opens with the old report and goes on is no restart.
  const on = report(inside, [600, 9900, 0, 90], [100, 900, 0, 20]);
  expect(usages(turn(10, "b", [same, on]), at(c))).toEqual([used([100, 900, 0, 20])]);
  // A turn that ran again under its id has its line: the next one holds what it added.
  const again = countTurns([...turn(10, "z", [on]), ...turn(20, "c", [on])], at(c)).turns;
  expect(again).toMatchObject([{ turnId: "c", usage: used([100, 900, 0, 20]), covers: [] }]);
});

test("a thread nobody counted: no read of its own holds the result, and the line is partial", async () => {
  const next = turn(10, "b", [report(inside, [9300, 806_000, 0, 790], [100, 3000, 0, 30])]);
  let reads = 0;
  // Only the delivery's own read answers.
  const list = async () => (reads++ ? new Promise<never>(() => {}) : next);
  const { rt, store, root } = await fakeRuntime({ events: { list } });
  addWorker(rt, store, { eventCursor: 4 });
  await rt.processThread("s", "thr_w");
  expect(reads).toBe(1);
  expect(store.require("s").tasks.tasks.at(-1)?.eventCursor).toBe(14);
  expect(await journal(root)).toMatchObject([{ ...used([100, 3000, 0, 30]), partial: true }]);
  const text = tokenStatsText(
    tokenStats(await readMetricsText(root), "agent", new Map(), Date.now(), 1),
  );
  expect(text).toContain("1 lines partial");
  expect(statsText(await readStats(root, 1))).toContain("only in part: 1.");
});

test("a stop between the journal and the state's save doubles nothing and loses nothing", async () => {
  const one = (total: number, last: number, thread = "p1") =>
    report(inside, [total, 0, 0, 0], [last, 0, 0, 0], thread);
  const a = turn(10, "a", [one(140, 40)]);
  for (const [b, line, sum] of [
    [one(170, 30), { input: 70, turns: 2, covers: ["a"] }, 70],
    // The provider started again, or gave a new thread: turn A is in A's line only.
    [one(30, 30), { input: 30, partial: true }, 70],
    [one(200, 30, "p2"), { input: 200, partial: true }, 240],
  ] as const) {
    let journalRoot: string | null = null;
    // Twice from the state of before turn A: read alone, then with B.
    for (const rows of [a, pruned([...a, ...turn(20, "b", [b])])]) {
      const w = await fakeRuntime(listing(rows));
      if (journalRoot) Object.assign(w.store, { root: journalRoot });
      journalRoot ??= w.root;
      const tokenMark = { ...at([100, 0, 0, 0]), threadId: "thr_w" };
      addWorker(w.rt, w.store, { eventCursor: 5, tokenMark });
      await w.rt.processThread("s", "thr_w");
    }
    const lines = await journal(journalRoot as unknown as string);
    expect(lines).toMatchObject([
      { turnId: "a", input: 40 },
      { turnId: "b", ...line },
    ]);
    expect("covers" in lines[1]).toBe("covers" in line);
    const text = lines.map((l) => JSON.stringify(l)).join("\n");
    expect(tokenStats(`${text}\n${text}`, "agent", new Map(), Date.now(), 1).rows).toMatchObject([
      { input: sum, runs: 2, measured: 2 },
    ]);
  }
});

test("a turn whose report was gone stays pending until the counter grows", async () => {
  const asked = (seq: number, model: string) => ({
    seq,
    type: "client/turn/requested",
    scope: { kind: "thread" },
    data: { target: { kind: "new-turn" }, input: [], execution: { model } },
  });
  const a = [asked(10, "m1"), ...turn(10, "a", [])];
  for (const [total, line] of [
    [170, { input: 70, turns: 2, covers: ["a"] }],
    [30, { input: 30, partial: true }],
  ] as const) {
    const b = [
      asked(20, "m2"),
      ...turn(20, "b", [report(inside, [total, 0, 0, 0], [30, 0, 0, 0])]),
    ];
    // A ended, B runs and has not reported.
    const events = [...a, ...b.slice(0, 2)];
    const { rt, store, root } = await fakeRuntime(listing(events));
    const tokenMark = { ...at([100, 0, 0, 0]), threadId: "thr_w" };
    addWorker(rt, store, { eventCursor: 5, tokenMark });
    await rt.processThread("s", "thr_w");
    expect(store.require("s").tasks.tasks.at(-1)?.tokenMark).toMatchObject({
      turn: "a",
      pending: ["a"],
    });
    events.push(...b.slice(2));
    await rt.processThread("s", "thr_w");
    const lines = await journal(root);
    expect(lines).toMatchObject([
      { turnId: "a", model: "m1", usage: "none" },
      { turnId: "b", model: "m2", ...line },
    ]);
    expect("covers" in lines[1]).toBe("covers" in line);
  }
});

test("the desk keeps the counter between reads and names the provider and model", async () => {
  const events: EventRowLike[] = [];
  const { rt, store, root } = await fakeRuntime(listing(events));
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
  expect(await journal(root)).toMatchObject([
    { kind: "desk-turn", provider: "codex", model: "m1", ...used([100, 3000, 0, 30]) },
    { kind: "desk-turn", provider: "codex", model: "m2", ...used([60, 4000, 0, 40]) },
  ]);
});

test("a worker's line names its provider and the model of the turn", async () => {
  const events: EventRowLike[] = [];
  const { rt, store, root } = await fakeRuntime(listing(events));
  addWorker(rt, store, {});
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
  expect(await journal(root)).toMatchObject([
    { kind: "worker-turn", provider: "p", model: "m", ...used([100, 3000, 0, 30]) },
    { kind: "worker-turn", provider: "p", model: "m2", ...used([60, 6000, 0, 60]) },
  ]);
});

/** The checker's waits, shorter. */
function quickWaits() {
  const wait = globalThis.setTimeout;
  const quick = ((run: () => void, ms = 0) => wait(run, ms / 20)) as typeof setTimeout;
  spyOn(globalThis, "setTimeout").mockImplementation(quick);
}

test("a check's turn writes its line before the archive: ended, stopped on a tool, timed out", async () => {
  const row = report(inside, [30, 300, 0, 9], [20, 200, 0, 8]);
  const whole = turn(0, "a", [row]);
  const scope = { kind: "turn", turnId: "a" };
  const tool = { type: "item/started", scope, data: { item: { type: "commandExecution" } } };
  let rows = whole;
  let stopped = false;
  let spawns = 0;
  const atArchive: number[] = [];
  const { rt, root } = await fakeRuntime({
    spawn: async () => ({ id: `thr_c${spawns++}` }),
    stop: async () => {
      stopped = true;
      return {};
    },
    archive: async () => {
      atArchive.push((await journal(root)).length);
      return {};
    },
    // The report of a stopped turn comes with the stop; its end never does.
    events: {
      list: async () =>
        rows.filter((r) => stopped || rows === whole || r.type !== "thread/tokenUsage/updated"),
    },
  });
  Object.assign(rt.settings, { verifierProvider: "codex", verifierModel: "check-model" });
  quickWaits();
  await runCheck(rt, "Is it fine?", "Agents · result check");
  rows = [...whole.slice(0, 2), { seq: 3, ...tool }];
  expect(await runPrompt(rt, "Is it fine?", "Agents · ban check")).toMatchObject({
    tool: "commandExecution",
  });
  await waitFor(() => atArchive.length === 2);
  stopped = false;
  rows = whole.slice(0, 2);
  rt.settings.verifierTimeoutSec = 0.1;
  expect(await runPrompt(rt, "Is it fine?", "Agents · ban check")).toMatchObject({
    outage: "no answer in 0.1 s",
  });
  await waitFor(() => atArchive.length === 3);
  expect(atArchive).toEqual([1, 2, 3]);
  const line = { slug: null, kind: "check-turn", provider: "codex", model: "check-model" };
  expect(await journal(root)).toMatchObject(
    ["result check", "ban check", "ban check"].map((check, i) => ({
      ...{ ...line, check, threadId: `thr_c${i}`, turnId: "a" },
      ...used([30, 300, 0, 9]),
    })),
  );
});

test("a stopped check counts what the polling saw, and its answer waits for nothing", async () => {
  quickWaits();
  const never = () => new Promise<never>(() => {});
  const scope = { kind: "turn", turnId: "a" };
  const open = turn(0, "a", [report(inside, [140, 0, 0, 0], [40, 0, 0, 0])]).slice(0, 2);
  const tool = { type: "item/started", scope, data: { item: { type: "commandExecution" } } };
  const bare = [...open.slice(0, 1), { seq: 3, ...tool }];
  const cases = [
    { stop: async () => ({}), reread: () => Promise.reject(new Error("gone")) },
    { stop: async () => ({}), reread: never },
    { stop: never, reread: async () => bare },
  ];
  await Promise.all(
    cases.map(async ({ stop, reread }, i) => {
      let polls = 0;
      let archived = 0;
      const { rt, root } = await fakeRuntime({
        spawn: async () => ({ id: `thr_s${i}` }),
        stop,
        archive: async () => {
          archived = (await journal(root)).length;
          return {};
        },
        // Seen once; the next read finds the tool and no report, then the check is stopped.
        events: { list: async () => [open, bare][polls++] ?? reread() },
      });
      Object.assign(rt.settings, { verifierProvider: "codex", verifierModel: "m" });
      rt.settings.verifierConcurrency = 3;
      expect(await runPrompt(rt, "Is it fine?", "Agents · ban check")).toMatchObject({
        tool: "commandExecution",
      });
      expect(await journal(root)).toEqual([]);
      await waitFor(() => archived > 0);
      expect(await journal(root)).toMatchObject([{ threadId: `thr_s${i}`, input: 140 }]);
    }),
  );
});

test("a covering line outside the window hides no line inside it", () => {
  const now = Date.parse("2026-12-23T12:00:00Z");
  const line = (at: string, turnId: string, more: object) =>
    JSON.stringify({
      ...{ at, slug: "s", kind: "worker-turn", threadId: "t", turnId, ...used([40, 0, 0, 0]) },
      ...more,
    });
  const a = line("2026-12-23T11:00:00Z", "a", {});
  for (const [at, input] of [
    ["2026-12-23T11:30:00Z", 70],
    ["2026-12-23T13:00:00Z", 40],
    ["2026-12-21T11:00:00Z", 40],
  ] as const) {
    const text = `${a}\n${line(at, "b", { input: 70, covers: ["a"] })}`;
    expect(tokenStats(text, "agent", new Map(), now, 1).rows).toMatchObject([{ input }]);
  }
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
