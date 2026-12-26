/**
 * B-172: a local metrics log. One append-only JSONL file under the agents
 * folder; counts, sizes and reason codes only, never message text, never
 * sent anywhere. `bb agents stats` reads it.
 */
import { constants } from "node:fs";
import { link, lstat, open, readdir, readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { sha256 } from "./ids.ts";
import type { CountedTurn, TurnUsage } from "./tokenUsage.ts";
import type { RefusalCode } from "./toolGate.ts";

export type MetricOrigin = "user" | "agent" | "routine" | "thread" | "cli" | "unknown";

/** B-223: a redirect pair (receiver → the agent it named) as a code, never names. */
export const pairCode = (from: string, to: string): string =>
  `p_${sha256(`${from}>${to}`).slice(0, 8)}`;

type TokenCounts = (TurnUsage & { partial?: true }) | { usage: "none" };
type TokenMetric = {
  cost?: { currency: string; amount: number };
  /** AGT-631: what the turn ran on; null when unknown, absent on older lines. */
  provider?: string | null;
  model?: string | null;
  /** The turn it is, in BB: a line that repeats one is dropped (turnRepeats). */
  threadId?: string;
  turnId?: string | null;
  /** This many turns in one line, when BB kept only the last one's report. */
  turns?: number;
  covers?: string[];
};

/** The token fields of a counted turn's line. */
export function tokenFields(threadId: string, t: CountedTurn): TokenCounts & TokenMetric {
  return {
    threadId,
    turnId: t.turnId,
    ...(t.covers.length ? { turns: t.covers.length + 1, covers: t.covers } : {}),
    ...(t.usage ?? { usage: "none" as const }),
    ...(t.usage && t.partial ? { partial: true as const } : {}),
  };
}

export type MetricEvent =
  | {
      kind: "start";
      role: "worker" | "front-desk";
      matter?: boolean;
      root?: string;
      task?: string;
      overlap?: true;
    }
  | { kind: "reuse"; matter: boolean; card?: boolean; root?: string; task?: string; overlap?: true }
  | { kind: "context"; usedTokens: number; window: number }
  | { kind: "silent"; wake: boolean }
  /** AGT-448: a wake reply that only retold a full result card, not published. */
  | {
      kind: "dup-wake";
      rows: number;
      rowsCovered: number;
      nums: number;
      numsCovered: number;
      chars: number;
    }
  /** AGT-448 / AGT-647: a published wake reply about a result card; anchor coverage and copied table rows counted. */
  | {
      kind: "wake-reply";
      compacted: boolean;
      carries: boolean;
      anchors: number;
      covered: number;
      chars: number;
      tableRowsFromCard: number;
    }
  | {
      kind: "refusal";
      /** B-219: `handoff` is a worker's result another agent's checks sent back; `tool` a front-desk tool's pre-check. */
      check: "send" | "approval" | "handoff" | "tool" | "ledger";
      reason:
        | "fail"
        | "outage"
        | "duplicate"
        /** AGT-103: the turn, the thread or its owner changed while a check ran. */
        | "moved"
        | "match"
        /** AGT-577: work on the same card for the same message goes on already. */
        | "card"
        /** AGT-644: the user replied to work that still goes on. */
        | "reply"
        | RefusalCode
        | "refused"
        | "undeliverable"
        | "routine"
        | "cycle"
        | "redirect";
    }
  /** B-220: one step of a request between agents (codes and counts only). */
  | {
      kind: "request";
      ev:
        | "open"
        | "refused"
        | "redirect"
        | "nudge"
        | "resolve"
        | "late"
        | "illegal"
        | "sink-missed";
      origin?: string;
      resolution?: string;
      reason?: string;
      targets?: number;
      ms?: number;
      /** B-223, ev "redirect": pairCode(receiver, named agent). */
      pair?: string;
      /** AGT-577, ev "open": the message of the user it comes from, as a code (rootMetric). */
      root?: string;
      /** AGT-577, ev "open": sent though work on its card went on, with a reason. */
      overlap?: true;
    }
  /** B-034: a finished front-desk turn and its reported tokens. */
  | ({
      kind: "desk-turn";
      origin?: MetricOrigin;
      circle?: string | null;
      wake: boolean;
      silent: boolean;
    } & TokenCounts &
      TokenMetric)
  /** AGT-240: a finished worker turn, including those BB could not measure. */
  | ({
      kind: "worker-turn";
      task: string;
      turnId: string;
      origin: MetricOrigin;
      circle: string | null;
    } & TokenCounts &
      TokenMetric)
  /** AGT-631: the turn of a hidden check thread; `check` is its name. */
  | ({ kind: "check-turn"; check: string } & TokenCounts & TokenMetric)
  /** B-183: one probe check that read its sources (ids and codes only). */
  | {
      kind: "probe-check";
      routine: string;
      outcome: "quiet" | "changed" | "waiting" | "held" | "fired" | "failed";
      /** Why a run waited: the settle window, the user writing, or a run cap. */
      wait?: "settle" | "owner" | "cap" | "gap";
    }
  /** B-183: one probe-started run that ended. */
  | {
      kind: "probe-run";
      routine: string;
      /** What started it: the clock's check or a poke from outside. */
      cause?: "clock" | "poke";
      outcome: "reported" | "quiet" | "question" | "failed";
      /** It woke the agent's front desk (a turn on the agent's own model). */
      desk: boolean;
      /** The worker thread's context tokens at the end (occupancy, not a total) and its cost, when BB reports them. */
      tokens?: number;
      cost?: { amount: number; currency: string };
    };

/** `slug` is null for work no agent owns (a check). */
export type MetricLine = MetricEvent & { at: string; slug: string | null };

export const METRICS_FILE = "metrics.jsonl";

/** Appends one line; a failure is logged, never thrown. */
const ARCHIVE_NAME = /^metrics-(\d{4}-\d{2})\.jsonl$/;

interface MetricsWriter {
  month?: string;
  tail: Promise<unknown>;
}

const writers = new Map<string, MetricsWriter>();

function withMetricsFile<T>(root: string, run: (writer: MetricsWriter) => Promise<T>): Promise<T> {
  const writer = writers.get(root) ?? { tail: Promise.resolve() };
  writers.set(root, writer);
  const next = writer.tail.then(() => run(writer));
  writer.tail = next.catch(() => undefined);
  return next;
}

async function readFileIfPresent(path: string): Promise<string> {
  try {
    return await readFile(path, {
      encoding: "utf8",
      flag: constants.O_RDONLY | constants.O_NOFOLLOW,
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
}

function lastMonth(text: string): string | undefined {
  for (const raw of text.split("\n").reverse()) {
    if (!raw.trim()) continue;
    try {
      const row = JSON.parse(raw) as MetricLine | null;
      if (row && typeof row.at === "string" && Number.isFinite(Date.parse(row.at)))
        return new Date(row.at).toISOString().slice(0, 7);
    } catch {
      // Malformed rows are preserved in their original file.
    }
  }
}

async function rotateMetrics(path: string, archive: string): Promise<void> {
  const active = await lstat(path);
  if (!active.isFile()) throw new Error("The active metrics log is not a regular file.");
  try {
    // An exclusive link keeps the active log recoverable if the process stops here.
    await link(path, archive);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const prior = await lstat(archive);
    if (!prior.isFile() || active.ino !== prior.ino || active.dev !== prior.dev) throw error;
  }
  await unlink(path);
}

function appendMetric(
  root: string,
  line: MetricLine,
  warn: (message: string) => void,
): Promise<void> {
  return withMetricsFile(root, async (writer) => {
    const path = join(root, METRICS_FILE);
    const month = line.at.slice(0, 7);
    writer.month ??= lastMonth(await readFileIfPresent(path)) ?? month;
    if (writer.month < month) {
      // A file already bearing that name stays intact. The active log remains usable.
      await rotateMetrics(path, join(root, `metrics-${writer.month}.jsonl`)).catch((error) =>
        warn(`metrics rotation: ${String(error)}`),
      );
      writer.month = month;
    }
    const target = writer.month === month ? path : join(root, `metrics-${month}.jsonl`);
    const file = await open(
      target,
      constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW,
      0o600,
    );
    try {
      await file.appendFile(`${JSON.stringify(line)}\n`);
    } finally {
      await file.close();
    }
  });
}

export function metric(
  root: string,
  slug: string | null,
  ev: MetricEvent,
  warn: (m: string) => void = () => {},
  now = Date.now(),
): Promise<void> {
  const line: MetricLine = { at: new Date(now).toISOString(), slug, ...ev };
  return appendMetric(root, line, warn).catch((e) => warn(`metrics: ${String(e)}`));
}

type TurnEvent = Extract<MetricEvent, { kind: "desk-turn" | "worker-turn" | "check-turn" }>;

const turnKey = (threadId: unknown, turnId: unknown) => `${threadId ?? ""}/${turnId ?? ""}`;

/**
 * AGT-631: whether a turn's tokens are in the journal already: its line came twice
 * (a stop between the append and the state's save), or a later line of the same window
 * covers it.
 */
export function turnRepeats(
  text: string,
  since: number,
  until = Number.POSITIVE_INFINITY,
): (line: MetricLine) => boolean {
  const known = new Set<string>();
  for (const raw of text.split("\n")) {
    if (!raw.includes('"covers"')) continue;
    try {
      const line = JSON.parse(raw) as {
        at: string;
        threadId?: unknown;
        covers?: unknown;
      } | null;
      const at = Date.parse(line?.at ?? "");
      if (!(at >= since && at <= until)) continue;
      if (typeof line?.threadId === "string" && Array.isArray(line.covers))
        for (const id of line.covers) known.add(turnKey(line.threadId, id));
    } catch {
      // Counted as broken by the reader.
    }
  }
  return (line) => {
    if (!("threadId" in line) || typeof line.threadId !== "string") return false;
    const id = turnKey(line.threadId, line.turnId);
    if (known.has(id)) return true;
    known.add(id);
    return false;
  };
}

/** Writes the line of a turn once. */
export class TurnMetrics {
  private seen: Promise<Set<string>> | null = null;

  constructor(
    private readonly root: string,
    private readonly warn: (message: string) => void,
  ) {}

  async write(slug: string | null, ev: TurnEvent): Promise<void> {
    try {
      this.seen ??= this.load().catch((error) => {
        this.seen = null;
        throw error;
      });
      const seen = await this.seen;
      const id = ev.turnId ? turnKey(ev.threadId, ev.turnId) : null;
      // An older line names its turn only.
      if (id && (seen.has(id) || seen.has(turnKey("", ev.turnId)))) return;
      if (id) seen.add(id);
      try {
        const line: MetricLine = { at: new Date().toISOString(), slug, ...ev };
        await appendMetric(this.root, line, this.warn);
      } catch (error) {
        if (id) seen.delete(id);
        throw error;
      }
    } catch (error) {
      this.warn(`turn metrics: ${String(error)}`);
    }
  }

  private async load(): Promise<Set<string>> {
    const ids = new Set<string>();
    const text = await readMetricFiles(this.root);
    for (const raw of text.split("\n")) {
      if (!raw.trim()) continue;
      try {
        const line = JSON.parse(raw) as MetricLine | null;
        if (line && "turnId" in line && typeof line.turnId === "string")
          ids.add(turnKey(line.threadId, line.turnId));
      } catch {
        // A broken JSONL line carries no usable id.
      }
    }
    return ids;
  }
}

type TurnSums = TurnUsage & { turns: number };

function addTurn(to: Record<string, TurnSums>, key: string, l: TokenCounts & TokenMetric): void {
  const d = to[key] ?? { turns: 0, cacheRead: 0, cacheWrite: 0, input: 0, output: 0 };
  d.turns += l.turns ?? 1;
  if ("input" in l) {
    d.cacheRead += Number(l.cacheRead) || 0;
    d.cacheWrite += Number(l.cacheWrite) || 0;
    d.input += Number(l.input) || 0;
    d.output += Number(l.output) || 0;
  }
  to[key] = d;
}

const turnLines = (sums: Record<string, TurnSums>): string[] =>
  Object.entries(sums)
    .sort((a, b) => b[1].turns - a[1].turns)
    .map(
      ([k, d]) =>
        `- ${k}: ${d.turns} turns, ${d.cacheWrite} / ${d.cacheRead} / ${d.input} / ${d.output}`,
    );

export interface Stats {
  days: number;
  lines: number;
  broken: number;
  starts: { worker: number; frontDesk: number; matterWorker: number };
  reuse: { all: number; matter: number };
  /** Reuse of an existing thread out of all worker turns (reuse + worker starts). */
  reuseShare: number | null;
  context: { turns: number; avg: number | null; max: number | null };
  silent: { wake: number; user: number };
  refusals: Record<string, number>;
  /** B-034: desk turns by kind (wake / message × silent / not), tokens summed. */
  desk: Record<string, TurnSums>;
  /** AGT-631: turns of check threads by the check's name. */
  checks: Record<string, TurnSums>;
  /** AGT-631: turn lines known to miss a part of the turn's tokens. */
  partial: number;
  /** B-183: per routine id. */
  probes: Record<string, ProbeStats>;
  /** B-220: requests between agents. */
  requests: RequestStats;
  /**
   * AGT-577: works and requests one message of the user led to, sorted; `rootless`
   * counts starts and requests with no such message (older records, routines).
   */
  perMessage: { counts: number[]; rootless: number };
  /** AGT-577: works and requests that went on beside running work on their card. */
  overlaps: number;
}

export interface RequestStats {
  opened: number;
  /** Row 2: opens refused by a check, by code (blocked, cap, redirect-spent). */
  refused: Record<string, number>;
  /** By `resolution` or `resolution/reason`. */
  resolved: Record<string, number>;
  redirects: number;
  nudges: number;
  late: number;
  illegal: number;
  sinkMissed: number;
  /** B-223: redirects by pair code. */
  pairs: Record<string, number>;
  /** Time to resolve, ms, sorted. */
  ms: number[];
}

export interface ProbeStats {
  checks: number;
  changes: number;
  runs: number;
  pokes: number;
  quiet: number;
  questions: number;
  failed: number;
  desk: number;
  waits: { settle: number; owner: number; cap: number };
  tokens: number;
  /** Runs whose tokens BB reported. */
  tokenRuns: number;
  cost: Record<string, number>;
}

function probeOf(s: Stats, id: string): ProbeStats {
  const known = s.probes[id];
  if (known) return known;
  const p = newProbeStats();
  s.probes[id] = p;
  return p;
}

const newProbeStats = (): ProbeStats => ({
  checks: 0,
  changes: 0,
  runs: 0,
  pokes: 0,
  quiet: 0,
  questions: 0,
  failed: 0,
  desk: 0,
  waits: { settle: 0, owner: 0, cap: 0 },
  tokens: 0,
  tokenRuns: 0,
  cost: {},
});

function readMetricFiles(root: string, since?: number): Promise<string> {
  return withMetricsFile(root, async () => {
    const after = since === undefined ? "" : new Date(since).toISOString().slice(0, 7);
    const known = await readdir(root).catch((error) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    });
    const files = known.filter((name) => {
      const month = ARCHIVE_NAME.exec(name)?.[1];
      return month && month >= after;
    });
    files.push(METRICS_FILE);
    const texts = [];
    const seen = new Set<string>();
    for (const name of files) {
      const path = join(root, name);
      const file = await lstat(path).catch((error) => {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
      });
      if (!file?.isFile()) continue;
      const id = `${file.dev}:${file.ino}`;
      if (seen.has(id)) continue;
      seen.add(id);
      texts.push(await readFileIfPresent(path));
    }
    return texts.join("\n");
  });
}

export function readMetricsText(root: string, since?: number): Promise<string> {
  return readMetricFiles(root, since).catch(() => "");
}

export async function readStats(root: string, days = 7, now = Date.now()): Promise<Stats> {
  const since = now - days * 86_400_000;
  const text = await readMetricsText(root, since);
  const s: Stats = {
    days,
    lines: 0,
    broken: 0,
    starts: { worker: 0, frontDesk: 0, matterWorker: 0 },
    reuse: { all: 0, matter: 0 },
    reuseShare: null,
    context: { turns: 0, avg: null, max: null },
    silent: { wake: 0, user: 0 },
    refusals: {},
    desk: {},
    checks: {},
    partial: 0,
    probes: {},
    requests: {
      opened: 0,
      refused: {},
      resolved: {},
      redirects: 0,
      nudges: 0,
      late: 0,
      illegal: 0,
      sinkMissed: 0,
      pairs: {},
      ms: [],
    },
    perMessage: { counts: [], rootless: 0 },
    overlaps: 0,
  };
  let ctxSum = 0;
  const led = new Map<string, number>();
  const seenWorks = new Set<string>();
  const repeats = turnRepeats(text, since);
  const countRoot = (root: unknown) => {
    if (typeof root !== "string" || root.startsWith("x_")) s.perMessage.rootless += 1;
    else led.set(root, (led.get(root) ?? 0) + 1);
  };
  // A work started again (another model, a lost thread) or told more is the same work.
  const countWork = (l: { slug: string | null; root?: string; task?: string; overlap?: true }) => {
    const first = !l.task || !seenWorks.has(`${l.root}>${l.slug}/${l.task}`);
    if (l.overlap && first) s.overlaps += 1;
    const work = l.task ? `${l.root}>${l.slug}/${l.task}` : "";
    if (!work || !seenWorks.has(work)) countRoot(l.root);
    if (work) seenWorks.add(work);
  };
  for (const raw of text.split("\n")) {
    if (!raw.trim()) continue;
    let l: MetricLine;
    try {
      l = JSON.parse(raw) as MetricLine;
    } catch {
      s.broken += 1;
      continue;
    }
    if (!l || typeof l.at !== "string" || Date.parse(l.at) < since) continue;
    if (repeats(l)) continue;
    s.lines += 1;
    if ("partial" in l && l.partial) s.partial += 1;
    switch (l.kind) {
      case "start":
        if (l.role === "worker") {
          s.starts.worker += 1;
          if (l.matter) s.starts.matterWorker += 1;
          countWork(l);
        } else s.starts.frontDesk += 1;
        break;
      case "reuse":
        s.reuse.all += 1;
        if (l.matter) s.reuse.matter += 1;
        // Finished work that went on for another message is work of that message too.
        if (l.root) countWork(l);
        break;
      case "context":
        s.context.turns += 1;
        ctxSum += l.usedTokens;
        s.context.max = Math.max(s.context.max ?? 0, l.usedTokens);
        break;
      case "silent":
        if (l.wake) s.silent.wake += 1;
        else s.silent.user += 1;
        break;
      case "refusal": {
        const k = `${l.check}:${l.reason}`;
        s.refusals[k] = (s.refusals[k] ?? 0) + 1;
        break;
      }
      case "worker-turn":
        break;
      case "desk-turn": {
        addTurn(s.desk, `${l.wake ? "wake" : "message"}${l.silent ? " silent" : ""}`, l);
        break;
      }
      case "check-turn":
        addTurn(s.checks, l.check, l);
        break;
      case "request": {
        const q = s.requests;
        if (l.ev === "open") {
          q.opened += 1;
          countRoot(l.root);
          if (l.overlap) s.overlaps += 1;
        } else if (l.ev === "refused") {
          const k = l.reason ?? "?";
          q.refused[k] = (q.refused[k] ?? 0) + 1;
        } else if (l.ev === "redirect") {
          q.redirects += 1;
          if (typeof l.pair === "string") q.pairs[l.pair] = (q.pairs[l.pair] ?? 0) + 1;
        } else if (l.ev === "nudge") q.nudges += 1;
        else if (l.ev === "late") q.late += 1;
        else if (l.ev === "illegal") q.illegal += 1;
        else if (l.ev === "sink-missed") q.sinkMissed += 1;
        else if (l.ev === "resolve") {
          const k = `${l.resolution ?? "?"}${l.reason ? `/${l.reason}` : ""}`;
          q.resolved[k] = (q.resolved[k] ?? 0) + 1;
          if (typeof l.ms === "number" && Number.isFinite(l.ms)) q.ms.push(l.ms);
        } else s.broken += 1;
        break;
      }
      case "probe-check": {
        if (typeof l.routine !== "string") {
          s.broken += 1;
          break;
        }
        const p = probeOf(s, l.routine);
        p.checks += 1;
        if (l.outcome !== "quiet" && l.outcome !== "failed") p.changes += 1;
        if (l.wait === "settle" || l.wait === "owner") p.waits[l.wait] += 1;
        else if (l.wait === "cap" || l.wait === "gap") p.waits.cap += 1;
        break;
      }
      case "probe-run": {
        if (typeof l.routine !== "string") {
          s.broken += 1;
          break;
        }
        const p = probeOf(s, l.routine);
        p.runs += 1;
        if (l.cause === "poke") p.pokes += 1;
        if (l.outcome === "quiet") p.quiet += 1;
        else if (l.outcome === "question") p.questions += 1;
        else if (l.outcome === "failed") p.failed += 1;
        if (l.desk) p.desk += 1;
        if (typeof l.tokens === "number" && Number.isFinite(l.tokens)) {
          p.tokens += l.tokens;
          p.tokenRuns += 1;
        }
        if (l.cost && Number.isFinite(l.cost.amount))
          p.cost[l.cost.currency] = (p.cost[l.cost.currency] ?? 0) + l.cost.amount;
        break;
      }
      default:
        s.broken += 1;
    }
  }
  if (s.context.turns) s.context.avg = Math.round(ctxSum / s.context.turns);
  s.requests.ms.sort((a, b) => a - b);
  s.perMessage.counts = [...led.values()].sort((a, b) => a - b);
  const workerTurns = s.reuse.all + s.starts.worker;
  if (workerTurns) s.reuseShare = Math.round((s.reuse.all / workerTurns) * 100) / 100;
  return s;
}

/** B-183: one line per probe routine; `names` maps routine ids to titles. */
export function probeLines(s: Stats, names: Record<string, string> = {}): string[] {
  return Object.entries(s.probes)
    .sort((a, b) => b[1].runs - a[1].runs || b[1].checks - a[1].checks)
    .map(([id, p]) => {
      const quietShare = p.runs ? `${Math.round((p.quiet / p.runs) * 100)} % quiet` : "no runs";
      const cost = Object.entries(p.cost)
        .map(([cur, n]) => `${n.toFixed(2)} ${cur}`)
        .join(" + ");
      const spend = cost
        ? `cost ${cost}${p.tokenRuns < p.runs ? ` (${p.runs - p.tokenRuns} runs unknown)` : ""}`
        : p.tokenRuns
          ? `context at the end ${p.tokens} tokens over ${p.tokenRuns} runs, cost not reported`
          : "cost not reported";
      return `- ${names[id] ? `«${names[id]}» ` : ""}(${id}): ${p.checks} checks, ${p.changes} with changes, ${p.runs} runs (${p.pokes} by poke, ${quietShare}, ${p.questions} questions, ${p.failed} failed, ${p.desk} woke the agent), waits: ${p.waits.settle} settle, ${p.waits.owner} user writing, ${p.waits.cap} caps; ${spend}.`;
    });
}

export function statsText(s: Stats, names: Record<string, string> = {}): string {
  const ref = Object.entries(s.refusals)
    .sort((a, b) => b[1] - a[1])
    .map(([k, n]) => `${k} ${n}`)
    .join(", ");
  return [
    `Last ${s.days} days, ${s.lines} records${s.broken ? `, ${s.broken} broken lines skipped` : ""}.`,
    `New threads: ${s.starts.worker} workers (${s.starts.matterWorker} for a matter), ${s.starts.frontDesk} front desks.`,
    `Reused threads: ${s.reuse.all} (${s.reuse.matter} matters)${s.reuseShare === null ? "" : `, ${Math.round(s.reuseShare * 100)} % of worker turns`}.`,
    `Front-desk context: ${s.context.turns} turns, average ${s.context.avg ?? "–"} tokens, max ${s.context.max ?? "–"}.`,
    `Turns that ended silent: ${s.silent.wake} wakes, ${s.silent.user} user messages.`,
    `Refusals: ${ref || "none"}.`,
    ...(Object.keys(s.desk).length
      ? [
          "Front-desk turns by kind (tokens: cache write / cache read / input / output):",
          ...turnLines(s.desk),
        ]
      : []),
    ...(Object.keys(s.checks).length
      ? ["Check turns (tokens in the same order):", ...turnLines(s.checks)]
      : []),
    ...(s.partial ? [`Turn lines measured only in part: ${s.partial}.`] : []),
    ...perMessageLine(s.perMessage),
    ...overlapLine(s),
    ...requestLines(s.requests, names),
    ...(Object.keys(s.probes).length ? ["Probe routines:", ...probeLines(s, names)] : []),
  ].join("\n");
}

const pct = (sorted: number[], p: number) =>
  sorted.length
    ? (sorted[Math.min(sorted.length - 1, Math.floor((sorted.length * p) / 100))] ?? 0)
    : 0;
const mins = (ms: number) => `${Math.round(ms / 60_000)} min`;

/** AGT-577: how often running work on the same card was named, and gone beside anyway. */
function overlapLine(s: Stats): string[] {
  const named = s.refusals["ledger:card"] ?? 0;
  return named || s.overlaps
    ? [
        `Same message, same card: running work named in ${named} refusals; started or asked beside it with a reason: ${s.overlaps}.`,
      ]
    : [];
}

/** AGT-577: how much work one message of the user leads to; nothing recorded → no line. */
function perMessageLine({ counts, rootless }: Stats["perMessage"]): string[] {
  if (!counts.length && !rootless) return [];
  const mid = counts.length / 2;
  const median = Number.isInteger(mid)
    ? ((counts[mid - 1] ?? 0) + (counts[mid] ?? 0)) / 2
    : (counts[Math.floor(mid)] ?? 0);
  const many = counts.filter((n) => n >= 3).length;
  return [
    `Work per user message: ${counts.length} messages started work${counts.length ? `; works and requests per message: median ${median}, max ${counts.at(-1)}; ${many} with three or more` : ""}. With no user message recorded: ${rootless}.`,
  ];
}

/** B-220: requests between agents, by outcome; none → no lines. */
export function requestLines(q: RequestStats, names: Record<string, string> = {}): string[] {
  const total = Object.values(q.resolved).reduce((a, b) => a + b, 0);
  const refused = Object.entries(q.refused)
    .sort((a, b) => b[1] - a[1])
    .map(([k, n]) => `${k} ${n}`)
    .join(", ");
  if (!q.opened && !total && !refused && !q.redirects && !q.nudges && !q.late) return [];
  const by = Object.entries(q.resolved)
    .sort((a, b) => b[1] - a[1])
    .map(([k, n]) => `${k} ${n}`)
    .join(", ");
  const returned = (r: string) => q.resolved[`returned/${r}`] ?? 0;
  return [
    `Requests between agents: ${q.opened} opened, ${total} resolved${by ? ` (${by})` : ""}${refused ? `; not sent: ${refused}` : ""}.`,
    `- redirects ${q.redirects}; returns at the hop limit ${returned("redirect-spent")}, no reply ${returned("no-reply")}, work expired ${returned("work-expired")}; nudges ${q.nudges}; late results ${q.late}${q.illegal ? `; ignored events ${q.illegal}` : ""}${q.sinkMissed ? `; outcomes with no sink ${q.sinkMissed}` : ""}.`,
    ...(q.ms.length
      ? [`- time to resolve: p50 ${mins(pct(q.ms, 50))}, p90 ${mins(pct(q.ms, 90))}.`]
      : []),
    ...(Object.keys(q.pairs).length
      ? [
          `- top redirect pairs: ${Object.entries(q.pairs)
            .sort((a, b) => b[1] - a[1])
            .slice(0, 5)
            .map(([k, n]) => `${names[k] ?? k} ${n}`)
            .join(", ")}.`,
        ]
      : []),
  ];
}
