// AGT-631: what turns used, from BB's thread/tokenUsage/updated rows. The providers
// fill `last` differently (the whole turn, or one model request), and BB keeps only a
// thread's newest row, so a turn's requests cannot be added up after the fact. `total`
// is a running counter for all of them: a turn is its growth.
//
// Known limits, where the reports hold nothing to decide by: a counter that started again
// from zero and then passed every old value within one turn looks like one that went on (the
// turn is short by the old values), and one that came to exactly the old values over several
// reports looks like the old report repeated (the turn counts nothing).

import type { EventRowLike } from "./turns.ts";

export interface TurnUsage {
  cacheRead: number;
  cacheWrite: number;
  /** Input the provider did not take from or write to its cache. */
  input: number;
  output: number;
}

/** How far a BB thread is counted; moves on its own, not with the delivery cursor. */
export interface TokenMark {
  /** The BB thread. */
  threadId: string;
  /** The last counted turn and the seq of its end. */
  turn: string | null;
  seq: number;
  /** The provider's own thread: a new one counts from zero. */
  session: string | null;
  /** The thread's counter then; null when it is not known. */
  total: TurnUsage | null;
}

export interface CountedTurn {
  turnId: string;
  seq: number;
  /** Null: BB has no report. */
  usage: TurnUsage | null;
  /** Earlier turns inside `usage`: their own reports were gone when it was read. */
  covers: string[];
  /** `usage` is known to miss a part. */
  partial: boolean;
}

const KEYS = ["cacheRead", "cacheWrite", "input", "output"] as const;
const each = (f: (key: (typeof KEYS)[number]) => number): TurnUsage => ({
  cacheRead: f("cacheRead"),
  cacheWrite: f("cacheWrite"),
  input: f("input"),
  output: f("output"),
});
const add = (a: TurnUsage | null, b: TurnUsage): TurnUsage => each((k) => (a?.[k] ?? 0) + b[k]);

/** The mark of a thread that has not run a turn yet. */
export const unstarted = (threadId: string): TokenMark => ({
  threadId,
  turn: null,
  seq: 0,
  session: null,
  total: each(() => 0),
});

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

function report(data: unknown) {
  const row = rec(data);
  const usage = rec(row.tokenUsage);
  const [last, total] = [rec(usage.last), rec(usage.total)];
  const inside = cacheInInput(total) || cacheInInput(last);
  return {
    session: typeof row.providerThreadId === "string" ? row.providerThreadId : null,
    last: measured(last) ? counts(last, inside) : null,
    total: measured(total) ? counts(total, inside) : null,
  };
}

const turnOf = (row: EventRowLike) =>
  row.scope?.kind === "turn" ? (row.scope.turnId ?? null) : null;
const rootStart = (row: EventRowLike) =>
  row.type === "turn/started" && (rec(row.data).parentToolCallId ?? null) === null;

/** The mark at `cursor` from a report BB still has, for a thread nobody counted so far. */
export function retainedMark(
  rows: readonly EventRowLike[],
  threadId: string,
  cursor: number,
): TokenMark {
  const mark: TokenMark = { threadId, turn: null, seq: cursor, session: null, total: null };
  const roots = new Set(rows.filter(rootStart).map(turnOf));
  for (const row of rows) {
    if (row.type !== "thread/tokenUsage/updated" || row.seq > cursor) continue;
    if (!roots.has(turnOf(row))) continue;
    const { session, total } = report(row.data);
    if (total) Object.assign(mark, { session, total });
  }
  return mark;
}

/**
 * The turns in `rows` (ascending) that `from` has not counted yet, and the mark after
 * them. `open`: what BB reports so far of a turn that has not ended.
 */
export function countTurns(
  rows: readonly EventRowLike[],
  from: TokenMark,
): { turns: CountedTurn[]; open: CountedTurn | null; mark: TokenMark } {
  let mark = from;
  let { session, total } = from;
  let turns: CountedTurn[] = [];
  /** Started and not yet measured: the next growth of the counter holds them. */
  let waiting: string[] = [];
  let current: { id: string; repeated: TurnUsage | null } | null = null;
  let used: TurnUsage | null = null;
  let covering = false;
  let partial = false;

  const read = (data: unknown) => {
    const next = report(data);
    if (!next.total) {
      // No counter: the report stands for its turn.
      if (next.last) used = next.last;
      return;
    }
    const now = next.total;
    const before = total;
    const last = next.last ?? each(() => 0);
    let grown = now;
    if (!before) {
      // Turns nobody counted ran before: only `last` is surely this turn's.
      grown = last;
      if (KEYS.some((k) => now[k] !== last[k])) partial = true;
    } else {
      const growth = each((k) => now[k] - before[k]);
      const same = session === next.session || session === null;
      if (same && KEYS.every((k) => growth[k] === 0)) {
        // The old report again, or a process that started again and used as much. A provider
        // does repeat it when a turn opens, and such a turn may end there: only a counter
        // that holds nothing but its last report can be a new one. Judged at the turn's end.
        if (current && !used && KEYS.every((k) => now[k] === last[k])) current.repeated = now;
        grown = growth;
      } else if (same && KEYS.every((k) => growth[k] >= Math.max(0, last[k]))) grown = growth;
      // Another provider thread, or its process started again: it counted from zero.
      // What unmeasured turns used before that is lost.
      else if (waiting.length > 1) partial = true;
      covering = true;
    }
    used = add(used, grown);
    ({ session } = next);
    total = now;
  };
  const counted = (id: string, seq: number): CountedTurn => {
    if (current?.repeated && used && KEYS.every((k) => used?.[k] === 0)) used = current.repeated;
    const covers = covering ? [...new Set(waiting)].filter((x) => x !== id) : [];
    return { turnId: id, seq, usage: used, covers, partial };
  };

  for (const row of rows) {
    if (row.seq <= from.seq) continue;
    const id = turnOf(row);
    if (!id) continue;
    if (rootStart(row)) {
      current = { id, repeated: null };
      // A turn that runs again under its id has its line already.
      if (id !== mark.turn) waiting.push(id);
    } else if (current?.id !== id) continue;
    else if (row.type === "thread/tokenUsage/updated") read(row.data);
    else if (row.type === "turn/completed") {
      // What a turn used when it ran again goes with the next one.
      if (id !== mark.turn) {
        const turn = counted(id, row.seq);
        turns = turns.filter((t) => !turn.covers.includes(t.turnId));
        turns.push(turn);
        mark = { threadId: from.threadId, turn: id, seq: row.seq, session, total };
        if (used) waiting = [];
        used = null;
        covering = false;
        partial = false;
      }
      current = null;
    }
  }
  return { turns, open: current ? counted(current.id, 0) : null, mark };
}
