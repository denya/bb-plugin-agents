/**
 * AGT-406: what a push to the user's phone says, and when there is none.
 * The text is what the user was already told in their chat (the desk's reply,
 * the question), cut to its first paragraph; a short template in the chat's
 * language only when there is no such text.
 */

import { plainTaskMentions } from "./scrub.ts";
import { splitResultDetails } from "./turns.ts";

const LIMIT = 180;

/** The first paragraph, cut at a sentence end (or a word) to fit a push body. */
export function pushBody(text: string): string {
  const para =
    plainTaskMentions(splitResultDetails(text).text)
      .replace(/\r/g, "")
      .split(/\n\s*\n/)
      .map((p) => p.trim())
      .find((p) => p !== "") ?? "";
  const flat = para
    .split("\n")
    .map((l) =>
      l
        .trim()
        .replace(/^[-*>#]+\s*/, "")
        .trim(),
    )
    .filter(Boolean)
    .join(" ")
    .replace(/\*\*|__|`/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (flat.length <= LIMIT) return flat;
  const head = flat.slice(0, LIMIT);
  const stops = [...head.matchAll(/[.!?…](?=\s|$)/g)].map((m) => (m.index ?? 0) + 1);
  const stop = stops.at(-1);
  if (stop && stop >= 60) return head.slice(0, stop).trim();
  const space = head.lastIndexOf(" ", LIMIT - 1);
  return `${head.slice(0, space > 60 ? space : LIMIT - 1).trim()}…`;
}

/**
 * Text that is never the user's push: an internal verdict line, a silent
 * marker, nothing at all.
 */
export function notForUser(text: string): boolean {
  const t = text.trim();
  if (t === "" || t === "[[silent]]" || t.endsWith("[[silent]]")) return true;
  const first = t.split("\n").find((l) => l.trim()) ?? "";
  return /^\W*VERDICT\s*:/i.test(first) || /^\W*STATUS\s*:/i.test(first);
}

export type PushTemplate = "done" | "failed" | "stopped" | "paused";

const TEMPLATES: Record<string, Record<PushTemplate, (title: string) => string>> = {
  Russian: {
    done: (t) => `Готово: «${t}»`,
    failed: (t) => `Не получилось: «${t}»`,
    stopped: (t) => `Остановлено: «${t}»`,
    paused: (t) => `Регулярная задача на паузе: «${t}»`,
  },
  Spanish: {
    done: (t) => `Listo: «${t}»`,
    failed: (t) => `No salió: «${t}»`,
    stopped: (t) => `Detenido: «${t}»`,
    paused: (t) => `Tarea periódica en pausa: «${t}»`,
  },
  English: {
    done: (t) => `Done: “${t}”`,
    failed: (t) => `Didn't work out: “${t}”`,
    stopped: (t) => `Stopped: “${t}”`,
    paused: (t) => `Routine paused: “${t}”`,
  },
};

/** D: the fallback line in the chat's language (Russian, Spanish, else English). */
export function pushTemplate(language: string, kind: PushTemplate, title: string): string {
  const set = (TEMPLATES[language] ?? TEMPLATES.English) as Record<
    PushTemplate,
    (title: string) => string
  >;
  return pushBody(set[kind](title.trim().slice(0, 140)));
}

/** E: one push per event; the most recent keys are kept. */
export class PushKeys {
  private readonly keys: string[];
  constructor(
    initial: readonly string[] = [],
    private readonly max = 300,
  ) {
    this.keys = [...initial].slice(-max);
  }
  /** True the first time `key` is seen. */
  claim(key: string): boolean {
    if (this.keys.includes(key)) return false;
    this.keys.push(key);
    if (this.keys.length > this.max) this.keys.splice(0, this.keys.length - this.max);
    return true;
  }
  list(): string[] {
    return [...this.keys];
  }
}

/** A short stable hash for dedupe keys (FNV-1a). */
export function textKey(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}
