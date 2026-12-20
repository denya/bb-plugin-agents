/**
 * B-168: work about a lasting matter (a client, a person, a case, a project)
 * keeps one record and one thread, whenever the user comes back to it.
 */
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { outsideCircle } from "./circles.ts";
import { httpStatus, isSandbox, type Runtime } from "./runtime.ts";
import { scrub } from "./scrub.ts";
import { ensureSidebarSection, userPlacement } from "./sidebarSection.ts";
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

/** AGT-557: one BB section for every thread the plugin shows by itself; "" = BB's own list. */
function matterSectionName(rt: Runtime, slug: string): string | undefined {
  if (isSandbox(slug, rt.store.require(slug))) return undefined;
  return rt.settings.threadSection || undefined;
}

/** AGT-380: put existing shown, unsectioned matters in the plugin's section once. */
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
 * AGT-557: a matter's thread is shown in the sidebar under its title, out of the
 * front desk's subthreads, only when the user wants it there: `keep` (their word
 * now, or a rule of theirs) or «Show in BB». The number of uses shows nothing.
 * A thread the owner hid stays hidden until they show it again.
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
  const threadId = task.threadId;
  // AGT-467 (D-088): the plugin re-places a thread only while it is still where
  // the plugin put it; a thread the user moved keeps its place.
  if (mode === "restore") {
    // Reopen only shows it again; its section is whatever it had.
    await rt.sdk.threads.update({ threadId, visibility: "visible" });
  } else {
    const thread = await rt.sdk.threads.get({ threadId });
    if (mode !== "keep" && userPlacement(thread)) {
      await rt.sdk.threads.update({ threadId, title: m.title });
    } else {
      const placement = await matterPlacement(rt, slug, task, thread, mode);
      await rt.sdk.threads.update({
        threadId,
        visibility: "visible",
        title: m.title,
        parentThreadId: null,
        ...placement,
      });
    }
  }
  m.shown = true;
  delete m.hidden;
  delete m.reshow;
  return true;
}

/**
 * Where a matter's thread goes when the plugin shows it. A successor takes the
 * place of the thread it replaces, "Threads" (no section) included; the
 * plugin's own section only when that one was never shown or is gone.
 */
async function matterPlacement(
  rt: Runtime,
  slug: string,
  task: Task,
  thread: { sectionId: string | null },
  mode: "keep" | "successor" | undefined,
): Promise<{ sectionId: string | null }> {
  const m = task.matter;
  const old = mode === "successor" ? m?.prev?.at(-1) : undefined;
  const previous = old ? await rt.sdk.threads.get({ threadId: old }).catch(() => null) : null;
  // The plugin hid the old thread when it replaced it; out from under the chat
  // it was shown, so its place, "Threads" (no section) included, carries over.
  if (previous && !previous.parentThreadId) return { sectionId: previous.sectionId ?? null };
  // AGT-590: always return sectionId explicitly because showMatterThread clears
  // parentThreadId: null; omitting sectionId lets BB overwrite it with the
  // parent's sectionId (null for hidden front-desk threads).
  if (thread.sectionId) return { sectionId: thread.sectionId };
  if (m?.shown && mode === "keep") return { sectionId: null };
  if (task.section) return { sectionId: task.section.id };
  const name = matterSectionName(rt, slug);
  if (!name) return { sectionId: null };
  return { sectionId: (await ensureSidebarSection(rt.sdk, name)).id };
}

/** «Hide»: the matter's thread goes back out of the sidebar; later uses keep it there. */
export async function hideMatterThread(rt: Runtime, task: Task): Promise<void> {
  const m = task.matter;
  if (!m || !task.threadId) return;
  await rt.sdk.threads.update({ threadId: task.threadId, visibility: "hidden" });
  m.hidden = true;
  m.shown = false;
  delete m.reshow;
}

/** AGT-557: a new thread replaces this matter's one and takes its visibility over. */
export function replaceMatterThread(m: TaskMatter, old: string): void {
  m.prev = [...(m.prev ?? []), old];
  if (m.shown) m.reshow = true;
  m.shown = false;
}

const KEEP_MAX = 200;

/** AGT-557: the user wants this work's thread in BB's list, and why. False when it cannot have one. */
export function keepMatter(task: Task, why: string): boolean {
  const reason = [...scrub(why).replace(/\s+/g, " ").trim()].slice(0, KEEP_MAX).join("");
  if (!reason || (!task.matter && !promoteToMatter(task, undefined, true)) || !task.matter)
    return false;
  task.matter.keep = reason;
  return true;
}

/** What the front desk learns after `keep`; "" when nothing changed for the user. */
export function keepNote(task: Task | null, before: TaskMatter | undefined): string {
  const m = task?.matter;
  if (!m?.keep) return "This work cannot have its own thread in BB's list.";
  if (m.hidden)
    return `The user hid the thread «${m.title}»; it stays out of BB's list until they press «Show in BB» in this agent's Threads tab.`;
  if (before?.keep || before?.shown) return "";
  return `The thread «${m.title}» now stands in the user's BB list. Tell the user so in one line of your reply, with its name and the reason: ${m.keep}.`;
}

/** Another agent's open matter whose thread the user already has in BB's list. */
export function shownElsewhere(
  rt: Runtime,
  slug: string,
  key: string,
): { slug: string; name: string; title: string } | null {
  if (isSandbox(slug, rt.store.get(slug))) return null;
  for (const other of rt.store.slugs()) {
    const rec = rt.store.get(other);
    if (other === slug || !rec || rec.agent.archivedAt || isSandbox(other, rec)) continue;
    if (outsideCircle(rt, slug, other)) continue;
    const m = findMatter(rec.tasks.tasks, key)?.matter;
    if (m?.shown) return { slug: other, name: rec.agent.name, title: m.title };
  }
  return null;
}

/**
 * B-168 §5: a follow-up from a later user turn on finished unnamed work makes
 * it a matter (its title names it), so its record and context stay. It shows
 * nothing (AGT-557). `asked`: the user wants it kept, another agent's request too.
 */
export function promoteToMatter(
  task: Task,
  now = new Date().toISOString(),
  asked = false,
): boolean {
  if (task.matter || task.route || task.routine || (task.exchange && !asked)) return false;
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
