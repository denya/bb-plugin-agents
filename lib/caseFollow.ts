// AGT-563: what a piece of Agents' work carries along while a case update is open in it:
// the mark of that send in its recovery messages, and the case's place on a new thread.
import { existsSync } from "node:fs";
import { namesClient } from "./caseBinding.ts";
import { caseFile, transaction } from "./caseJournal.ts";
import type { Runtime } from "./runtime.ts";
import type { Task } from "./types.ts";

export const markOf = (id: string) => `<case-attempt>${id}</case-attempt>`;
export const ownRevision = (
  task: Task | undefined,
): task is Task & { caseUpdate: NonNullable<Task["caseUpdate"]> } =>
  !!task?.caseUpdate && task.caseUpdate.revision === task.revision;

/** The mark a recovery message of this work carries while its case update is unconfirmed. */
export function caseMark(rt: Runtime, task: Task): string {
  if (!ownRevision(task) || !existsSync(caseFile(rt.store.root))) return "";
  const id = task.caseUpdate.flight;
  const open = transaction(rt.store.root, (j) =>
    Object.values(j.cases).some((c) => c.flight?.key === id),
  );
  return open ? `\n\n${markOf(id)}` : "";
}

export function followFlight(rt: Runtime, task: Task) {
  if (!ownRevision(task) || !task.threadId) return;
  const id = task.threadId;
  transaction(rt.store.root, (j) => {
    for (const c of Object.values(j.cases))
      if (c.flight?.key === task.caseUpdate.flight && c.flight.dest.thread !== id) {
        c.flight.dest.thread = id;
        c.flight.cursor = 0;
      }
  });
}

/**
 * The work has a new thread: the open send follows it before any step is admitted, and
 * the thread takes the case's place in the sidebar (section, title, shown).
 */
export async function attachCase(rt: Runtime, slug: string, task: Task) {
  if (!task.threadId || task.routine || !existsSync(caseFile(rt.store.root))) return;
  const c = transaction(rt.store.root, (j) =>
    Object.values(j.cases).find((x) => x.work?.slug === slug && x.work.ref === task.ref),
  );
  if (!c || c.root === task.threadId) return;
  followFlight(rt, task);
  if (task.matter?.hidden) return;
  const [old, now] = await Promise.all(
    [c.root, task.threadId].map((threadId) => rt.sdk.threads.get({ threadId })),
  );
  if (!old || !now) return;
  // The plugin hides the thread it replaces; one the user hid before that stays hidden.
  if (c.stop?.code === "hidden" && old.visibility !== "visible") return;
  const keep = c.handles?.length ? !namesClient(now.title, c.handles) : now.title !== old.title;
  await rt.sdk.threads.update({
    threadId: task.threadId,
    visibility: "visible",
    parentThreadId: null,
    sectionId: c.section,
    ...(keep && old.title ? { title: old.title } : {}),
  });
  if (old.visibility === "visible")
    await rt.sdk.threads.update({ threadId: c.root, visibility: "hidden" });
  if (task.matter) {
    task.matter.shown = true;
    delete task.matter.reshow;
  }
}
