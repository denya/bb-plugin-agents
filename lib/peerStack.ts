// B-206 (AGT-183): a run of two or more messages between agents folds into one
// stack in the chat. Render time only: nothing stored changes. Pure; the page
// uses it (no Node imports). Card AGT-183.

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
  const uniq = [...new Set(names)];
  if (uniq.length <= 2) return uniq.join(", ");
  const more = uniq.length - 2;
  const and =
    lang === "ru" ? `и ещё ${more}` : lang === "es" ? `y ${more} más` : `and ${more} more`;
  return `${uniq.slice(0, 2).join(", ")} ${and}`;
}

/** The fixed words of the stack in the chat's language. */
export function stackWords(lang: StackLang) {
  return lang === "ru"
    ? { fold: "Свернуть", failed: "сбой", between: "между агентами", notSent: "не доставлено" }
    : lang === "es"
      ? { fold: "Plegar", failed: "fallo", between: "entre agentes", notSent: "no entregado" }
      : { fold: "Fold", failed: "failed", between: "between agents", notSent: "not delivered" };
}

/** «14:02–14:31» (one time when both ends are the same minute). */
export function spanLabel(first: string, last: string, time: (iso: string) => string): string {
  const a = time(first);
  const b = time(last);
  return a === b ? a : `${a}–${b}`;
}
