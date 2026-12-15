// Only for a stale dispatch reply whose producer supplied no source markers.
// The checker selects original units. It cannot write chat text or set task status.
import type { Runtime } from "./runtime.ts";
import { dataFence, runPrompt } from "./verify.ts";

function dispatchPrompt(units: string[]) {
  const fence = dataFence();
  return [
    "Classify each numbered part of a dispatcher's old message in any language. The worker's current state is shown separately. Use no tools.",
    'Return only a JSON array, one label per part in order: "content" or "status".',
    "status: a promise, an intention, a dispatch acknowledgement or a claim that work is underway or will continue. Word order and grammatical person do not matter.",
    "content: an observation, an existing fact, a finding, an instruction to the user, a question or an independent answer. Keep observations in the first person, including reports of completed events.",
    fence.intro,
    fence.open,
    JSON.stringify(units.map((text, index) => ({ index, text }))),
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
  const units = text.split(/(?<=[.!?;])(?=\s)|(?=\n)/u).filter((s) => s.trim());
  const result = await check(rt, dispatchPrompt(units), "Agents · dispatch reply");
  if (!("text" in result)) return null;
  try {
    const raw = result.text.trim();
    const labels: unknown = JSON.parse(/^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(raw)?.[1] ?? raw);
    if (
      !Array.isArray(labels) ||
      labels.length !== units.length ||
      labels.some((label) => label !== "content" && label !== "status")
    )
      return null;
    return units
      .filter((_, index) => labels[index] === "content")
      .join("")
      .trim();
  } catch {
    return null;
  }
}
