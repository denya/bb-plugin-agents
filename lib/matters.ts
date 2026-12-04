/**
 * B-168: work about a lasting matter (a client, a person, a case, a project)
 * keeps one record and one thread, whenever the user comes back to it.
 */
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { httpStatus, isSandbox, type Runtime } from "./runtime.ts";
import { ensureSidebarSection } from "./sidebarSection.ts";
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

function matterSectionName(rt: Runtime, slug: string): string | undefined {
  const rec = rt.store.require(slug);
  if (isSandbox(slug, rec) || !rec.agent.sectionId) return undefined;
  return rt.store.sections.sections.find((s) => s.id === rec.agent.sectionId)?.name;
}

/** AGT-380: put existing shown, unsectioned matters in their agent's section once. */
export async function backfillMatterSections(rt: Runtime): Promise<void> {
  const marker = join(rt.store.root, "matterSections.v1");
  try {
    await readFile(marker);
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  let complete = true;
  for (const slug of rt.store.slugs()) {
    await rt.store.run(slug, async () => {
      const name = matterSectionName(rt, slug);
      if (!name) return;
      for (const task of rt.store.require(slug).tasks.tasks) {
        if (!isOpenMatter(task) || !task.matter.shown || !task.threadId) continue;
        try {
          const thread = await rt.sdk.threads.get({ threadId: task.threadId });
          if (thread.sectionId || thread.archivedAt || thread.deletedAt) continue;
          const section = await ensureSidebarSection(rt.sdk, name);
          await rt.sdk.threads.update({ threadId: task.threadId, sectionId: section.id });
        } catch (error) {
          if (httpStatus(error) === 404) continue;
          rt.bb.log.warn(`matter section backfill ${task.ref}: ${String(error)}`);
          complete = false;
        }
      }
    });
  }
  if (complete) await writeFile(marker, "\n", { mode: 0o600 });
}

/**
 * B-168 §5: a matter's thread is shown in the sidebar under its title, out of
 * the front desk's subthreads, from its second use or by «Keep as thread».
 * A thread the owner hid stays hidden unless they keep it again.
 */
export async function showMatterThread(
  rt: Runtime,
  slug: string,
  task: Task,
  mode?: "keep" | "restore" | "successor",
): Promise<boolean> {
  const m = task.matter;
  if (!m || !task.threadId) return false;
  if (m.hidden && mode !== "keep") return false;
  if (m.shown && mode !== "keep" && mode !== "restore") return false;
  const name = matterSectionName(rt, slug);
  let sectionId: string | undefined;
  if (name && (!m.shown || mode === "restore")) {
    const thread = await rt.sdk.threads.get({ threadId: task.threadId });
    if (!thread.sectionId) {
      const old = mode === "successor" ? m.prev?.at(-1) : undefined;
      const previous = old ? await rt.sdk.threads.get({ threadId: old }).catch(() => null) : null;
      sectionId = previous?.sectionId ?? (await ensureSidebarSection(rt.sdk, name)).id;
    }
  }
  await rt.sdk.threads.update({
    threadId: task.threadId,
    visibility: "visible",
    title: m.title,
    parentThreadId: null,
    ...(sectionId ? { sectionId } : {}),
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

/** Why a matter goes on in a new thread (B-168 §7). */
export type SuccessorWhy = "gone" | "full" | "provider" | "model" | "where" | "compact-failed";

export function successorNote(why: SuccessorWhy): string {
  switch (why) {
    case "gone":
      return "continued in a new thread (the old one is gone)";
    case "full":
      return "continued in a new thread (the old one was full)";
    case "provider":
      return "continued in a new thread (another model provider)";
    case "model":
      return "continued in a new thread (another worker model)";
    case "where":
      return "continued in a new thread (another folder)";
    case "compact-failed":
      return "continued in a new thread (compacting the old one failed)";
  }
}

/** The newest closed record of a matter, for the next record's `prev`. */
export function lastClosedMatter(tasks: readonly Task[], key: string): Task | null {
  let best: Task | null = null;
  for (const t of tasks)
    if (t.matter?.key === key && (t.matter.closedAt || t.state === "closed"))
      if (!best || t.matter.lastUseAt > (best.matter?.lastUseAt ?? "")) best = t;
  return best;
}
