// For the protect-plugin hook (scripts/protect-plugin.ts, 0.3.2): whose BB thread
// this is, whether that agent is on the plugin team, and whether the work in it is
// routine lineage (a routine run, work it started, or a front desk turn that wakes
// on one). Stored fields only; the hook asks on every guarded call, never caches.
// 0.3.2: for routine lineage it also names the folders bound
// to the routine's agent (canonical), where that work may change code.

import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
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
  createdAt?: number | null;
};

/**
 * The thread a thread's work comes from, as BB reports it: its parent, or for a fork
 * its source (Architect on 2b46988c, finding 5: a fork of agent work is agent work).
 * Throws when BB does not answer.
 */
async function parentOf(rt: Runtime, id: string): Promise<{ up: string | null; t: ThreadInfo }> {
  const t = ((await rt.sdk.threads.get({ threadId: id })) ?? {}) as ThreadInfo;
  const up = t.parentThreadId || (t.originKind === "fork" ? t.sourceThreadId : null) || null;
  return { up, t };
}

/** Where the protect hook records threads agent work started (its whoDir/spawned). */
export const SPAWN_DIR = join(homedir(), ".bb", "protect-plugin-who", "spawned");
/** How long after the hook's record a started thread may claim it. */
const SPAWN_CLAIM_MS = 120_000;
const ID = /^thr_[A-Za-z0-9]{4,40}$/;

/**
 * Architect on 2b46988c (finding 5): the agent thread that started this root thread
 * outside its lineage (a fork of another thread, env -u BB_THREAD_ID bb thread new),
 * from the hook's records: a record made at most SPAWN_CLAIM_MS before the thread
 * was created, of the same kind (and fork source). The first thread to match claims
 * the record for good; null when none.
 */
export function spawnedBy(id: string, t: ThreadInfo, dir = SPAWN_DIR): string | null {
  if (!dir || !ID.test(id)) return null;
  const claims = join(dir, "claims");
  try {
    const c = JSON.parse(readFileSync(join(claims, `${id}.json`), "utf8")) as { by?: unknown };
    if (typeof c.by === "string" && ID.test(c.by)) return c.by;
  } catch {}
  const created = typeof t.createdAt === "number" ? t.createdAt : null;
  if (created === null || t.parentThreadId) return null;
  let best: { file: string; by: string; gap: number } | null = null;
  let files: string[] = [];
  try {
    files = readdirSync(dir).filter((f) => f.endsWith(".json"));
  } catch {
    return null;
  }
  for (const f of files) {
    try {
      const n = JSON.parse(readFileSync(join(dir, f), "utf8")) as {
        by?: unknown;
        at?: unknown;
        kind?: unknown;
        source?: unknown;
      };
      if (typeof n.by !== "string" || !ID.test(n.by) || n.by === id || typeof n.at !== "number")
        continue;
      if (created - n.at > 24 * 3600_000) {
        rmSync(join(dir, f), { force: true });
        continue;
      }
      const gap = created - n.at;
      if (gap < -5_000 || gap > SPAWN_CLAIM_MS) continue;
      const fork = t.originKind === "fork";
      if (n.kind === "fork" ? !fork || (n.source && n.source !== t.sourceThreadId) : fork) continue;
      if (!best || Math.abs(gap) < Math.abs(best.gap)) best = { file: f, by: n.by, gap };
    } catch {}
  }
  if (!best) return null;
  try {
    mkdirSync(claims, { recursive: true, mode: 0o700 });
    writeFileSync(join(claims, `${id}.json`), JSON.stringify({ by: best.by }), { mode: 0o600 });
    rmSync(join(dir, best.file), { force: true });
  } catch {}
  return best.by;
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
export async function threadAgentDeep(
  rt: Runtime,
  threadId: string,
  spawnDir = SPAWN_DIR,
): Promise<DeepAgent> {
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
    let t: ThreadInfo;
    try {
      ({ up, t } = await parentOf(rt, id));
    } catch {
      return unresolved("error");
    }
    // A thread with no parent the hook saw agent work start (finding 5: a fork of the
    // user's thread, env -u BB_THREAD_ID bb thread new): that work is its origin.
    if (!t.parentThreadId) up = spawnedBy(id, t, spawnDir) ?? up;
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
