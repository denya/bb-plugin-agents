// B-172: the local metrics log: counts and codes only, a broken line skipped.
import { expect, test } from "bun:test";
import { appendFile, mkdtemp, readFile, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { METRICS_FILE, metric, readStats, statsText } from "./metrics.ts";

test("records are counted by kind; a broken line is skipped and reported; old lines fall out", async () => {
  const root = await mkdtemp(join(tmpdir(), "metrics-"));
  const now = Date.parse("2026-12-08T12:00:00Z");
  await metric(root, "s", { kind: "start", role: "worker", matter: true }, undefined, now);
  await metric(root, "s", { kind: "start", role: "worker" }, undefined, now);
  await metric(root, "s", { kind: "start", role: "front-desk" }, undefined, now);
  await metric(root, "s", { kind: "reuse", matter: true }, undefined, now);
  await metric(
    root,
    "s",
    { kind: "context", usedTokens: 40_000, window: 1_000_000 },
    undefined,
    now,
  );
  await metric(
    root,
    "s",
    { kind: "context", usedTokens: 60_000, window: 1_000_000 },
    undefined,
    now,
  );
  await metric(root, "s", { kind: "silent", wake: true }, undefined, now);
  await metric(root, "s", { kind: "refusal", check: "send", reason: "fail" }, undefined, now);
  await metric(root, "s", { kind: "refusal", check: "send", reason: "fail" }, undefined, now);
  await metric(root, "s", { kind: "refusal", check: "approval", reason: "outage" }, undefined, now);
  await metric(root, "s", { kind: "reuse", matter: false }, undefined, now - 10 * 86_400_000);
  await appendFile(join(root, METRICS_FILE), "{not json\n");
  const s = await readStats(root, 7, now);
  expect(s.broken).toBe(1);
  expect(s.starts).toEqual({ worker: 2, frontDesk: 1, matterWorker: 1 });
  expect(s.reuse).toEqual({ all: 1, matter: 1 });
  expect(s.reuseShare).toBe(0.33);
  expect(s.context).toEqual({ turns: 2, avg: 50_000, max: 60_000 });
  expect(s.silent).toEqual({ wake: 1, user: 0 });
  expect(s.refusals).toEqual({ "send:fail": 2, "approval:outage": 1 });
  expect(statsText(s)).toContain("1 broken lines skipped");
  // Only counts, codes, ids and times are written.
  const keys = new Set(
    (await readFile(join(root, METRICS_FILE), "utf8"))
      .split("\n")
      .filter((l) => l.startsWith('{"'))
      .flatMap((l) => Object.keys(JSON.parse(l))),
  );
  expect([...keys].sort()).toEqual(
    [
      "at",
      "check",
      "kind",
      "matter",
      "reason",
      "role",
      "slug",
      "usedTokens",
      "wake",
      "window",
    ].sort(),
  );
});

test("no file yet: zeros, not an error", async () => {
  const root = await mkdtemp(join(tmpdir(), "metrics-"));
  const s = await readStats(root);
  expect(s.lines).toBe(0);
  expect(statsText(s)).toContain("Refusals: none.");
});

// B-183 (AGT-186): probe checks and runs per routine, quiet share, waits, cost.
test("B-183: probe lines per routine: checks, changes, runs, quiet share, waits, cost; a broken line is skipped", async () => {
  const root = await mkdtemp(join(tmpdir(), "metrics-"));
  const now = Date.parse("2026-12-08T12:00:00Z");
  const m = (ev: Parameters<typeof metric>[2]) => metric(root, "s", ev, undefined, now);
  await m({ kind: "probe-check", routine: "rt_aaaaaaaa", outcome: "quiet" });
  await m({ kind: "probe-check", routine: "rt_aaaaaaaa", outcome: "held", wait: "settle" });
  await m({ kind: "probe-check", routine: "rt_aaaaaaaa", outcome: "held", wait: "owner" });
  await m({ kind: "probe-check", routine: "rt_aaaaaaaa", outcome: "fired" });
  await m({
    kind: "probe-run",
    routine: "rt_aaaaaaaa",
    outcome: "quiet",
    desk: false,
    tokens: 9000,
    cost: { amount: 0.25, currency: "USD" },
  });
  await m({
    kind: "probe-run",
    routine: "rt_aaaaaaaa",
    cause: "poke",
    outcome: "reported",
    desk: true,
  });
  await appendFile(
    join(root, METRICS_FILE),
    '{"at":"2026-12-08T12:00:00.000Z","slug":"s","kind":"probe-run"}\n',
  );
  await appendFile(join(root, METRICS_FILE), "{broken\n");
  const s = await readStats(root, 7, now);
  expect(s.broken).toBe(2);
  expect(s.probes.rt_aaaaaaaa).toMatchObject({
    checks: 4,
    changes: 3,
    runs: 2,
    quiet: 1,
    desk: 1,
    waits: { settle: 1, owner: 1, cap: 0 },
    tokens: 9000,
    tokenRuns: 1,
    cost: { USD: 0.25 },
  });
  const text = statsText(s, { rt_aaaaaaaa: "Seller: Buyers" });
  expect(text).toContain("Probe routines:");
  expect(text).toContain(
    "«Seller: Buyers» (rt_aaaaaaaa): 4 checks, 3 with changes, 2 runs (1 by poke, 50 % quiet",
  );
  expect(text).toContain("waits: 1 settle, 1 user writing, 0 caps; cost 0.25 USD (1 runs unknown)");
  expect(text).toContain("2 broken lines skipped");
});

test("B-183: probe metric lines carry no text field", async () => {
  const src = await readFile(join(import.meta.dir, "metrics.ts"), "utf8");
  const probeTypes = src.slice(
    src.indexOf('kind: "probe-check"'),
    src.indexOf("export type MetricLine"),
  );
  expect(probeTypes).not.toMatch(/\b(text|title|message|name|content|body)\??:/);
});

test("B-034: desk turns by kind with their tokens", async () => {
  const root = await mkdtemp(join(tmpdir(), "metrics-"));
  const now = Date.parse("2026-12-08T12:00:00Z");
  const m = (ev: Parameters<typeof metric>[2]) => metric(root, "s", ev, undefined, now);
  await m({
    kind: "desk-turn",
    wake: true,
    silent: true,
    cacheRead: 100_000,
    cacheWrite: 0,
    input: 5,
    output: 20,
  });
  await m({
    kind: "desk-turn",
    wake: true,
    silent: true,
    cacheRead: 0,
    cacheWrite: 98_000,
    input: 5,
    output: 20,
  });
  await m({
    kind: "desk-turn",
    wake: false,
    silent: false,
    cacheRead: 90_000,
    cacheWrite: 3_000,
    input: 10,
    output: 400,
  });
  const s = await readStats(root, 7, now);
  expect(s.desk["wake silent"]).toEqual({
    turns: 2,
    cacheRead: 100_000,
    cacheWrite: 98_000,
    input: 10,
    output: 40,
  });
  expect(s.desk.message).toEqual({
    turns: 1,
    cacheRead: 90_000,
    cacheWrite: 3_000,
    input: 10,
    output: 400,
  });
  expect(statsText(s)).toContain("- wake silent: 2 turns, 98000 / 100000 / 10 / 40");
});

test("metrics close a month without losing any rows and a 40-day query reads both files", async () => {
  const root = await mkdtemp(join(tmpdir(), "metrics-"));
  const active = join(root, METRICS_FILE);
  const event = { kind: "start", role: "worker" } as const;
  const before = Date.parse("2026-03-31T23:59Z");
  const after = Date.parse("2026-04-01T00:01Z");
  await metric(root, "s", event, undefined, before);
  await appendFile(active, "broken row\n");
  const previous = await readFile(active, "utf8");
  await Promise.all([
    metric(root, "s", event, undefined, after),
    metric(root, "s", event, undefined, after),
  ]);
  expect(await readFile(join(root, "metrics-2026-03.jsonl"), "utf8")).toBe(previous);
  expect((await readFile(active, "utf8")).trim().split("\n")).toHaveLength(2);
  expect(await readStats(root, 40, after)).toMatchObject({ lines: 3, broken: 1 });
});

test("rotation keeps the active log if an archive name already points to it by symlink", async () => {
  const root = await mkdtemp(join(tmpdir(), "metrics-"));
  const active = join(root, METRICS_FILE);
  const warnings: string[] = [];
  const event = { kind: "start", role: "worker" } as const;
  const jan = Date.parse("2026-01-31T23:59Z");
  const feb = Date.parse("2026-02-01T00:01Z");
  await metric(root, "s", event, undefined, jan);
  await symlink(METRICS_FILE, join(root, "metrics-2026-01.jsonl"));
  await metric(root, "s", event, (warning) => warnings.push(warning), feb);
  expect(warnings).toHaveLength(1);
  expect((await readFile(active, "utf8")).trim().split("\n")).toHaveLength(2);
  expect(await readStats(root, 40, feb)).toMatchObject({ lines: 2, broken: 0 });
});

test("AGT-577: the stats say how much work one message of the user leads to", async () => {
  const root = await mkdtemp(join(tmpdir(), "agents-metrics-"));
  const warn = () => undefined;
  const open = (root_?: string) =>
    metric(root, "a", { kind: "request", ev: "open", ...(root_ ? { root: root_ } : {}) }, warn);
  const start = (task: string, root_?: string) =>
    metric(
      root,
      "a",
      { kind: "start", role: "worker", task, ...(root_ ? { root: root_ } : {}) },
      warn,
    );
  await start("t_1", "m_1");
  // The same work started again on another model is one work.
  await start("t_1", "m_1");
  await open("m_1");
  await start("t_2", "m_1");
  await start("t_3", "m_2");
  await open("x_1");
  await start("t_4");
  expect(statsText(await readStats(root))).toContain(
    "Work per user message: 2 messages started work; works and requests per message: median 2, max 3; 1 with three or more. With no user message recorded: 2.",
  );
});
