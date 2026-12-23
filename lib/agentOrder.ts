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

/**
 * AGT-121: one clock for the list, the chat and the stacks: «09:05» where the
 * locale counts 24 hours, «9:05 AM» where it counts 12 (as the stack's span).
 */
export function clockLabel(d: Date, locale?: string): string {
  const twelve = new Intl.DateTimeFormat(locale, { hour: "numeric" }).resolvedOptions().hour12;
  return new Intl.DateTimeFormat(locale, {
    hour: twelve ? "numeric" : "2-digit",
    minute: "2-digit",
  }).format(d);
}

/**
 * When the last message was written, for a list row: "12:40" today,
 * "yesterday" ("yest." in compact) the calendar day before, "28.11" this year,
 * "28.11.25" before. `full` is the hover text with date and time.
 */
export function lastWhen(
  iso: string | null,
  now: Date = new Date(),
  locale?: string,
): { short: string; compact: string; full: string } | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const dm = `${pad(d.getDate())}.${pad(d.getMonth() + 1)}`;
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  let short: string;
  let compact: string;
  if (sameDay(d, now)) {
    short = clockLabel(d, locale);
    compact = short;
  } else if (sameDay(d, yesterday)) {
    short = "yesterday";
    compact = "yest.";
  } else if (d.getFullYear() === now.getFullYear()) {
    short = dm;
    compact = dm;
  } else {
    short = `${dm}.${String(d.getFullYear()).slice(-2)}`;
    compact = short;
  }
  let full: string;
  try {
    full = d.toLocaleString("en-GB", { dateStyle: "full", timeStyle: "short" });
  } catch {
    full = `${dm}.${d.getFullYear()} ${hm}`;
  }
  return { short, compact, full };
}

/** AGT-637: a list row's second line; the user's own words say so. */
export function previewText(agent: {
  lastLine: string;
  previewFrom?: "user" | "agent" | null;
  role: string;
}): string {
  if (!agent.lastLine) return agent.role;
  return agent.previewFrom === "user" ? `You: ${agent.lastLine}` : agent.lastLine;
}

/** AGT-637: what a row's time is the time of; neutral when it is not told whose. */
export function lastSaidLabel(from: "user" | "agent" | null | undefined): {
  short: string;
  full: string;
} {
  if (from === "user") return { short: "You · ", full: "Your last message" };
  if (from === "agent") return { short: "Reply · ", full: "Last reply to you" };
  return { short: "", full: "Last message" };
}
