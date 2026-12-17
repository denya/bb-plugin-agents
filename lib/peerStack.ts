// B-206 (AGT-183): a run of two or more messages between agents folds into one
// stack in the chat. Render time only: nothing stored changes. Pure; the page
// uses it (no Node imports). Card AGT-183.
// AGT-556: a member is now every row of the activity layer (lib/chatTier.ts),
// not only a message between agents: one block per stretch between talk rows.

/** One rendered row of the chat, as the grouping sees it. */
export type StackItem<T> = { kind: "member"; id: string; row: T } | { kind: "other"; row: T };

export type StackPart<T> = { kind: "row"; row: T } | { kind: "stack"; ids: string[]; rows: T[] };

/**
 * Groups rendered rows: two or more members (messages between agents) in a row
 * become a stack; one member stays a row of its own. Any other rendered row
 * (the user's message, a reply to the user, a card, a visible notice or status
 * line, the day divider, the «N new» line) breaks a run. Entries that render
 * nothing are not items, so they never break one. A member may own several
 * rows (an opened message): they stay together.
 */
export function groupStacks<T>(items: ReadonlyArray<StackItem<T>>): StackPart<T>[] {
  const out: StackPart<T>[] = [];
  let run: Array<{ id: string; row: T }> = [];
  const flush = () => {
    const ids = [...new Set(run.map((m) => m.id))];
    if (ids.length >= 2) out.push({ kind: "stack", ids, rows: run.map((m) => m.row) });
    else for (const m of run) out.push({ kind: "row", row: m.row });
    run = [];
  };
  for (const it of items) {
    if (it.kind === "member") run.push({ id: it.id, row: it.row });
    else {
      flush();
      out.push({ kind: "row", row: it.row });
    }
  }
  flush();
  return out;
}

/** A stack is open when any member is in the open set: it survives growth at either end. */
export const stackOpen = (ids: readonly string[], open: ReadonlySet<string>) =>
  ids.some((id) => open.has(id));

/** «2 messages», «1 message». */
export const messagesLabel = (n: number): string => `${n} ${n === 1 ? "message" : "messages"}`;

/** «Forge, Architect»; three or more: «Forge, Architect and 2 more». */
export function namesLabel(names: readonly string[]): string {
  const uniq = [...new Set(names.filter(Boolean))];
  if (uniq.length <= 2) return uniq.join(", ");
  return `${uniq.slice(0, 2).join(", ")} and ${uniq.length - 2} more`;
}

/**
 * AGT-504 (D-100): the run's one muted line names up to three agents, then «+N»:
 * «Forge, Architect, Scout +2».
 */
export function agentNames(names: readonly string[]): string {
  const uniq = [...new Set(names.filter(Boolean))];
  return uniq.length <= 3 ? uniq.join(", ") : `${uniq.slice(0, 3).join(", ")} +${uniq.length - 3}`;
}

/** AGT-556: the block holds everything that is not the user's conversation. */
export const activityCount = (n: number): string => `Activity · ${n}`;

/** «2 events», «1 event»: the block's size for a screen reader. */
export const eventsLabel = (n: number): string => `${n} ${n === 1 ? "event" : "events"}`;

/** The fixed words of the stack. */
export const STACK_WORDS = {
  fold: "Collapse",
  failed: "failed",
  between: "between agents",
  notSent: "not delivered",
};

/**
 * The stack's time span: «14:02–14:31» (24-hour locales), «7:51–9:44 PM»
 * (12-hour: numeric hour, one AM/PM at the end when both ends share it,
 * «11:50 AM–12:26 PM» when they do not). One time when both ends fall in the
 * same minute. AGT-183: the 12-hour span with two-digit hours and two AM/PM
 * marks did not fit a narrow column.
 */
export function spanLabel(
  first: string,
  last: string,
  opts: { locale?: string; timeZone?: string } = {},
): string {
  const fmt = new Intl.DateTimeFormat(opts.locale, {
    hour: "numeric",
    minute: "2-digit",
    timeZone: opts.timeZone,
  });
  const parts = (iso: string) => {
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? null : fmt.formatToParts(d);
  };
  const text = (ps: Intl.DateTimeFormatPart[]) =>
    ps
      .map((p) => p.value)
      .join("")
      .trim();
  const a = parts(first);
  const b = parts(last);
  if (!a || !b) return a ? text(a) : b ? text(b) : "";
  const ta = text(a);
  const tb = text(b);
  if (ta === tb) return ta;
  const period = (ps: Intl.DateTimeFormatPart[]) => ps.find((p) => p.type === "dayPeriod")?.value;
  const pa = period(a);
  const head = pa && pa === period(b) ? text(a.filter((p) => p.type !== "dayPeriod")) : ta;
  return `${head}–${tb}`;
}
