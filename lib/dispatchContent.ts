// Only for a stale dispatch reply whose producer supplied no source markers.
// The checker selects original units. It cannot write chat text or set task status.
import type { Runtime } from "./runtime.ts";
import { dataFence, runPrompt } from "./verify.ts";

function dispatchPrompt(units: string[]) {
  const fence = dataFence();
  return [
    "Separate two sources in a multilingual response. Use no tools. The assistant's actions are one source. Information about the outside world is another source.",
    "Omit only the assistant's own ongoing and future actions: promises, intentions, work in progress, starting or dispatching work. Word order and grammatical person do not matter.",
    "Keep everything else, including established facts, completed outcomes, external events, observations in the first person, instructions, questions and data. A state of an external object is always a fact even if further checks are planned.",
    'Return only a JSON object {"omit":[0,2]} with the zero-based indices of fragments to omit, or {"omit":[]} to keep all. No explanations.',
    fence.intro,
    fence.open,
    JSON.stringify(units.map((text, index) => ({ index, text: text.trim() }))),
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
  // Keep the original offsets: punctuation belongs between adjacent retained clauses.
  const breaks = /(?<=[.!?])\s+|\s*[—–…]\s*|\s+(?:-|и|and|y)\s+|[,;:]\s+|\n+|\s*\(|\)\s*/gu;
  const parts: { start: number; end: number }[] = [];
  let start = 0;
  for (const match of text.matchAll(breaks)) {
    if (match.index > start) parts.push({ start, end: match.index });
    start = match.index + match[0].length;
  }
  if (start < text.length) parts.push({ start, end: text.length });
  const units = parts.map((part) => text.slice(part.start, part.end));
  const result = await check(rt, dispatchPrompt(units), "Agents · dispatch reply");
  if (!("text" in result)) return null;
  try {
    const raw = result.text.trim();
    const omit: unknown = JSON.parse(
      /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(raw)?.[1] ?? raw,
    )?.omit;
    if (
      !Array.isArray(omit) ||
      omit.some((i) => !Number.isInteger(i) || i < 0 || i >= parts.length)
    )
      return null;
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
