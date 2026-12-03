/**
 * B-165: what a replacement thread is told about the steps of the thread it
 * replaces: outward steps that finished, and the ones that started and never
 * finished (they may have run). Reads are left out. Pure.
 */

export interface StepRow {
  type: string;
  data?: unknown;
}

const OUTWARD = new Set(["commandExecution", "fileChange", "toolCall", "mcpToolCall", "webSearch"]);

interface Item {
  id?: string;
  type?: string;
  status?: string;
  command?: string;
  tool?: string;
  name?: string;
  changes?: Array<{ path?: string }>;
  presentation?: { title?: string };
}

export function stepLabel(i: Item): string {
  const raw =
    i.type === "commandExecution"
      ? `ran ${i.command ?? i.presentation?.title ?? "a command"}`
      : i.type === "fileChange"
        ? `changed ${
            (i.changes ?? [])
              .map((c) => c.path ?? "")
              .filter(Boolean)
              .join(", ") ||
            (i.presentation?.title ?? "a file")
          }`
        : `called ${i.tool ?? i.name ?? i.presentation?.title ?? i.type}`;
  const one = raw.replace(/\s+/g, " ").trim();
  return one.length > 160 ? `${one.slice(0, 157)}…` : one;
}

export function outwardStep(row: StepRow): Item | undefined {
  const item = ((row.data ?? {}) as { item?: Item }).item;
  return item?.id && OUTWARD.has(item.type ?? "") ? item : undefined;
}

export function stepLines(
  rows: readonly StepRow[],
  max = 15,
): { done: string[]; unfinished: string[] } {
  const started = new Map<string, Item>();
  const finished = new Map<string, Item>();
  const order: string[] = [];
  for (const r of rows) {
    const item = outwardStep(r);
    if (!item?.id) continue;
    if (r.type === "item/started") {
      if (!started.has(item.id)) order.push(item.id);
      started.set(item.id, item);
    } else if (r.type === "item/completed") {
      if (!started.has(item.id) && !finished.has(item.id)) order.push(item.id);
      finished.set(item.id, item);
    }
  }
  const done: string[] = [];
  const unfinished: string[] = [];
  for (const id of order) {
    const end = finished.get(id);
    if (end) done.push(`${end.status === "failed" ? "failed: " : ""}${stepLabel(end)}`);
    else unfinished.push(stepLabel(started.get(id) as Item));
  }
  return { done: done.slice(-max), unfinished: unfinished.slice(-max) };
}

/** B-153 (AGT-141): the newest step of a worker (started or finished), as one line; null for none. */
export function lastStep(rows: readonly StepRow[]): string | null {
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    const item = row ? outwardStep(row) : undefined;
    if (item) return stepLabel(item);
  }
  return null;
}
