/**
 * B-172: a local metrics log. One append-only JSONL file under the agents
 * folder; counts, sizes and reason codes only, never message text, never
 * sent anywhere. `bb agents stats` reads it.
 */
import { appendFile, readFile } from "node:fs/promises";
import { join } from "node:path";

export type MetricEvent =
  | { kind: "start"; role: "worker" | "front-desk"; matter?: boolean }
  | { kind: "reuse"; matter: boolean }
  | { kind: "context"; usedTokens: number; window: number }
  | { kind: "silent"; wake: boolean }
  | {
      kind: "refusal";
      check: "send" | "approval" | "followup";
      reason: "fail" | "outage" | "duplicate" | "match";
    };

export type MetricLine = MetricEvent & { at: string; slug: string };

export const METRICS_FILE = "metrics.jsonl";

/** Appends one line; a failure is logged, never thrown. */
export function metric(
  root: string,
  slug: string,
  ev: MetricEvent,
  warn: (m: string) => void = () => {},
  now = Date.now(),
): Promise<void> {
  const line: MetricLine = { at: new Date(now).toISOString(), slug, ...ev };
  return appendFile(join(root, METRICS_FILE), `${JSON.stringify(line)}\n`).catch((e) =>
    warn(`metrics: ${String(e)}`),
  );
}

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
}

export async function readStats(root: string, days = 7, now = Date.now()): Promise<Stats> {
  let text = "";
  try {
    text = await readFile(join(root, METRICS_FILE), "utf8");
  } catch {
    text = "";
  }
  const since = now - days * 86_400_000;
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
  };
  let ctxSum = 0;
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
    s.lines += 1;
    switch (l.kind) {
      case "start":
        if (l.role === "worker") {
          s.starts.worker += 1;
          if (l.matter) s.starts.matterWorker += 1;
        } else s.starts.frontDesk += 1;
        break;
      case "reuse":
        s.reuse.all += 1;
        if (l.matter) s.reuse.matter += 1;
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
      default:
        s.broken += 1;
    }
  }
  if (s.context.turns) s.context.avg = Math.round(ctxSum / s.context.turns);
  const workerTurns = s.reuse.all + s.starts.worker;
  if (workerTurns) s.reuseShare = Math.round((s.reuse.all / workerTurns) * 100) / 100;
  return s;
}

export function statsText(s: Stats): string {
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
    "Cache reads and writes: BB's thread events carry no cache counts, so they are not recorded.",
  ].join("\n");
}
