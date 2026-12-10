// AGT-468: an agent's home folder. Work without a place (where: scratch) and
// reads (where: read) of an agent bound to one folder with write access run in
// that folder itself, not in the front desk's personal workspace, so the worker
// gets the folder's CLAUDE.md / AGENTS.md, hooks, project skills and the data
// git does not hold (.env, .mcp.json, linked data folders). Several such workers
// share the folder at once: unlike where: write, no one-writer lock applies;
// their brief says how to share it (tasks.ts briefFooter).
//
// Anything less clear falls back to the personal workspace, never to a refusal:
// no write-bound folder, two or more (which one is not ours to guess), a folder
// no BB project has as its source on the primary host, a folder the agents
// root denies, or a routine-lineage task whose routine agent is not bound to it.

import { boundFolders, insideFolders, routineOrigin, routineRootOf, tooBroad } from "./exchange.ts";
import { AGENTS_ROOT_DENY, canonicalPath, expandPath, type Runtime } from "./runtime.ts";
import type { Task, Where } from "./types.ts";

export interface Home {
  /** Canonical path of the folder. */
  path: string;
  /** The BB project whose source it is (the worker thread's project). */
  projectId: string;
}

/** Work that runs in the agent's home folder when it has one. */
export function homeMode(where: Where): boolean {
  return where.mode === "scratch" || where.mode === "read";
}

/**
 * The agent's home folder, or null. `routineRoot`: for routine-lineage work, the
 * routine's agent; the home must then also be one of that agent's bound folders
 * (ADR-0047: routine work reaches a code-capable folder only there).
 */
export async function homeFolder(
  rt: Runtime,
  slug: string,
  routineRoot: string | null = null,
): Promise<Home | null> {
  const rec = rt.store.get(slug);
  if (!rec || rec.agent.archivedAt) return null;
  const writable = rec.agent.bindings.filter((b) => b.write && b.path);
  if (writable.length !== 1) return null;
  const raw = expandPath(writable[0]?.path ?? "");
  if (!raw.startsWith("/")) return null;
  const path = await canonicalPath(raw);
  if (tooBroad(path)) return null;
  for (const denied of AGENTS_ROOT_DENY(rt.store.root)) {
    const deny = await canonicalPath(denied);
    if (path === deny || path.startsWith(`${deny}/`)) return null;
  }
  if (routineRoot !== null && !insideFolders(path, boundFolders(rt, routineRoot))) return null;
  const host = rt.primaryHostId;
  if (!host) return null;
  try {
    for (const p of await rt.sdk.projects.list({ includePersonal: false })) {
      for (const s of p.sources ?? []) {
        if (s.hostId !== host) continue;
        if ((await canonicalPath(s.path)) === path) return { path, projectId: p.id };
      }
    }
  } catch {
    return null;
  }
  return null;
}

/** The home a task's worker gets: none for other places; routine lineage checked. */
export async function homeForTask(
  rt: Runtime,
  slug: string,
  task: Pick<Task, "where" | "routine" | "fromRoutine" | "exchange">,
): Promise<Home | null> {
  if (!homeMode(task.where)) return null;
  const root = routineOrigin(task as Task) ? routineRootOf(slug, task as Task) : null;
  return homeFolder(rt, slug, root);
}
