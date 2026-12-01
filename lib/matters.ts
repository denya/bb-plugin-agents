/**
 * B-168: work about a lasting matter (a client, a person, a case, a project)
 * keeps one record and one thread, whenever the user comes back to it.
 */
import type { Runtime } from "./runtime.ts";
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

/**
 * B-168 §5: a matter's thread is shown in the sidebar under its title, out of
 * the front desk's subthreads, from its second use or by «Keep as thread».
 * A thread the owner hid stays hidden unless they keep it again.
 */
export async function showMatterThread(rt: Runtime, task: Task, byOwner = false): Promise<boolean> {
  const m = task.matter;
  if (!m || !task.threadId) return false;
  if (m.hidden && !byOwner) return false;
  if (m.shown && !byOwner) return false;
  await rt.sdk.threads.update({
    threadId: task.threadId,
    visibility: "visible",
    title: m.title,
    parentThreadId: null,
  });
  m.shown = true;
  delete m.hidden;
  return true;
}

/** «Hide»: the matter's thread goes back out of the sidebar; later uses keep it there. */
export async function hideMatterThread(rt: Runtime, task: Task): Promise<void> {
  const m = task.matter;
  if (!m || !task.threadId) return;
  await rt.sdk.threads.update({ threadId: task.threadId, visibility: "hidden" });
  m.hidden = true;
  m.shown = false;
}

/**
 * B-168 §5: a follow-up from a later user turn on finished unnamed work makes
 * it a matter (its title names it) at its second use.
 */
export function promoteToMatter(task: Task, now = new Date().toISOString()): boolean {
  if (task.matter || task.route || task.routine || task.exchange) return false;
  if (!matterApplies(task.kind, false)) return false;
  const key = matterKey(task.title);
  if (!key) return false;
  task.matter = { key, title: task.title, uses: 2, lastUseAt: now };
  return true;
}
