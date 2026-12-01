/**
 * B-168: work about a lasting matter (a client, a person, a case, a project)
 * keeps one record and one thread, whenever the user comes back to it.
 */
import type { Task, TaskMatter } from "./types.ts";

/** NFKC, lower case, punctuation gone, spaces collapsed: «ООО „Ромашка“» → «ооо ромашка». */
export function matterKey(title: string): string {
  return title
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\p{P}\p{S}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function isOpenMatter(t: Task): t is Task & { matter: TaskMatter } {
  return !!t.matter && !t.matter.closedAt && t.state !== "closed";
}

/** The open record of a matter, newest first; null when there is none. */
export function findMatter(
  tasks: readonly Task[],
  key: string,
): (Task & { matter: TaskMatter }) | null {
  let best: (Task & { matter: TaskMatter }) | null = null;
  for (const t of tasks)
    if (isOpenMatter(t) && t.matter.key === key)
      if (!best || t.matter.lastUseAt > best.matter.lastUseAt) best = t;
  return best;
}

/** Kinds that never belong to a matter. */
export function matterApplies(kind: string, routine: boolean): boolean {
  return !routine && kind !== "judge" && kind !== "image";
}
