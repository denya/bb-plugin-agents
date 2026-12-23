import { type MetricLine, turnRepeats } from "./metrics.ts";
import type { TurnUsage } from "./tokenUsage.ts";

const origins = ["user", "agent", "routine", "other"] as const;
type Origin = (typeof origins)[number];
export type TokenGrouping = "agent" | "circle" | "model";
/** AGT-631: checks belong to no agent and no circle; they get a row of their own. */
const CHECKS = "check:";

interface TokenGroup extends TurnUsage {
  id: string | null;
  runs: number;
  measured: number;
  /** Lines known to miss a part of their turn's tokens. */
  partial: number;
  byOrigin: Record<Origin, number>;
  cost: Record<string, number>;
}

export function tokenStats(
  lines: string,
  by: TokenGrouping,
  names: ReadonlyMap<string, string>,
  now: number,
  days: number,
) {
  const groups = new Map<string | null, TokenGroup>();
  const since = now - days * 86_400_000;
  let broken = 0;
  const repeats = turnRepeats(lines, since, now);
  for (const raw of lines.split("\n")) {
    if (!raw.trim()) continue;
    let line: MetricLine | null;
    try {
      line = JSON.parse(raw);
    } catch {
      broken += 1;
      continue;
    }
    if (
      !line ||
      (line.kind !== "desk-turn" && line.kind !== "worker-turn" && line.kind !== "check-turn")
    )
      continue;
    const at = Date.parse(line.at);
    if (!Number.isFinite(at) || at < since || at > now || repeats(line)) continue;
    const id =
      by === "model"
        ? line.provider && line.model && `${line.provider}/${line.model}`
        : line.kind === "check-turn"
          ? CHECKS
          : by === "agent"
            ? line.slug
            : line.circle;
    const key = typeof id === "string" ? id : null;
    const group = groups.get(key) ?? {
      id: key,
      runs: 0,
      measured: 0,
      partial: 0,
      cacheRead: 0,
      cacheWrite: 0,
      input: 0,
      output: 0,
      byOrigin: { user: 0, agent: 0, routine: 0, other: 0 },
      cost: {},
    };
    groups.set(key, group);
    const turns = line.turns ?? 1;
    group.runs += turns;
    if ("input" in line && Number.isFinite(line.input)) {
      group.measured += turns;
      if (line.partial) group.partial += 1;
      const origin = line.kind === "check-turn" ? null : line.origin;
      const bucket =
        origin === "user" || origin === "agent" || origin === "routine" ? origin : "other";
      const count = (value: number) => (Number.isFinite(value) && value >= 0 ? value : 0);
      group.cacheRead += count(line.cacheRead);
      group.cacheWrite += count(line.cacheWrite);
      group.input += count(line.input);
      group.output += count(line.output);
      group.byOrigin[bucket] += count(line.input) + count(line.output) + count(line.cacheWrite);
    }
    const cost = line.cost;
    if (
      cost &&
      /^[A-Z]{3}$/.test(cost.currency) &&
      Number.isFinite(cost.amount) &&
      cost.amount >= 0
    )
      group.cost[cost.currency] = (group.cost[cost.currency] ?? 0) + cost.amount;
  }
  const rows = [...groups.values()].map(({ byOrigin, ...group }) => {
    const total = group.cacheWrite + group.input + group.output;
    const name =
      group.id === CHECKS
        ? "Checks"
        : group.id
          ? (names.get(group.id) ?? group.id)
          : "Unassigned or unknown";
    let shares: Record<Origin, number> | null = null;
    if (total > 0) {
      const exact = origins.map((origin) => ({
        origin,
        percent: (100 * byOrigin[origin]) / total,
      }));
      const rounded = { user: 0, agent: 0, routine: 0, other: 0 };
      for (const { origin, percent } of exact) rounded[origin] = Math.floor(percent);
      const left = 100 - Object.values(rounded).reduce((sum, share) => sum + share, 0);
      exact.sort((a, b) => (b.percent % 1) - (a.percent % 1));
      for (const { origin } of exact.slice(0, left)) rounded[origin] += 1;
      shares = rounded;
    }
    return { ...group, name, total, shares };
  });
  rows.sort((a, b) => b.total - a.total || a.name.localeCompare(b.name));
  return { by, days, rows, broken };
}

export function tokenStatsText(stats: ReturnType<typeof tokenStats>): string {
  const lines = [`Token usage by ${stats.by} · last ${stats.days} days`];
  if (!stats.rows.length) lines.push("Insufficient data.");
  for (const row of stats.rows) {
    const shares = row.shares;
    lines.push(
      `${row.name}: ${row.total} tokens (input ${row.input}, output ${row.output}, cache write ${row.cacheWrite}); cache read ${row.cacheRead}; measured ${row.measured} of ${row.runs} runs${row.partial ? `; ${row.partial} lines partial` : ""}`,
      shares
        ? origins.map((origin) => `${origin} ${shares[origin]}%`).join(" · ")
        : "Insufficient data.",
    );
    const costs = Object.entries(row.cost);
    lines.push(
      costs.length
        ? costs.map(([currency, amount]) => `${amount.toPrecision(6)} ${currency}`).join(" · ")
        : "Cost not reported.",
    );
  }
  if (stats.broken) lines.push(`${stats.broken} broken lines skipped.`);
  return lines.join("\n");
}
