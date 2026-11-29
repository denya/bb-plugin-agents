// Bound threads and owner agents (spec v3 19.2–19.4). One file at the root,
// written inside one global queue; agent folders are touched only through
// their own queues, never while another agent's queue is held.

import { forgetRoute, isRoutedOpen } from "./route.ts";
import type { Runtime } from "./runtime.ts";
import type { AgentJson, ThreadBinding } from "./types.ts";
import { waitingOfAgent } from "./waiting.ts";

let queue: Promise<unknown> = Promise.resolve();
function inBindings<T>(work: () => Promise<T>): Promise<T> {
  const next = queue.then(work, work);
  queue = next.catch(() => undefined);
  return next;
}

export interface BindableFacts {
  id: string;
  visibility?: string | null;
  originPluginId?: string | null;
  archivedAt?: number | string | null;
  deletedAt?: number | string | null;
}

/** A visible, unarchived thread that no plugin created (19.2). */
export function whyNotBindable(
  t: BindableFacts,
  pluginThreads: ReadonlySet<string>,
): string | null {
  if (t.deletedAt) return "That thread was deleted.";
  if (t.archivedAt) return "That thread is archived.";
  if (t.visibility && t.visibility !== "visible") return "That thread is hidden.";
  if (pluginThreads.has(t.id) || t.originPluginId) return "That thread belongs to a plugin.";
  return null;
}

/** The active agent a thread is bound to, or null. */
export function boundAgent(rt: Runtime, threadId: string): string | null {
  const b = rt.store.bindings.threads[threadId];
  if (!b?.agent) return null;
  const rec = rt.store.get(b.agent);
  return rec && !rec.agent.archivedAt ? b.agent : null;
}

export function boundThreadsOf(
  rt: Runtime,
  slug: string,
): Array<{ threadId: string; binding: ThreadBinding }> {
  return Object.entries(rt.store.bindings.threads)
    .filter(([, b]) => b.agent === slug)
    .map(([threadId, binding]) => ({ threadId, binding }));
}

export interface Activity {
  thinking: number;
  working: number;
  waiting: number;
  needsYou: number;
}

/** 19.6: what the avatar shows. */
export function activityOf(rt: Runtime, slug: string): Activity {
  const tasks = rt.store.require(slug).tasks.tasks;
  const routedRunning = (t: (typeof tasks)[number]) => !!t.route && t.state === "running";
  return {
    thinking: rt.working.has(slug) ? 1 : 0,
    working: tasks.filter(
      (t) => (!t.route && (t.state === "starting" || t.state === "running")) || routedRunning(t),
    ).length,
    waiting: tasks.filter((t) => t.state === "queued").length,
    // The same rule as the summary's pill (lib/waiting.ts), so the dot clears with it.
    needsYou: waitingOfAgent(rt.store.require(slug).agent, tasks, rt.store.view(slug)).length,
  };
}

const pluginThreads = (rt: Runtime) => new Set(rt.roles.allThreadIds());

async function dropRoute(rt: Runtime, slug: string, threadId: string): Promise<void> {
  if (!rt.store.get(slug)) return;
  await rt.store.run(slug, async () => {
    const r = rt.store.require(slug).routes;
    if (forgetRoute(r, threadId)) await rt.store.saveRoutes(slug);
  });
}

/** bindings.setThread: the user binds or unbinds by hand (19.3). */
export function setThread(rt: Runtime, threadId: string, slug: string | null): Promise<void> {
  return inBindings(async () => {
    const t = await rt.sdk.threads.get({ threadId }).catch(() => null);
    if (!t) throw new Error("That thread does not exist.");
    const why = whyNotBindable(t, pluginThreads(rt));
    if (why) throw new Error(why);
    if (slug) {
      const rec = rt.store.get(slug);
      if (!rec || rec.agent.archivedAt) throw new Error("No such active agent.");
    }
    const prev = rt.store.bindings.threads[threadId]?.agent ?? null;
    rt.store.bindings.threads[threadId] = {
      agent: slug,
      by: "user",
      at: new Date().toISOString(),
    };
    await rt.store.saveBindings();
    // Moving or removing a binding also removes the old agent's route there.
    if (prev && prev !== slug) await dropRoute(rt, prev, threadId);
    rt.signal("", "bindings");
  });
}

/** True when the project-owner rule should bind this new thread (19.4). */
export function shouldBindByProject(
  rt: Runtime,
  t: BindableFacts & { projectId: string; parentThreadId?: string | null },
): string | null {
  const owner = rt.store.bindings.projects[t.projectId];
  if (!owner) return null;
  if (t.parentThreadId) return null;
  if (whyNotBindable(t, pluginThreads(rt))) return null;
  if (rt.store.bindings.threads[t.id]) return null;
  const rec = rt.store.get(owner.agent);
  return rec && !rec.agent.archivedAt ? owner.agent : null;
}

/** thread.created (G 24). */
export function onThreadCreated(
  rt: Runtime,
  t: BindableFacts & { projectId: string; parentThreadId?: string | null },
): Promise<boolean> {
  return inBindings(async () => {
    const owner = shouldBindByProject(rt, t);
    if (!owner) return false;
    rt.store.bindings.threads[t.id] = { agent: owner, by: "project", at: new Date().toISOString() };
    await rt.store.saveBindings();
    rt.signal("", "bindings");
    return true;
  });
}

type ListedThread = Awaited<ReturnType<Runtime["sdk"]["threads"]["list"]>>[number];

async function listByIds(rt: Runtime, ids: readonly string[]): Promise<Map<string, ListedThread>> {
  const out = new Map<string, ListedThread>();
  for (let i = 0; i < ids.length; i += 200) {
    const chunk = ids.slice(i, i + 200);
    for (const t of await rt.sdk.threads.list({ threadIds: chunk, limit: chunk.length }))
      out.set(t.id, t);
  }
  return out;
}

/** Visible, unarchived root threads of a project, all pages. */
async function rootThreadsOf(rt: Runtime, projectId: string): Promise<ListedThread[]> {
  const out: ListedThread[] = [];
  for (let offset = 0, pages = 0; pages < 50; pages++) {
    const page = await rt.sdk.threads.list({ projectId, archived: false, limit: 200, offset });
    if (!page.length) break;
    offset += page.length;
    out.push(...page.filter((t) => !t.parentThreadId));
  }
  return out;
}

/** bindings.setProject (19.4). */
export function setProject(
  rt: Runtime,
  projectId: string,
  slug: string | null,
  bindExisting = false,
): Promise<{ bound: number }> {
  return inBindings(async () => {
    if (projectId === rt.personalProjectId)
      throw new Error("The Personal project cannot have an owner: it holds threads of every kind.");
    if (!slug) {
      delete rt.store.bindings.projects[projectId];
      await rt.store.saveBindings();
      rt.signal("", "bindings");
      return { bound: 0 };
    }
    const rec = rt.store.get(slug);
    if (!rec || rec.agent.archivedAt) throw new Error("No such active agent.");
    const cur = rt.store.bindings.projects[projectId];
    if (!cur || cur.agent !== slug)
      rt.store.bindings.projects[projectId] = { agent: slug, since: new Date().toISOString() };
    let bound = 0;
    if (bindExisting) {
      const mine = pluginThreads(rt);
      for (const t of await rootThreadsOf(rt, projectId)) {
        if (rt.store.bindings.threads[t.id] || whyNotBindable(t, mine)) continue;
        rt.store.bindings.threads[t.id] = {
          agent: slug,
          by: "project",
          at: new Date().toISOString(),
        };
        bound += 1;
      }
    }
    await rt.store.saveBindings();
    rt.signal("", "bindings");
    return { bound };
  });
}

/** How many existing threads "Bind the existing threads too" would bind. */
export async function unboundRootCount(rt: Runtime, projectId: string): Promise<number> {
  const mine = pluginThreads(rt);
  return (await rootThreadsOf(rt, projectId)).filter(
    (t) => !rt.store.bindings.threads[t.id] && !whyNotBindable(t, mine),
  ).length;
}

/**
 * Reconcile (19.2, 19.4): drop bindings to gone threads and agents and to
 * gone projects; bind new root threads of owned projects the events missed.
 */
export function reconcileBindings(rt: Runtime): Promise<string[]> {
  return inBindings(async () => {
    const notes: string[] = [];
    const b = rt.store.bindings;
    const live = (slug: string | null) => {
      if (!slug) return true;
      const r = rt.store.get(slug);
      return !!r && !r.agent.archivedAt;
    };
    const ids = Object.keys(b.threads);
    const listed = ids.length ? await listByIds(rt, ids) : new Map<string, ListedThread>();
    const mine = pluginThreads(rt);
    for (const id of ids) {
      const entry = b.threads[id] as ThreadBinding;
      // The list may return archived or hidden threads: check each one.
      const t = listed.get(id);
      if (!t || whyNotBindable(t, mine) || !live(entry.agent)) {
        if (entry.agent) await dropRoute(rt, entry.agent, id);
        delete b.threads[id];
        notes.push(`binding of ${id} dropped`);
      }
    }
    const projects = new Set(
      (await rt.sdk.projects.list({ includePersonal: true })).map((p) => p.id),
    );
    for (const [pid, owner] of Object.entries(b.projects)) {
      if (!projects.has(pid) || !live(owner.agent)) {
        delete b.projects[pid];
        notes.push(`owner of ${pid} dropped`);
        continue;
      }
      const since = Date.parse(owner.since);
      for (const t of await rootThreadsOf(rt, pid)) {
        if (t.createdAt < since) continue;
        if (!shouldBindByProject(rt, { ...t, projectId: pid })) continue;
        b.threads[t.id] = { agent: owner.agent, by: "project", at: new Date().toISOString() };
        notes.push(`bound ${t.id} by project`);
      }
    }
    if (notes.length) {
      await rt.store.saveBindings();
      rt.signal("", "bindings");
    }
    return notes;
  });
}

/** A bound thread lost: archived or deleted (thread.archived / thread.deleted). */
export function onThreadGone(rt: Runtime, threadId: string): Promise<void> {
  return inBindings(async () => {
    const entry = rt.store.bindings.threads[threadId];
    if (!entry) return;
    delete rt.store.bindings.threads[threadId];
    await rt.store.saveBindings();
    if (entry.agent) await dropRoute(rt, entry.agent, threadId);
    rt.signal("", "bindings");
  });
}

/** bindings.forThreads (keyed): what a thread's surfaces draw. */
export async function forThreads(rt: Runtime, threadIds: readonly string[]) {
  const listed = threadIds.length
    ? await listByIds(rt, threadIds)
    : new Map<string, ListedThread>();
  const mine = pluginThreads(rt);
  const out: Record<
    string,
    {
      agent: {
        slug: string;
        name: string;
        avatar: AgentJson["avatar"];
        activity: Activity;
        emoji: string | null;
      } | null;
      bindable: boolean;
      hereWorking: boolean;
    }
  > = {};
  for (const id of threadIds) {
    const t = listed.get(id);
    const slug = boundAgent(rt, id);
    const rec = slug ? rt.store.require(slug) : null;
    out[id] = {
      agent: rec
        ? {
            slug: rec.agent.slug,
            name: rec.agent.name,
            avatar: rec.agent.avatar,
            activity: activityOf(rt, rec.agent.slug),
            emoji: rec.agent.avatar?.kind === "emoji" ? rec.agent.avatar.value : null,
          }
        : null,
      bindable: !!t && !whyNotBindable(t, mine),
      hereWorking: rec
        ? rec.tasks.tasks.some((x) => x.route?.threadId === id && isRoutedOpen(x))
        : false,
    };
  }
  return out;
}

/** bindings.listForAgent: the agent's threads and its projects (19.3, 19.4). */
export async function listForAgent(rt: Runtime, slug: string) {
  const rec = rt.store.require(slug);
  const bound = boundThreadsOf(rt, slug);
  const listed = await listByIds(
    rt,
    bound.map((b) => b.threadId),
  );
  const threads = bound
    .filter((b) => listed.has(b.threadId))
    .map(({ threadId, binding }) => {
      const t = listed.get(threadId) as ListedThread;
      return {
        threadId,
        title: t.title ?? t.titleFallback ?? "(untitled)",
        project: rt.projectName(t.projectId) ?? "",
        updatedAt: new Date(t.updatedAt).toISOString(),
        by: binding.by,
      };
    })
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const projects = [];
  for (const bnd of rec.agent.bindings) {
    if (!bnd.projectId || bnd.projectId === rt.personalProjectId) continue;
    const owner = rt.store.bindings.projects[bnd.projectId];
    projects.push({
      projectId: bnd.projectId,
      name: rt.projectName(bnd.projectId) ?? "A project",
      owned: owner?.agent === slug,
      ownedBy:
        owner && owner.agent !== slug ? (rt.store.get(owner.agent)?.agent.name ?? null) : null,
      existing:
        owner?.agent === slug ? await unboundRootCount(rt, bnd.projectId).catch(() => 0) : 0,
    });
  }
  return { threads, projects };
}
