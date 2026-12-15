// Compatibility only for dispatches that predate separate result and progress fields.
import { inflateSync } from "node:zlib";
import weights from "./dispatchWeights.json" with { type: "json" };
import type { Runtime } from "./runtime.ts";
import { dataFence, type runPrompt } from "./verify.ts";

// Local sentence-level fallback trained on synthetic messages. The weights can
// only select spans, never generate text or change the execution state.
let coefficients: Map<string, number> | undefined;
function contentScore(text: string) {
  coefficients ??= new Map(
    Object.entries(
      JSON.parse(inflateSync(Buffer.from(weights.data, "base64")).toString()) as Record<
        string,
        number
      >,
    ),
  );
  const terms =
    text
      .toLowerCase()
      .replaceAll("ё", "е")
      .match(/[а-яa-z0-9]+/gu) ?? [];
  const seen = new Set<string>();
  let total = 0;
  for (const [position, term] of terms.entries()) {
    const word = `^${term}$`;
    for (let n = 2; n <= 6; n++)
      for (let start = 0; start + n <= word.length; start++) {
        const key = word.slice(start, start + n);
        if (seen.has(key)) continue;
        seen.add(key);
        const boundary = start === 0 || start + n === word.length;
        total += (coefficients.get(key) ?? 0) * (position === 0 ? 1.5 : 1) * (boundary ? 1 : 0.7);
      }
  }
  return total;
}

// Genitive -а is ambiguous (masculine or neuter). Do not remove an ending
// unless the head noun and its agreement are known.
const heads = new Map([
  ["заказа", "Заказ"],
  ["договора", "Договор"],
  ["документа", "Документ"],
  ["счёта", "Счёт"],
  ["счета", "Счет"],
  ["платежа", "Платёж"],
  ["ответа", "Ответ"],
  ["заявки", "Заявка"],
  ["заявке", "Заявка"],
  ["оплаты", "Оплата"],
  ["доставки", "Доставка"],
  ["письма", "Письмо"],
  ["места", "Место"],
  ["дела", "Дело"],
  ["заявления", "Заявление"],
  ["уведомления", "Уведомление"],
  ["подтверждения", "Подтверждение"],
  ["бронирования", "Бронирование"],
  ["брони", "Бронь"],
  ["номера", "Номер"],
]);

// Only an embedded state needs a standalone grammatical form. Never rewrite
// an ordinary statement, or infer completion from a question or condition.
function impliedState(text: string) {
  if (/(?:^|\s)(?:не|нет|если|ли|без)\s|[?]/iu.test(text)) return "";
  const pair =
    /(?<!\p{L})([а-яё]+(?:[аяеё]нн|[яиу]т))(ой|ого)\s+(?:(\p{L}+(?:но|то|ло|ски|остью|ее)|наполовину|на\s+\d+(?:[.,]\d+)?%)\s+)?(\p{L}+)(?!\p{L})/iu.exec(
      text,
    );
  if (!pair || pair[1]!.startsWith("не")) return "";
  const [, verb, ending, after, noun] = pair;
  const head = heads.get(noun!.toLowerCase());
  const before = text
    .slice(0, pair.index)
    .trim()
    .match(/(?:^|\s)([а-яё]+(?:но|то|ло|ски|остью|ее)|наполовину|на\s+\d+(?:[.,]\d+)?%)$/iu)?.[1];
  const trailing = text
    .slice(pair.index + pair[0].length)
    .match(/^\s+(на\s+\d+(?:[.,]\d+)?%|наполовину)(?!\p{L})/iu)?.[1];
  if (!head || (ending === "ой") !== /[аь]$/.test(head))
    return [before, pair[0], trailing].filter(Boolean).join(" ");
  const tail = ending === "ой" ? "а" : /[ое]$/.test(head) ? "о" : "";
  const state = verb!.replace(/нн$/, "н").replace(/ён$/, tail ? "ен" : "ён");
  const modifiers = [before, after, trailing]
    .filter((s): s is string => !!s)
    .map((s) => (s.toLowerCase() === "наполовину" ? "частично" : s));
  return [
    head,
    ...modifiers.filter((m) => !m.endsWith("%")),
    state + tail,
    ...modifiers.filter((m) => m.endsWith("%")),
  ].join(" ");
}

type Fragment = { index: number; text: string };
function dispatchPrompt(fragments: Fragment[]) {
  const fence = dataFence();
  return [
    "Separate two sources in a multilingual response. Use no tools. The assistant's actions are one source. Information about the outside world is another source.",
    "Omit only the assistant's own ongoing and future actions: promises, intentions, work in progress, starting or dispatching work. Word order and grammatical person do not matter.",
    "Keep everything else, including established facts, completed outcomes, external events, observations in the first person, instructions, questions and data. A state of an external object is always a fact even if further checks are planned.",
    'Return only a JSON object {"omit":[0,2]} with the zero-based indices of fragments to omit, or {"omit":[]} to keep all. No explanations.',
    fence.intro,
    fence.open,
    JSON.stringify(fragments),
    fence.close,
  ].join("\n");
}

export async function dispatchContent(
  rt: Runtime,
  text: string,
  check?: typeof runPrompt,
): Promise<string> {
  if (!text.trim()) return "";

  // Split on punctuation and symbols regardless of spacing. Preserve decimal
  // separators, times and other numeric runs; restore separators between facts.
  const quoted = /^(?:«([\s\S]+)»|“([\s\S]+)”|"([\s\S]+)")$/u.exec(text);
  if (quoted) text = quoted[1] ?? quoted[2] ?? quoted[3]!;
  text = text.replace(/^>\s?/gm, "");
  const breaks = /\s+(?:и|and|y)\s+|\n+|[\p{P}\p{Sm}\p{So}]+/gu;
  const parts: { start: number; end: number }[] = [];
  let start = 0;
  for (const match of text.matchAll(breaks)) {
    const next = match.index + match[0].length;
    if (next === text.length || match.index === 0) continue;
    if (
      /^['’]$/.test(match[0]) &&
      /\p{L}/u.test(text[match.index - 1]!) &&
      /\p{L}/u.test(text[next]!)
    )
      continue;
    if (
      /^\d$/u.test(text[match.index - 1]!) &&
      /^\d$/u.test(text[next]!) &&
      /^[.,:/-]$/.test(match[0])
    )
      continue;
    if (/^%$/.test(match[0]) && /\d/.test(text[match.index - 1]!)) continue;
    const end = match.index + (match[0].match(/^[%.!?]+/)?.[0].length ?? 0);
    if (text.slice(start, end).trim()) parts.push({ start, end });
    start = next;
  }
  if (start < text.length) parts.push({ start, end: text.length });
  const units = parts.map((part) => text.slice(part.start, part.end));
  const scores = units.map(contentScore);
  const hidden = new Set<number>();
  const kept: string[] = [];
  if (check && text.length <= 6000) {
    // Number only the undecided spans. The verifier returns positions in
    // its own input, not offsets in the original message.
    const candidates = units
      .map((text, source) => ({ source, text: text.trim() }))
      .filter(({ source }) => scores[source]! < 1.5);
    const fragments = candidates.map(({ text }, index) => ({ index, text }));
    for (const i of await suggestedProgress(rt, fragments, check))
      hidden.add(candidates[i]!.source);
  }
  for (const [index, score] of scores.entries()) {
    if (score < -0.5) hidden.add(index);
  }
  if (!hidden.size) return text;
  for (let i = 0; i < parts.length; i++) {
    if (hidden.has(i)) {
      const state = impliedState(units[i]!.trim());
      if (state) kept.push(state);
      continue;
    }
    const from = i;
    while (i + 1 < parts.length && !hidden.has(i + 1)) i++;
    const a = from === 0 ? 0 : parts[from]!.start;
    const b = i === parts.length - 1 ? text.length : parts[i]!.end;
    kept.push(text.slice(a, b).trim());
  }
  return kept.join("\n");
}

async function suggestedProgress(rt: Runtime, units: Fragment[], check: typeof runPrompt) {
  try {
    const result = await check(rt, dispatchPrompt(units), "Agents · dispatch reply");
    if ("text" in result) {
      const raw = result.text.trim();
      const omit: unknown = JSON.parse(
        /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(raw)?.[1] ?? raw,
      )?.omit;
      if (
        Array.isArray(omit) &&
        omit.every((i) => Number.isInteger(i) && units.some((part) => part.index === i))
      )
        return new Set<number>(omit);
    }
  } catch {
    // The local interpretation does not require the checker.
  }
  return new Set<number>();
}
