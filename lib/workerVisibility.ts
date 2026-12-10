// "Show agents' work threads" (setting showWorkerThreads): the plugin starts
// work threads hidden; with the switch on it stops hiding them, so they sit in
// BB's own thread list in their usual place. Off is an exact undo: only the
// threads the switch revealed are hidden again, never one the user or a
// sidebar section showed on purpose.

import type { Runtime } from "./runtime.ts";
import { workerThreads } from "./workerThreads.ts";

const KEY = "workerThreads.revealed";
/** AGT-325: threads the user hid by hand after the switch showed them. */
const HAND_KEY = "workerThreads.handHidden";

/** A work thread as BB lists it: only what the plan reads. */
export interface WorkerFacts {
  id: string;
  visibility?: string | null;
  archivedAt?: number | string | null;
  sectionId?: string | null;
  /** AGT-467: a thread the user moved out from under its agent's chat stays where it is. */
  parentThreadId?: string | null;
}

export interface VisibilityPlan {
  show: string[];
  hide: string[];
  /** The record after the plan ran. */
  revealed: string[];
  /** AGT-325: the hand-hidden record after the plan ran. */
  handHidden: string[];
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
  handHidden: readonly string[] = [],
): VisibilityPlan {
  const byId = new Map(workers.map((w) => [w.id, w]));
  if (on) {
    // B-112: a thread the switch already showed and that is hidden now was
    // hidden by hand: it stays hidden. Gone or archived ids leave the record.
    // AGT-325: so does one the user hid by hand before an earlier off.
    const known = new Set([...revealed, ...handHidden]);
    const show = workers
      .filter((w) => !w.archivedAt && w.visibility !== "visible" && !known.has(w.id))
      .map((w) => w.id);
    const live = new Set(workers.filter((w) => !w.archivedAt).map((w) => w.id));
    return {
      show,
      hide: [],
      revealed: [...new Set([...revealed.filter((id) => live.has(id)), ...show])],
      // Shown again by hand, gone or archived: it leaves the hand-hidden record.
      handHidden: handHidden.filter((id) => live.has(id) && byId.get(id)?.visibility !== "visible"),
    };
  }
  const hide = revealed.filter((id) => {
    const w = byId.get(id);
    return (
      !!w && w.visibility === "visible" && !w.sectionId && w.parentThreadId !== null // AGT-467
    );
  });
  // AGT-325: a thread the switch showed and the user hid since is kept as hand-hidden.
  const hidByHand = revealed.filter((id) => {
    const w = byId.get(id);
    return !!w && !w.archivedAt && w.visibility !== "visible";
  });
  return {
    show: [],
    hide,
    revealed: [],
    handHidden: [...new Set([...handHidden, ...hidByHand])],
  };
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

async function readList(rt: Runtime, key: string): Promise<string[]> {
  const v = await rt.bb.storage.kv.get<string[]>(key);
  return Array.isArray(v) ? v.filter((x) => typeof x === "string") : [];
}
const readRevealed = (rt: Runtime) => readList(rt, KEY);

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
    const handHidden = await readList(rt, HAND_KEY);
    const plan = planVisibility(on, workers, revealed, handHidden);
    // The records are written before any flip, so a crash midway still undoes.
    await rt.bb.storage.kv.set(HAND_KEY, plan.handHidden);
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
