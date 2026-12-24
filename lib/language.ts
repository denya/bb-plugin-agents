export { CHAT_LABELS, conversationLanguage, detectLanguage, languageOf } from "./chatLanguage.ts";

/** The language a task's result is due in: the latest follow-up's, else the brief's line. */
export function expectedLanguage(task: { language?: string; brief: string }): string | null {
  if (task.language) return task.language;
  const all = [...task.brief.matchAll(/^Result language: ([A-Za-z]+)\s*$/gm)];
  return all.at(-1)?.[1] ?? null;
}

/**
 * True when a result is written in the wrong script for its language
 * (plan step 4): Russian due and under 30 % of the letters Cyrillic, or
 * a Latin-script language due and over 70 % Cyrillic. Code, tables, links and
 * visualizations are left out; under 20 letters says nothing. English and
 * Spanish are not told apart.
 */
export function wrongScript(text: string, language: string | null): boolean {
  if (!language) return false;
  const prose = text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`[^`]*`/g, " ")
    .split("\n")
    .filter((l) => !l.trim().startsWith("|") && !l.trim().startsWith("::agents-vis"))
    .join("\n")
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/^(STATUS|FILES):.*$/gm, " ");
  const cyr = (prose.match(/\p{Script=Cyrillic}/gu) ?? []).length;
  const lat = (prose.match(/\p{Script=Latin}/gu) ?? []).length;
  if (cyr + lat < 20) return false;
  const share = cyr / (cyr + lat);
  return language === "Russian" ? share < 0.3 : share > 0.7;
}
