// AGT-631: what one turn used, from BB's thread/tokenUsage/updated rows. The
// providers fill `last` differently (the whole turn, or one model request), and BB
// keeps only a thread's newest row, so a turn's requests cannot be added up after
// the fact. `total` is a running counter for all of them: a turn is its growth.

export interface TurnUsage {
  cacheRead: number;
  cacheWrite: number;
  /** Input the provider did not take from or write to its cache. */
  input: number;
  output: number;
}

/** A thread's running counter as it stood after the event `seq`. */
export interface TokenMark extends TurnUsage {
  seq: number;
  /** The provider's own thread: a new one counts from zero. */
  thread: string | null;
}

/** The counter of a thread that has not run a turn yet. */
export const NO_TOKENS: TokenMark = {
  seq: 0,
  thread: null,
  cacheRead: 0,
  cacheWrite: 0,
  input: 0,
  output: 0,
};

const KEYS = ["cacheRead", "cacheWrite", "input", "output"] as const;

const rec = (v: unknown): Record<string, unknown> =>
  v !== null && typeof v === "object" ? (v as Record<string, unknown>) : {};
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const measured = (c: Record<string, unknown>) =>
  typeof c.inputTokens === "number" || typeof c.outputTokens === "number";

/** Whether the counts' own sum says that `inputTokens` already holds the cached ones. */
function cacheInInput(c: Record<string, unknown>): boolean {
  const cached = num(c.cachedInputTokens);
  const bare = num(c.inputTokens) + num(c.outputTokens);
  const reasoning = num(c.reasoningOutputTokens);
  const sums = (n: number) => c.totalTokens === n || c.totalTokens === n + reasoning;
  return cached > 0 && !sums(bare + cached) && sums(bare);
}

function counts(c: Record<string, unknown>, inside: boolean): TurnUsage {
  const cacheRead = num(c.cacheReadInputTokens ?? c.cachedInputTokens);
  const cacheWrite = num(c.cacheWriteInputTokens);
  const input = num(c.inputTokens);
  return {
    cacheRead,
    cacheWrite,
    input: inside ? Math.max(0, input - cacheRead - cacheWrite) : input,
    output: num(c.outputTokens),
  };
}

const each = (f: (key: (typeof KEYS)[number]) => number): TurnUsage => ({
  cacheRead: f("cacheRead"),
  cacheWrite: f("cacheWrite"),
  input: f("input"),
  output: f("output"),
});

export const addUsage = (a: TurnUsage, b: TurnUsage): TurnUsage => each((k) => a[k] + b[k]);

/**
 * What a usage row adds to the counter `before` it, and the counter after it.
 * `before` is undefined when the thread ran earlier turns nobody counted: the row's
 * `last` is then all that is surely this turn's. `mark` is null for a row without a
 * `total`; its `last` stands for the whole turn.
 */
export function usageStep(
  data: unknown,
  seq: number,
  before: TokenMark | undefined,
): { used: TurnUsage; mark: TokenMark | null } | null {
  const row = rec(data);
  const usage = rec(row.tokenUsage);
  const rawLast = rec(usage.last);
  const rawTotal = rec(usage.total);
  const inside = cacheInInput(rawTotal) || cacheInInput(rawLast);
  const last = measured(rawLast) ? counts(rawLast, inside) : null;
  if (!measured(rawTotal)) return last && { used: last, mark: null };
  const total = counts(rawTotal, inside);
  const thread = typeof row.providerThreadId === "string" ? row.providerThreadId : null;
  const mark = { seq, thread, ...total };
  if (!before) return { used: last ?? each(() => 0), mark };
  if (before.thread === thread) {
    const grown = each((k) => total[k] - before[k]);
    // The same report again (a provider repeats it on resume or with its limits).
    if (KEYS.every((k) => grown[k] === 0)) return { used: grown, mark };
    // A counter that went on grew by its last request at least.
    if (KEYS.every((k) => grown[k] >= Math.max(0, last?.[k] ?? 0))) return { used: grown, mark };
  }
  // Another provider thread, or its process started again: it counted from zero.
  return { used: total, mark };
}
