// Only for a stale dispatch reply whose producer supplied no source markers.
// The checker selects original units. It cannot write chat text or set task status.
import type { Runtime } from "./runtime.ts";
import { dataFence, runPrompt } from "./verify.ts";

// A promised check can refer to an already completed event. Only offer a
// source-derived singular noun/participle pair for confirmation, never free text.
function impliedState(text: string) {
  if (/(?:^|\s)(?:не|нет|если|ли)\s|[?\d]/iu.test(text)) return;
  const pair = /(?<!\p{L})([а-яё]+(?:[аяеё]нн|[яиу]т))(ой|ого)\s+([а-яё]+)([ае])(?!\p{L})/iu.exec(
    text,
  );
  if (!pair) return;
  const [, verb, ending, noun, suffix] = pair;
  const feminine = ending === "ой";
  if (suffix !== (feminine ? "е" : "а") || verb!.startsWith("не")) return;
  const tail = feminine ? "а" : "";
  const state = verb!.replace(/нн$/, "н").replace(/ён$/, feminine ? "ен" : "ён");
  const candidate = `${noun}${tail} ${state}${tail}`;
  return { phrase: pair[0], candidate };
}

function dispatchPrompt(units: string[], implied: ReturnType<typeof impliedState>) {
  const fence = dataFence();
  const fragments = units.map((text, index) => ({ index, text: text.trim() }));
  if (implied)
    return [
      "Use no tools. Extract any pre-existing fact expressed by the highlighted noun phrase. It describes the object even if the speaker is about to check something else about it. Reject conditions, negation, guesses or unestablished states.",
      'Return exactly {"confirmed":true,"omit":[0]} if the candidate is entailed by the highlighted phrase in context. Set confirmed to false if contradicted, hypothetical or uncertain. Omit only indices of fragments describing the assistant’s own ongoing or future work. Keep external observations, data and completed results. No explanations.',
      fence.intro,
      fence.open,
      JSON.stringify({ fragments, ...implied }),
      fence.close,
    ].join("\n");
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
  check = runPrompt,
): Promise<string | null> {
  if (!text.trim()) return "";
  if (text.length > 6000) return null;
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
    const end = match.index + (/^[.!?]+$/.test(match[0]) ? match[0].length : 0);
    if (text.slice(start, end).trim()) parts.push({ start, end });
    start = next;
  }
  if (start < text.length) parts.push({ start, end: text.length });
  const units = parts.map((part) => text.slice(part.start, part.end));
  const implied = units.length === 1 ? impliedState(text) : undefined;
  const result = await check(rt, dispatchPrompt(units, implied), "Agents · dispatch reply");
  if (!("text" in result)) return null;
  try {
    const raw = result.text.trim();
    const decision = JSON.parse(/^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(raw)?.[1] ?? raw);
    const omit: unknown = decision?.omit;
    if (
      !Array.isArray(omit) ||
      omit.some((i) => !Number.isInteger(i) || i < 0 || i >= parts.length)
    )
      return null;
    if (implied && decision.confirmed === true)
      return implied.candidate[0]!.toUpperCase() + implied.candidate.slice(1);
    if (!omit.length) return text;
    const hidden = new Set(omit);
    const kept: string[] = [];
    for (let i = 0; i < parts.length; i++) {
      if (hidden.has(i)) continue;
      const from = i;
      while (i + 1 < parts.length && !hidden.has(i + 1)) i++;
      const a = from === 0 ? 0 : parts[from]!.start;
      const b = i === parts.length - 1 ? text.length : parts[i]!.end;
      kept.push(text.slice(a, b).trim());
    }
    return kept.join("\n");
  } catch {
    return null;
  }
}
