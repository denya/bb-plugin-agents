// Deleting an archived agent (a "deep archive"). The agent's folder stays on
// disk with `deletedAt` set in agent.json; the store never loads it again, so
// it is gone from every list, the routine sweep, events, agents_ask and the
// thread list. Its thread and project bindings are saved in deleted.json in
// the folder and given back on restore.
//
// Restore: `bb agents restore <slug>` (the agent comes back archived), or by
// hand: set "deletedAt": null in <agentsRoot>/<slug>/agent.json, then
// `bb plugin reload agents` (bindings are then not given back).

import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type AgentSummary, summarize } from "./ops.ts";
import type { Runtime } from "./runtime.ts";
import type { BindingsJson } from "./types.ts";

const MARK = "deleted.json";

interface DeletedMark {
  schema: 1;
  slug: string;
  name: string;
  deletedAt: string;
  threads: BindingsJson["threads"];
  projects: BindingsJson["projects"];
}

export interface DeletedAgent {
  slug: string;
  name: string;
  deletedAt: string | null;
}

export async function deleteAgent(rt: Runtime, slug: string): Promise<{ deleted: true }> {
  return rt.store.run(slug, async () => {
    const record = rt.store.require(slug);
    if (!record.agent.archivedAt) throw new Error("Archive the agent first.");
    if (record.tasks.tasks.some((t) => t.state === "running" || t.state === "starting"))
      throw new Error("Some work is still running; stop it first.");
    const at = new Date().toISOString();
    const b = rt.store.bindings;
    const threads = Object.fromEntries(
      Object.entries(b.threads).filter(([, v]) => v.agent === slug),
    );
    const projects = Object.fromEntries(
      Object.entries(b.projects).filter(([, v]) => v.agent === slug),
    );
    const mark: DeletedMark = {
      schema: 1,
      slug,
      name: record.agent.name,
      deletedAt: at,
      threads,
      projects,
    };
    await writeFile(join(rt.store.dir(slug), MARK), `${JSON.stringify(mark, null, 2)}\n`);
    for (const id of Object.keys(threads)) delete b.threads[id];
    for (const id of Object.keys(projects)) delete b.projects[id];
    await rt.store.saveBindings();
    await rt.store.appendLog(slug, "agent deleted (deep archive)");
    await rt.store.markDeleted(slug, at);
    rt.roles.retire(slug);
    rt.seeds.delete(slug);
    rt.working.delete(slug);
    rt.awaiting.delete(slug);
    rt.signal(slug, "deleted");
    return { deleted: true as const };
  });
}

/** Why a slug cannot be deleted now, or null when it can. */
export function deleteBlocker(rt: Runtime, slug: string): string | null {
  const record = rt.store.get(slug);
  if (!record) return rt.store.deleted().includes(slug) ? "already deleted" : "no such agent";
  if (!record.agent.archivedAt) return "not archived";
  if (record.tasks.tasks.some((t) => t.state === "running" || t.state === "starting"))
    return "work still running";
  return null;
}

/**
 * AGT-323: several agents in one call, all or none. Every slug is checked first;
 * if any fails, nothing is deleted and the failures come back.
 */
export async function deleteAgents(
  rt: Runtime,
  slugs: string[],
): Promise<{ deleted: string[]; refused: { slug: string; reason: string }[] }> {
  const unique = [...new Set(slugs)];
  const refused = unique.flatMap((slug) => {
    const reason = deleteBlocker(rt, slug);
    return reason ? [{ slug, reason }] : [];
  });
  if (refused.length) return { deleted: [], refused };
  const deleted: string[] = [];
  for (const slug of unique) {
    await deleteAgent(rt, slug);
    deleted.push(slug);
  }
  return { deleted, refused };
}

export async function listDeleted(rt: Runtime): Promise<DeletedAgent[]> {
  const out: DeletedAgent[] = [];
  for (const slug of rt.store.deleted()) {
    try {
      const a = JSON.parse(await readFile(join(rt.store.dir(slug), "agent.json"), "utf8")) as {
        name?: string;
        deletedAt?: string | null;
      };
      out.push({ slug, name: a.name ?? slug, deletedAt: a.deletedAt ?? null });
    } catch {
      out.push({ slug, name: slug, deletedAt: null });
    }
  }
  return out;
}

/** Brings a deleted agent back, archived; bindings nobody took since come back too. */
export async function restoreAgent(rt: Runtime, slug: string): Promise<AgentSummary> {
  return rt.store.run(slug, async () => {
    const record = await rt.store.restoreDeleted(slug);
    let mark: DeletedMark | null = null;
    try {
      mark = JSON.parse(await readFile(join(rt.store.dir(slug), MARK), "utf8")) as DeletedMark;
    } catch {
      // restored by hand or an older mark: no bindings to give back
    }
    if (mark) {
      const b = rt.store.bindings;
      for (const [id, v] of Object.entries(mark.threads ?? {}))
        if (!b.threads[id]) b.threads[id] = v;
      for (const [id, v] of Object.entries(mark.projects ?? {}))
        if (!b.projects[id]) b.projects[id] = v;
      await rt.store.saveBindings();
    }
    rt.roles.addAgent(record.agent, record.tasks.tasks);
    await rt.rebuildSeed(slug).catch(() => undefined);
    await rt.store.appendLog(slug, "agent restored from the deep archive (archived)");
    rt.signal(slug, "restored");
    return summarize(rt, slug);
  });
}
