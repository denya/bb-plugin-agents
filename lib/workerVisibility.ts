// "Show agents' work threads" (setting showWorkerThreads): the plugin starts
// work threads hidden; with the switch on it stops hiding them, so they sit in
// BB's own thread list in their usual place. Off is an exact undo: only the
// threads the switch revealed are hidden again, never one the user or a
// sidebar section showed on purpose.

import type { Runtime } from "./runtime.ts";
import { workerThreads } from "./workerThreads.ts";

const KEY = "workerThreads.revealed";

/** A work thread as BB lists it: only what the plan reads. */
export interface WorkerFacts {
  id: string;
  visibility?: string | null;
  archivedAt?: number | string | null;
  sectionId?: string | null;
}

export interface VisibilityPlan {
  show: string[];
  hide: string[];
  /** The record after the plan ran. */
  revealed: string[];
}

/**
 * On: show every hidden, unarchived work thread not shown before and remember
 * it (one the switch showed and the user hid again stays hidden). Off: hide
 * again what the switch showed and that is still visible outside a section.
 */
export function planVisibility(
  on: boolean,
  workers: readonly WorkerFacts[],
  revealed: readonly string[],
): VisibilityPlan {
  if (on) {
    // B-112: a thread the switch already showed and that is hidden now was
    // hidden by hand: it stays hidden. Gone or archived ids leave the record.
    const known = new Set(revealed);
    const show = workers
      .filter((w) => !w.archivedAt && w.visibility !== "visible" && !known.has(w.id))
      .map((w) => w.id);
    const live = new Set(workers.filter((w) => !w.archivedAt).map((w) => w.id));
    return {
      show,
      hide: [],
      revealed: [...new Set([...revealed.filter((id) => live.has(id)), ...show])],
    };
  }
  const byId = new Map(workers.map((w) => [w.id, w]));
  const hide = revealed.filter((id) => {
    const w = byId.get(id);
    return !!w && w.visibility === "visible" && !w.sectionId;
  });
  return { show: [], hide, revealed: [] };
}

/** Each live agent's work threads: thread id → agent slug. */
export function workerOwners(rt: Runtime): Map<string, string> {
  const out = new Map<string, string>();
  for (const slug of rt.store.slugs()) {
    const rec = rt.store.get(slug);
    if (!rec || rec.agent.archivedAt) continue;
    for (const r of workerThreads(rec.tasks.tasks, Number.MAX_SAFE_INTEGER).rows)
      if (!out.has(r.threadId)) out.set(r.threadId, slug);
  }
  return out;
}

async function readRevealed(rt: Runtime): Promise<string[]> {
  const v = await rt.bb.storage.kv.get<string[]>(KEY);
  return Array.isArray(v) ? v.filter((x) => typeof x === "string") : [];
}

let queue: Promise<unknown> = Promise.resolve();

/** Serialized: a sync and a spawn never write the record at the same time. */
function serial<T>(job: () => Promise<T>): Promise<T> {
  const next = queue.then(job, job);
  queue = next.catch(() => undefined);
  return next;
}

/** A worker the plugin just started visible because the switch is on. */
export function rememberRevealed(rt: Runtime, threadId: string): Promise<void> {
  return serial(async () => {
    const now = await readRevealed(rt);
    if (!now.includes(threadId)) await rt.bb.storage.kv.set(KEY, [...now, threadId]);
  });
}

/** Bring BB's list in line with the switch. Returns how many threads changed. */
export function syncWorkerVisibility(rt: Runtime, on: boolean): Promise<number> {
  return serial(async () => {
    const revealed = await readRevealed(rt);
    const ids = on ? [...workerOwners(rt).keys()] : revealed;
    const workers: WorkerFacts[] = [];
    for (let i = 0; i < ids.length; i += 200) {
      const chunk = ids.slice(i, i + 200);
      workers.push(
        ...(await rt.sdk.threads.list({
          threadIds: chunk,
          limit: chunk.length,
          includeHidden: true,
        })),
      );
    }
    const plan = planVisibility(on, workers, revealed);
    // The record is written before any flip, so a crash midway still undoes.
    if (on) await rt.bb.storage.kv.set(KEY, plan.revealed);
    let changed = 0;
    for (const id of plan.show) {
      await rt.sdk.threads
        .update({ threadId: id, visibility: "visible" })
        .then(() => changed++)
        .catch((e) => rt.bb.log.warn(`show work thread ${id}: ${String(e)}`));
    }
    const failed: string[] = [];
    for (const id of plan.hide) {
      await rt.sdk.threads
        .update({ threadId: id, visibility: "hidden" })
        .then(() => changed++)
        .catch((e) => {
          failed.push(id);
          rt.bb.log.warn(`hide work thread ${id}: ${String(e)}`);
        });
    }
    if (!on) await rt.bb.storage.kv.set(KEY, failed);
    return changed;
  });
}
