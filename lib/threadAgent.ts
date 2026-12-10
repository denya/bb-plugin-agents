// Whose BB thread this is, whether that agent is on the plugin team, and whether the
// work in it is routine lineage (a routine run, work it started, or a front desk turn
// that wakes on one). Stored fields only. Used by the plugin's own refusals
// (refuseFromSpawnedThread); the protect hook that also read it is gone (AGT-324).
// 0.3.2: for routine lineage it also names the folders bound
// to the routine's agent (canonical), where that work may change code.

import {
  boundFolders,
  routineLineage,
  routineOrigin,
  routineRootOf,
  turnRoutineRoot,
} from "./exchange.ts";
import type { Grant } from "./grants.ts";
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
        // AGT-270 SPEC v4: the ban check's reading, stored when each item was granted.
        grants = [
          ...new Set((task.authorised ?? []).flatMap((a) => task.authorisedBans?.[a] ?? [])),
        ];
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
 * How far up threadAgentDeep walks parentThreadId. Larger than PARENT_DEPTH, so a
 * deep chain of the user's own threads still reaches its root and stays ordinary.
 */
export const DEEP_LIMIT = 32;

export type DeepAgent = ThreadAgent & {
  /** BB did not say whose the thread is (lookup failed, a cycle, too deep). */
  unresolved?: true;
  /** Why: BB did not answer ("error"), or its answers never reached a root. */
  unresolvedBy?: "error" | "loop" | "depth";
};

type ThreadInfo = {
  parentThreadId?: string | null;
  sourceThreadId?: string | null;
  originKind?: string | null;
};

/**
 * The thread a thread's work comes from, as BB reports it: its parent, or for a fork
 * its source (Architect on 2b46988c, finding 5: a fork of agent work is agent work).
 * Throws when BB does not answer (Security on c5267882: BB that does not know the
 * thread did not answer). No time-window claims (D-004).
 */
async function parentOf(rt: Runtime, id: string): Promise<string | null> {
  const t = (await rt.sdk.threads.get({ threadId: id })) as ThreadInfo | null;
  if (!t) throw new Error(`thread ${id} not found`);
  return t.parentThreadId || (t.originKind === "fork" ? t.sourceThreadId : null) || null;
}

/**
 * Security's review of 0.5.9 (high): a thread an agent's worker or a routine spawned
 * (bb thread spawn, a workflow) works for that agent too, never as the user's own
 * thread. Walks parentThreadId and takes the first ancestor that belongs to an agent
 * or a routine (its agent, routine lineage and grants).
 * Security's verdict on 0.5.9 (critical; PRINCIPLES 19, R24): the thread is the
 * user's ordinary one only when the walk reaches a root with every lookup answered.
 * A failed lookup, a cycle or a chain deeper than DEEP_LIMIT is routine work with no
 * grants (the three bans and the tamper zone only), never "no bans", never "block all".
 */
export async function threadAgentDeep(rt: Runtime, threadId: string): Promise<DeepAgent> {
  const own = threadAgent(rt, threadId);
  if (own.agent || own.routineOrigin) return own;
  const unresolved = (by: "error" | "loop" | "depth"): DeepAgent => ({
    ...own,
    routineOrigin: true,
    routineFolders: [],
    readArchives: [],
    userApproved: false,
    grants: [],
    unresolved: true,
    unresolvedBy: by,
  });
  const seen = new Set<string>();
  let id = threadId.trim();
  for (let d = 0; d < DEEP_LIMIT; d++) {
    seen.add(id);
    let up: string | null;
    try {
      up = await parentOf(rt, id);
    } catch {
      return unresolved("error");
    }
    if (!up) return own;
    if (seen.has(up)) return unresolved("loop");
    const who = threadAgent(rt, up);
    if (who.agent || who.routineOrigin) return who;
    id = up;
  }
  return unresolved("depth");
}

/**
 * Security's re-check of bcd31d31 (high): a thread an agent's work or a routine
 * spawned is not the user's own for the CLI's agent checks either. Throws the
 * given refusal when the thread is routine work or descends from an agent's work.
 * Security's verdict on 0.5.9 (critical; PRINCIPLES 19): a lookup BB does not answer
 * never refuses: the thread may be the user's own, and no failure blocks it.
 * A chain BB answers but that never reaches a root (a cycle, deeper than DEEP_LIMIT)
 * is read the same way (Architect on 59dc8f52, R24): routine work without grants, so
 * only the three bans apply to it; it is never refused here.
 */
export async function refuseFromSpawnedThread(
  rt: Runtime,
  threadId: string | undefined,
  refuse: () => never,
): Promise<void> {
  if (!threadId) return;
  const who = await threadAgentDeep(rt, threadId).catch(() => null);
  if (!who || who.unresolved) return;
  if (who.routineOrigin || (who.agent && threadAgent(rt, threadId).agent === null)) refuse();
}
