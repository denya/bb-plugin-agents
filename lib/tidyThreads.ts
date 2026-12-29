/**
 * AGT-557: before it, a second message put a work's thread in BB's list. This
 * takes such threads out again, on the user's word only (`bb agents tidy-threads`):
 * nothing is deleted or archived, and a file with every thread's place undoes it.
 */
import { readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { z } from "zod";
import { isOpenMatter } from "./matters.ts";
import type { Runtime } from "./runtime.ts";
import type { Task } from "./types.ts";
import { validBriefParts } from "./workBrief.ts";

export interface TidyRow {
  slug: string;
  agent: string;
  ref: string;
  threadId: string;
  title: string;
  sectionId: string | null;
  /** Why it stays; absent: it leaves the list. */
  stays?: string;
}

const saved = z.object({
  threads: z.array(
    z.object({
      slug: z.string(),
      ref: z.string(),
      threadId: z.string(),
      title: z.string(),
      sectionId: z.string().nullable(),
    }),
  ),
});

/** The agent gave the work its subject at the start: not a second message's doing. */
const named = (t: Task) => {
  const parts = validBriefParts(t);
  return (
    t.matter?.title !== t.title ||
    (parts
      ? parts.some((p) => p.kind === "technical" && p.namedMatter === true)
      : /This work is a lasting matter:|^Part of: /m.test(t.brief))
  );
};

/** Every shown thread of open work, with the reason it stays. Reads only. */
export async function planTidy(rt: Runtime, keep: ReadonlySet<string>): Promise<TidyRow[]> {
  const sections = new Map((await rt.sdk.threadSections.list()).map((s) => [s.id, s.name]));
  const rows: TidyRow[] = [];
  for (const slug of rt.store.slugs()) {
    const rec = rt.store.require(slug);
    const group = rt.store.sections.sections.find((s) => s.id === rec.agent.sectionId)?.name;
    for (const task of rec.tasks.tasks) {
      if (!isOpenMatter(task) || !task.matter.shown || !task.threadId) continue;
      const threadId = task.threadId;
      const t = await rt.sdk.threads.get({ threadId }).catch(() => null);
      if (!t || t.archivedAt || t.deletedAt || (t.visibility && t.visibility !== "visible"))
        continue;
      const place = t.sectionId ? (sections.get(t.sectionId) ?? "") : null;
      const stays = keep.has(threadId)
        ? "you keep it"
        : task.matter.keep
          ? `kept: ${task.matter.keep}`
          : t.pinnedAt
            ? "pinned"
            : task.section
              ? `put in ${task.section.name}`
              : named(task)
                ? "a subject its agent named"
                : place !== null && place !== group && place !== rt.settings.threadSection
                  ? `moved to ${place}`
                  : undefined;
      rows.push({
        slug,
        agent: rec.agent.name,
        ref: task.ref,
        threadId,
        title: task.matter.title,
        sectionId: t.sectionId ?? null,
        ...(stays ? { stays } : {}),
      });
    }
  }
  return rows;
}

/** Saves where every thread stood, then takes them out of the list. */
export async function applyTidy(
  rt: Runtime,
  rows: readonly TidyRow[],
): Promise<{ file: string; hidden: number; failed: string[] }> {
  const out = rows.filter((r) => !r.stays);
  const name = `tidy-threads-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
  const file = join(rt.store.root, name);
  await writeFile(file, `${JSON.stringify({ threads: out }, null, 2)}\n`, { mode: 0o600 });
  const failed: string[] = [];
  let hidden = 0;
  for (const r of out)
    await rt.store.run(r.slug, async () => {
      const m = rt.store.task(r.slug, r.ref)?.matter;
      if (!m) return;
      try {
        // Not `hidden`: the user did not refuse this thread, a later reason may show it.
        await rt.sdk.threads.update({
          threadId: r.threadId,
          visibility: "hidden",
          sectionId: null,
        });
        m.shown = false;
        delete m.reshow;
        await rt.store.saveTasks(r.slug);
        hidden++;
      } catch (err) {
        failed.push(`${r.title}: ${String(err)}`);
      }
    });
  return { file, hidden, failed };
}

/** Puts the threads of a saved file back where they stood (`only`: these threads). */
export async function undoTidy(
  rt: Runtime,
  path: string,
  only: ReadonlySet<string>,
): Promise<{ shown: number; failed: string[] }> {
  const name = basename(path);
  if (!/^tidy-threads-[\w-]+\.json$/.test(name)) throw new Error("Not a tidy-threads file.");
  const { threads } = saved.parse(JSON.parse(await readFile(join(rt.store.root, name), "utf8")));
  const failed: string[] = [];
  let shown = 0;
  for (const r of threads) {
    if (only.size && !only.has(r.threadId)) continue;
    await rt.store.run(r.slug, async () => {
      try {
        await rt.sdk.threads.update({
          threadId: r.threadId,
          visibility: "visible",
          sectionId: r.sectionId,
        });
        const task = rt.store.task(r.slug, r.ref);
        if (task?.matter && task.threadId === r.threadId) {
          task.matter.shown = true;
          await rt.store.saveTasks(r.slug);
        }
        shown++;
      } catch (err) {
        failed.push(`${r.title}: ${String(err)}`);
      }
    });
  }
  return { shown, failed };
}
