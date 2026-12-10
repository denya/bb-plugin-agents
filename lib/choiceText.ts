// AGT-496: the text a tap on a choice card stands for. No server imports:
// lib/turnRun.ts (and through it the UI bundle) reads it.
import type { Choice } from "./types.ts";

/**
 * The text a tap stands for wherever the user's message is quoted (the desk's
 * input, a relayed userSource): the label, the question, and the exact action a
 * consent approves. Null for an entry that is not a tap.
 */
export function tappedText(
  rt: { store: { get(slug: string): { exchanges: { choices?: Choice[] } } | undefined } },
  slug: string,
  e: { choice?: string | undefined },
): string | null {
  if (!e.choice) return null;
  const c = (rt.store.get(slug)?.exchanges.choices ?? []).find((x) => x.id === e.choice);
  return c?.chosen ? tapText(c, c.chosen.option) : null;
}

/** The user's answer as the waiting work reads it. */
export function tapText(c: Choice, option: number): string {
  const o = c.options[option];
  const lines = [`«${o?.label ?? ""}» — tapped in the chat as the answer to: «${c.question}»`];
  if (o?.consent && c.action) lines.push(`This approves exactly: «${c.action}»`);
  return lines.join("\n");
}
