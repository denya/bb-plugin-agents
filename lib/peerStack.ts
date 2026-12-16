// B-206 (AGT-183): a run of two or more messages between agents folds into one
// stack in the chat. Render time only: nothing stored changes. Pure; the page
// uses it (no Node imports). Card AGT-183.
// AGT-556: a member is now every row of the activity layer (lib/chatTier.ts),
// not only a message between agents: one block per stretch between talk rows.

export type StackLang = "ru" | "es" | "en";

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

/** The chat's language from the newest text written in it (cardAsk's three languages). */
export function chatLang(texts: readonly string[]): StackLang {
  for (let i = texts.length - 1; i >= 0; i--) {
    const t = texts[i] ?? "";
    if (/[Ѐ-ӿ]/.test(t)) return "ru";
    if (/[¿¡ñÑ]|\b(que|para|con|los|las|una|está|gracias)\b/i.test(t)) return "es";
    if (/[A-Za-z]{3,}/.test(t)) return "en";
  }
  return "en";
}

/** «5 сообщений», «2 mensajes», «1 message». Russian plurals: 1, 2–4, 5+ (11–14 → many). */
export function messagesLabel(n: number, lang: StackLang): string {
  if (lang === "ru") {
    const d = n % 10;
    const dd = n % 100;
    const w =
      d === 1 && dd !== 11
        ? "сообщение"
        : d >= 2 && d <= 4 && (dd < 12 || dd > 14)
          ? "сообщения"
          : "сообщений";
    return `${n} ${w}`;
  }
  if (lang === "es") return `${n} ${n === 1 ? "mensaje" : "mensajes"}`;
  return `${n} ${n === 1 ? "message" : "messages"}`;
}

/** «Forge, Architect»; three or more: «Forge, Architect и ещё 2». */
export function namesLabel(names: readonly string[], lang: StackLang): string {
  const uniq = [...new Set(names.filter(Boolean))];
  if (uniq.length <= 2) return uniq.join(", ");
  const more = uniq.length - 2;
  const and =
    lang === "ru" ? `и ещё ${more}` : lang === "es" ? `y ${more} más` : `and ${more} more`;
  return `${uniq.slice(0, 2).join(", ")} ${and}`;
}

/**
 * AGT-504 (D-100): the run's one muted line names up to three agents, then «+N»:
 * «Forge, Architect, Scout +2».
 */
export function agentNames(names: readonly string[]): string {
  const uniq = [...new Set(names.filter(Boolean))];
  return uniq.length <= 3 ? uniq.join(", ") : `${uniq.slice(0, 3).join(", ")} +${uniq.length - 3}`;
}

/**
 * AGT-556 (was AGT-504 «Agents · 7»): the block holds everything that is not
 * the user's conversation, so its word is «Activity», in the chat's language.
 */
export const activityCount = (n: number, lang: StackLang): string =>
  `${lang === "ru" ? "Работа" : lang === "es" ? "Actividad" : "Activity"} · ${n}`;

/** «5 событий», «2 eventos», «1 event»: the block's size for a screen reader. */
export function eventsLabel(n: number, lang: StackLang): string {
  if (lang === "ru") {
    const d = n % 10;
    const dd = n % 100;
    const w =
      d === 1 && dd !== 11
        ? "событие"
        : d >= 2 && d <= 4 && (dd < 12 || dd > 14)
          ? "события"
          : "событий";
    return `${n} ${w}`;
  }
  if (lang === "es") return `${n} ${n === 1 ? "evento" : "eventos"}`;
  return `${n} ${n === 1 ? "event" : "events"}`;
}

/** The fixed words of the stack in the chat's language. */
export function stackWords(lang: StackLang) {
  return lang === "ru"
    ? { fold: "Свернуть", failed: "сбой", between: "между агентами", notSent: "не доставлено" }
    : lang === "es"
      ? { fold: "Plegar", failed: "fallo", between: "entre agentes", notSent: "no entregado" }
      : { fold: "Fold", failed: "failed", between: "between agents", notSent: "not delivered" };
}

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
