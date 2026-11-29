// The agent list's order and the row's time label (setting agentListOrder).
// "manual": the user's drag order, as before. "recent": inside each section,
// unread agents first, then the newest last message. Sorting never writes
// `order`, so switching back to manual shows the old order unchanged.

export type ListOrder = "manual" | "recent";

export const LIST_ORDERS: readonly ListOrder[] = ["manual", "recent"];

export function listOrderOf(value: unknown): ListOrder {
  return value === "recent" ? "recent" : "manual";
}

interface Sortable {
  order: number;
  unread: boolean;
  lastAt: string | null;
}

function stamp(iso: string | null): number {
  if (!iso) return Number.NEGATIVE_INFINITY;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : Number.NEGATIVE_INFINITY;
}

/** A sorted copy; the input and its `order` values stay as they are. */
export function sortAgents<T extends Sortable>(list: readonly T[], mode: ListOrder): T[] {
  const byOrder = (a: T, b: T) => a.order - b.order;
  if (mode === "manual") return [...list].sort(byOrder);
  return [...list].sort((a, b) => {
    if (a.unread !== b.unread) return a.unread ? -1 : 1;
    const ta = stamp(a.lastAt);
    const tb = stamp(b.lastAt);
    if (ta !== tb) return tb > ta ? 1 : -1;
    return byOrder(a, b);
  });
}

const pad = (n: number) => String(n).padStart(2, "0");

function sameDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

function yesterdayWord(locale: string | undefined): string {
  try {
    return new Intl.RelativeTimeFormat(locale, { numeric: "auto" }).format(-1, "day");
  } catch {
    return "yesterday";
  }
}

/**
 * When the last message was written, for a list row: "12:40" today,
 * "вчера"/"yesterday" the calendar day before, "28.11" this year,
 * "28.11.25" before. `full` is the hover text with date and time.
 */
export function lastWhen(
  iso: string | null,
  now: Date = new Date(),
  locale?: string,
): { short: string; full: string } | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const dm = `${pad(d.getDate())}.${pad(d.getMonth() + 1)}`;
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  let short: string;
  if (sameDay(d, now)) short = hm;
  else if (sameDay(d, yesterday)) short = yesterdayWord(locale);
  else if (d.getFullYear() === now.getFullYear()) short = dm;
  else short = `${dm}.${String(d.getFullYear()).slice(-2)}`;
  let full: string;
  try {
    full = d.toLocaleString(locale, { dateStyle: "full", timeStyle: "short" });
  } catch {
    full = `${dm}.${d.getFullYear()} ${hm}`;
  }
  return { short, full };
}
