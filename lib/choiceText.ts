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
  if (!c?.chosen) return null;
  // AGT-504: typed in the card's field (never a consent): the words themselves.
  if (c.chosen.option < 0) return c.text ?? null;
  return tapText(c, c.chosen.option);
}

/** The user's answer as the waiting work reads it. */
export function tapText(c: Choice, option: number): string {
  const o = c.options[option];
  const lines = [`«${o?.label ?? ""}» — tapped in the chat as the answer to: «${c.question}»`];
  if (o?.consent && c.action) lines.push(`This approves exactly: «${c.action}»`);
  // AGT-600 (SPEC v1.1 C): it says which work is meant, never yes to a step of that work.
  if (o?.work !== undefined)
    lines.push(
      "This only says which work the user's message is about. It approves no message to a person, no publication and no delete.",
    );
  return lines.join("\n");
}
