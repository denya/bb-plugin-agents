// For the protect-plugin hook (scripts/protect-plugin.ts, 0.3.2): whose BB thread
// this is, whether that agent is on the plugin team, and whether the work in it is
// routine lineage (a routine run, work it started, or a front desk turn that wakes
// on one). Stored fields only; the hook asks on every guarded call, never caches.
// 0.3.2: for routine lineage it also names the folders bound
// to the routine's agent (canonical), where that work may change code.

import { PARENT_DEPTH } from "./bindings.ts";
import {
  boundFolders,
  routineLineage,
  routineOrigin,
  routineRootOf,
  turnRoutineRoot,
} from "./exchange.ts";
import { type Grant, grantsOfItems } from "./grants.ts";
import { expandTilde } from "./probe-sources.ts";
import type { Runtime } from "./runtime.ts";

export type ThreadAgent = {
  agent: string | null;
  pluginTeam: boolean;
  routineOrigin: boolean;
  /** Canonical folders bound to the routine's agent; [] unless routine lineage. */
  routineFolders: string[];
  /**
   * AGT-211: Telegram archives routine lineage may read with sqlite3 -readonly:
   * the setting telegramArchives, ~ expanded (* stays a pattern). [] unless routine lineage.
   */
  readArchives: string[];
  /**
   * AGT-231 (owner 02.12): the user approved outside actions for this worker's
   * work (its `authorised` list, from the user's own message or the approval
   * check of their quoted words): it may run commands outside the sandbox.
   */
  userApproved: boolean;
  /** AGT-268: the bans the user's approval covers for this work (people/publish/destroy). */
  grants: Grant[];
};

export function threadAgent(rt: Runtime, threadId: string): ThreadAgent {
  const id = threadId.trim();
  let agent: string | null = rt.roles.get(id)?.slug ?? null;
  let routine = false;
  let frontDesk = false;
  let root: string | null = null;
  let approved = false;
  let grants: Grant[] = [];
  for (const s of rt.store.slugs()) {
    const r = rt.store.get(s);
    if (!r) continue;
    const task = r.tasks.tasks.find((t) => t.threadId === id);
    if (task) {
      agent ??= s;
      if (agent === s) {
        routine = routineOrigin(task);
        if (routine) root = routineRootOf(s, task);
        approved = !routine && (task.authorised ?? []).some((a) => a.trim().length > 0);
        grants = grantsOfItems(task.authorised ?? []);
      }
      break;
    }
    if (r.agent.frontDesk.threadId === id) {
      agent ??= s;
      frontDesk = agent === s;
      break;
    }
  }
  if (frontDesk && agent) {
    routine = routineLineage(rt, agent);
    if (routine) root = turnRoutineRoot(rt, agent);
  }
  const team = rt.settings.pluginTeam
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);
  return {
    agent,
    pluginTeam: agent !== null && team.includes(agent),
    routineOrigin: routine,
    routineFolders: routine && root ? boundFolders(rt, root) : [],
    readArchives: routine
      ? rt.settings.telegramArchives
          .split(",")
          .map((p) => expandTilde(p.trim()))
          .filter(Boolean)
      : [],
    userApproved: approved && !routine,
    grants,
  };
}

/**
 * Security's review of 0.5.9 (high): a thread an agent's worker or a routine spawned
 * (bb thread spawn, a workflow) works for that agent too, never as the user's own
 * thread. Walks parentThreadId up to PARENT_DEPTH and takes the first ancestor that
 * belongs to an agent or a routine (its agent, routine lineage and grants).
 */
export async function threadAgentDeep(rt: Runtime, threadId: string): Promise<ThreadAgent> {
  const own = threadAgent(rt, threadId);
  if (own.agent || own.routineOrigin) return own;
  // Security's re-check of bcd31d31 (critical): never fail open. A thread that does not
  // exist ends the walk; any other error throws (the hook then keeps routine rules);
  // a chain longer than PARENT_DEPTH or a loop is read as routine work.
  const seen = new Set<string>();
  let id: string | null = threadId.trim();
  for (let d = 0; id; d++) {
    if (d >= PARENT_DEPTH || seen.has(id))
      return { ...own, routineOrigin: true, grants: [], userApproved: false };
    seen.add(id);
    let t: { parentThreadId?: string | null } | null;
    try {
      t = await rt.sdk.threads.get({ threadId: id });
    } catch (e) {
      // Security's re-check of 115229b0: only the thread itself may be gone (d === 0);
      // a gone ancestor is routine work; the error is matched by status, not any "404".
      const status = (e as { status?: number; code?: string })?.status;
      const gone =
        status === 404 ||
        /\b(not found|no such thread)\b/i.test(String((e as Error)?.message ?? ""));
      if (gone && d === 0) break;
      if (gone) return { ...own, routineOrigin: true, grants: [], userApproved: false };
      throw e;
    }
    id = t?.parentThreadId ?? null;
    if (!id) break;
    const up = threadAgent(rt, id);
    if (up.agent || up.routineOrigin) return up;
  }
  return own;
}

/**
 * Security's re-check of bcd31d31 (high): a thread an agent's work or a routine
 * spawned is not the user's own for the CLI's agent checks either. Throws the
 * given refusal when the thread is not the plugin's but descends from one.
 */
export async function refuseFromSpawnedThread(
  rt: Runtime,
  threadId: string | undefined,
  refuse: () => never,
): Promise<void> {
  if (!threadId) return;
  const who = await threadAgentDeep(rt, threadId).catch(() => null);
  if (!who || who.routineOrigin || (who.agent && threadAgent(rt, threadId).agent === null))
    refuse();
}
