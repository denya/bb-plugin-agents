// Bound threads and owner agents. One file at the root,
// written inside one global queue; agent folders are touched only through
// their own queues, never while another agent's queue is held.

import { choiceView } from "./choices.ts";
import { type HouseThreadRow, houseThreads } from "./houseThreads.ts";
import { sha256 } from "./ids.ts";
import { forgetRoute, isRoutedOpen } from "./route.ts";
import { internalThreadIds } from "./routines.ts";
import { isSandbox, type Runtime } from "./runtime.ts";
import { type ThreadHead, threadHead, threadTasks } from "./threadHead.ts";
import type { AgentJson, ChoiceView, Task, ThreadBinding } from "./types.ts";
import { waitingOfAgent } from "./waiting.ts";
import { type MatterRow, matterRows, workerThreads } from "./workerThreads.ts";
import { workerOwners } from "./workerVisibility.ts";

let queue: Promise<unknown> = Promise.resolve();
/** AGT-260 (doctor --fix): the bindings file written through the same queue as every change. */
export function saveBindingsQueued(rt: Runtime): Promise<void> {
  return inBindings(() => rt.store.saveBindings());
}

function inBindings<T>(work: () => Promise<T>): Promise<T> {
  const next = queue.then(work, work);
  queue = next.catch(() => undefined);
  return next;
}

const INTERNAL_META_ROLES = new Set(["front-desk", "worker", "verifier"]);

export interface BindableFacts {
  id: string;
  visibility?: string | null;
  originPluginId?: string | null;
  pluginMetadata?: { readonly role?: unknown } | null;
  archivedAt?: number | string | null;
  deletedAt?: number | string | null;
  parentThreadId?: string | null;
}

/**
 * An unarchived thread that is not an internal plugin thread, visible unless it
 * is a subthread: `bb thread spawn` children are often hidden (THREAD-ASK), and
 * the user may rebind or unbind them by hand like any other thread.
 */
export function whyNotBindable(
  t: BindableFacts,
  internalThreads: ReadonlySet<string>,
  inherited = false,
  pluginId?: string,
): string | null {
  if (t.deletedAt) return "That thread was deleted.";
  if (t.archivedAt) return "That thread is archived.";
  const hidden = !!t.visibility && t.visibility !== "visible";
  if (hidden && !inherited && !t.parentThreadId) return "That thread is hidden.";
  const metaRole = t.pluginMetadata?.role;
  const spawningInternal =
    !!pluginId &&
    t.originPluginId === pluginId &&
    typeof metaRole === "string" &&
    INTERNAL_META_ROLES.has(metaRole);
  if (internalThreads.has(t.id) || spawningInternal) return "That thread belongs to a plugin.";
  return null;
}

/** The few words a disabled "Agent" menu entry shows for a refusal. */
export function shortWhy(why: string | null): string | null {
  if (!why) return null;
  if (why.includes("deleted")) return "Deleted thread";
  if (why.includes("archived")) return "Archived thread";
  if (why.includes("hidden")) return "Hidden thread";
  if (why.includes("plugin")) return "Plugin thread";
  return "Can't bind";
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

/** What the avatar shows. */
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

async function dropRoute(rt: Runtime, slug: string, threadId: string): Promise<void> {
  if (!rt.store.get(slug)) return;
  await rt.store.run(slug, async () => {
    const r = rt.store.require(slug).routes;
    if (forgetRoute(r, threadId)) await rt.store.saveRoutes(slug);
  });
}

/** bindings.setThread: the user binds or unbinds by hand. */
export function setThread(rt: Runtime, threadId: string, slug: string | null): Promise<void> {
  return inBindings(async () => {
    const t = await rt.sdk.threads.get({ threadId }).catch(() => null);
    if (!t) throw new Error("That thread does not exist.");
    const why = whyNotBindable(t, internalThreadIds(rt), false, rt.bb.pluginId);
    if (why) throw new Error(why);
    if (slug) {
      const rec = rt.store.get(slug);
      if (!rec || rec.agent.archivedAt) throw new Error("No such active agent.");
    }
    const prev = rt.store.bindings.threads[threadId]?.agent ?? null;
    // Picking the agent an inherited row already has changes nothing: the row
    // stays inherited, so asks may still reach it while it is hidden.
    if (slug && slug === prev && rt.store.bindings.threads[threadId]?.by === "parent") return;
    rt.store.bindings.threads[threadId] = {
      agent: slug,
      by: "user",
      at: new Date().toISOString(),
    };
    // Subthreads below it follow: moved with it, dropped when it is unbound.
    const moved: Array<{ id: string; from: string | null }> = [];
    for (const id of inheritedBelow(rt, threadId)) {
      const b = rt.store.bindings.threads[id] as ThreadBinding;
      moved.push({ id, from: b.agent });
      if (slug) {
        b.agent = slug;
        b.via = threadId;
      } else delete rt.store.bindings.threads[id];
    }
    await rt.store.saveBindings();
    // Moving or removing a binding also removes the old agent's route there.
    if (prev && prev !== slug) await dropRoute(rt, prev, threadId);
    for (const m of moved) if (m.from && m.from !== slug) await dropRoute(rt, m.from, m.id);
    rt.signal("", "bindings");
  });
}

/** Inherited rows below a thread, at any depth (by `parent`, or `via` for old rows). */
export function inheritedBelow(rt: Runtime, threadId: string): string[] {
  const rows = rt.store.bindings.threads;
  const found = new Set<string>();
  let frontier = new Set([threadId]);
  for (let depth = 0; frontier.size && depth < PARENT_DEPTH + 1; depth++) {
    const next = new Set<string>();
    for (const [id, b] of Object.entries(rows)) {
      if (b.by !== "parent" || found.has(id) || id === threadId) continue;
      const up = b.parent ?? b.via;
      if (up && frontier.has(up)) next.add(id);
    }
    for (const id of next) found.add(id);
    frontier = next;
  }
  return [...found];
}

/**
 * The live binding a new subthread inherits: the nearest bound ancestor, at
 * most PARENT_DEPTH parents up. A tombstone (agent null) on the way stops it.
 */
export const PARENT_DEPTH = 4;

export function inheritedFrom(
  rt: Runtime,
  parentOf: (id: string) => string | null | undefined,
  parentId: string | null | undefined,
): { agent: string; via: string } | null {
  let id = parentId ?? null;
  for (let depth = 0; id && depth < PARENT_DEPTH; depth++) {
    const b = rt.store.bindings.threads[id];
    if (b) {
      if (!b.agent) return null;
      const r = rt.store.get(b.agent);
      if (!r || r.agent.archivedAt) return null;
      return { agent: b.agent, via: b.by === "parent" && b.via ? b.via : id };
    }
    id = parentOf(id) ?? null;
  }
  return null;
}

/** THREAD-ASK S2: the root binding that decides trust for a thread. */
export function rootBindingOf(
  rt: Runtime,
  threadId: string,
): { rootId: string; binding: ThreadBinding } | null {
  const b = rt.store.bindings.threads[threadId];
  if (!b?.agent) return null;
  if (b.by !== "parent") return { rootId: threadId, binding: b };
  const root = b.via ? rt.store.bindings.threads[b.via] : undefined;
  if (!root || root.agent !== b.agent || root.by === "parent") return null;
  return { rootId: b.via as string, binding: root };
}

/** True when the user marked this thread (or its root) trusted for this agent. */
export function isTrusted(rt: Runtime, slug: string, threadId: string): boolean {
  const r = rootBindingOf(rt, threadId);
  return !!r && r.binding.agent === slug && r.binding.by === "user" && r.binding.trusted === true;
}

/** `bb agents trust`: only the user, only a thread they bound to that agent by hand. */
export function setTrusted(
  rt: Runtime,
  slug: string,
  threadId: string,
  on: boolean,
): Promise<{ title: string; projectId: string }> {
  return inBindings(async () => {
    const b = rt.store.bindings.threads[threadId];
    if (!b || b.agent !== slug)
      throw new Error("That thread is not bound to this agent. Bind it first: bb agents bind.");
    if (b.by !== "user")
      throw new Error(
        "Only a thread you bound by hand can be trusted; a subthread follows its root.",
      );
    const t = await rt.sdk.threads.get({ threadId }).catch(() => null);
    if (!t) throw new Error("That thread does not exist.");
    if (on) b.trusted = true;
    else delete b.trusted;
    await rt.store.saveBindings();
    rt.signal("", "bindings");
    return { title: t.title ?? t.titleFallback ?? "(untitled)", projectId: t.projectId };
  });
}

/** True when the project-owner rule should bind this new thread. */
export function shouldBindByProject(
  rt: Runtime,
  t: BindableFacts & { projectId: string; parentThreadId?: string | null },
): string | null {
  const owner = rt.store.bindings.projects[t.projectId];
  if (!owner) return null;
  if (t.parentThreadId) return null;
  if (whyNotBindable(t, internalThreadIds(rt), false, rt.bb.pluginId)) return null;
  if (rt.store.bindings.threads[t.id]) return null;
  const rec = rt.store.get(owner.agent);
  return rec && !rec.agent.archivedAt ? owner.agent : null;
}

/** thread.created. */
export function onThreadCreated(
  rt: Runtime,
  t: BindableFacts & { projectId: string; parentThreadId?: string | null },
): Promise<boolean> {
  // A reloaded plugin's old instance still gets events: it binds nothing (B-109).
  if (rt.disposed) return Promise.resolve(false);
  return inBindings(async () => {
    if (t.parentThreadId) return bindSubthread(rt, t);
    const owner = shouldBindByProject(rt, t);
    if (!owner) return false;
    rt.store.bindings.threads[t.id] = { agent: owner, by: "project", at: new Date().toISOString() };
    await rt.store.saveBindings();
    rt.signal("", "bindings");
    return true;
  });
}

/** Inside the bindings queue: a new subthread takes its bound ancestor's agent. */
async function bindSubthread(
  rt: Runtime,
  t: BindableFacts & { parentThreadId?: string | null },
): Promise<boolean> {
  if (rt.store.bindings.threads[t.id]) return false;
  if (whyNotBindable(t, internalThreadIds(rt), true, rt.bb.pluginId)) return false;
  const parents = new Map<string, string | null>();
  let id = t.parentThreadId ?? null;
  for (let d = 0; id && d < PARENT_DEPTH && !rt.store.bindings.threads[id]; d++) {
    const p = await rt.sdk.threads.get({ threadId: id }).catch(() => null);
    const up = p?.parentThreadId ?? null;
    parents.set(id, up);
    id = up;
  }
  const from = inheritedFrom(rt, (x) => parents.get(x), t.parentThreadId);
  if (!from) return false;
  rt.store.bindings.threads[t.id] = {
    agent: from.agent,
    by: "parent",
    via: from.via,
    parent: t.parentThreadId as string,
    at: new Date().toISOString(),
  };
  await rt.store.saveBindings();
  rt.signal("", "bindings");
  return true;
}

type ListedThread = Awaited<ReturnType<Runtime["sdk"]["threads"]["list"]>>[number];

async function listByIds(rt: Runtime, ids: readonly string[]): Promise<Map<string, ListedThread>> {
  const out = new Map<string, ListedThread>();
  for (let i = 0; i < ids.length; i += 200) {
    const chunk = ids.slice(i, i + 200);
    for (const t of await rt.sdk.threads.list({
      threadIds: chunk,
      limit: chunk.length,
      includeHidden: true,
    }))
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

/**
 * Unarchived child threads (hidden included), newest pages first, at most
 * 10 pages. Children of a bound thread are found among them in memory.
 */
async function childThreads(rt: Runtime): Promise<ListedThread[]> {
  if (!Object.values(rt.store.bindings.threads).some((b) => b.agent)) return [];
  const out: ListedThread[] = [];
  for (let offset = 0, pages = 0; pages < 10; pages++) {
    const page = await rt.sdk.threads.list({
      hasParent: true,
      includeHidden: true,
      archived: false,
      limit: 200,
      offset,
    });
    if (!page.length) break;
    offset += page.length;
    out.push(...page.filter((t) => !!t.parentThreadId));
  }
  return out;
}

/** bindings.setProject. */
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
      const mine = internalThreadIds(rt);
      for (const t of await rootThreadsOf(rt, projectId)) {
        if (rt.store.bindings.threads[t.id] || whyNotBindable(t, mine, false, rt.bb.pluginId))
          continue;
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
  const mine = internalThreadIds(rt);
  return (await rootThreadsOf(rt, projectId)).filter(
    (t) => !rt.store.bindings.threads[t.id] && !whyNotBindable(t, mine, false, rt.bb.pluginId),
  ).length;
}

/**
 * Reconcile: drop bindings to gone threads and agents and to
 * gone projects; bind new root threads of owned projects the events missed.
 */
export async function reconcileBindings(rt: Runtime): Promise<string[]> {
  // The slow listing runs outside the lock; only the writes hold it.
  const children = await childThreads(rt).catch(() => [] as ListedThread[]);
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
    const mine = internalThreadIds(rt);
    for (const id of ids) {
      const entry = b.threads[id] as ThreadBinding;
      // The list may return archived or hidden threads: check each one.
      const t = listed.get(id);
      const inherited = entry.by === "parent";
      if (!t || whyNotBindable(t, mine, inherited, rt.bb.pluginId) || !live(entry.agent)) {
        if (entry.agent) await dropRoute(rt, entry.agent, id);
        delete b.threads[id];
        notes.push(`binding of ${id} dropped`);
      }
    }
    // Inherited rows whose root or parent is gone or moved away go too (THREAD-ASK).
    for (let pass = 0, changed = true; changed && pass < PARENT_DEPTH + 1; pass++) {
      changed = false;
      for (const [id, entry] of Object.entries(b.threads)) {
        if (entry.by !== "parent") continue;
        const root = entry.via ? b.threads[entry.via] : undefined;
        const up = entry.parent && entry.parent !== entry.via ? b.threads[entry.parent] : root;
        if (
          root?.agent &&
          root.agent === entry.agent &&
          root.by !== "parent" &&
          up?.agent === entry.agent
        )
          continue;
        if (entry.agent) await dropRoute(rt, entry.agent, id);
        delete b.threads[id];
        changed = true;
        notes.push(`inherited binding of ${id} dropped`);
      }
    }
    // Subthreads the events missed, from the one listing of all child threads.
    const parentOf = new Map(children.map((c) => [c.id, c.parentThreadId ?? null]));
    for (const c of children) {
      const have = b.threads[c.id];
      // Rows from before `parent` was kept get it now.
      if (have?.by === "parent" && !have.parent && c.parentThreadId) {
        have.parent = c.parentThreadId;
        notes.push(`parent of ${c.id} noted`);
      }
      if (have || whyNotBindable(c, mine, true, rt.bb.pluginId)) continue;
      const from = inheritedFrom(rt, (x) => parentOf.get(x), c.parentThreadId);
      if (!from) continue;
      b.threads[c.id] = {
        agent: from.agent,
        by: "parent",
        via: from.via,
        parent: c.parentThreadId as string,
        at: new Date().toISOString(),
      };
      notes.push(`bound ${c.id} by parent`);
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
  if (rt.disposed) return Promise.resolve();
  return inBindings(async () => {
    const entry = rt.store.bindings.threads[threadId];
    if (!entry) return;
    const below = inheritedBelow(rt, threadId).map((id) => ({
      id,
      agent: rt.store.bindings.threads[id]?.agent ?? null,
    }));
    delete rt.store.bindings.threads[threadId];
    for (const x of below) delete rt.store.bindings.threads[x.id];
    await rt.store.saveBindings();
    if (entry.agent) await dropRoute(rt, entry.agent, threadId);
    for (const x of below) if (x.agent) await dropRoute(rt, x.agent, x.id);
    rt.signal("", "bindings");
  });
}

/** AGT-557: the open card with answer buttons of a work's question; BB shows approvals itself. */
function openChoice(rt: Runtime, slug: string, task: Task): ThreadChoice | null {
  const id = task.needsYou?.questionId;
  if (task.state !== "needs_you" || !id) return null;
  for (const at of [slug, ...rt.store.slugs().filter((s) => s !== slug)])
    for (const c of rt.store.get(at)?.exchanges.choices ?? []) {
      const f = c.from;
      const mine =
        f.kind === "task"
          ? at === slug && f.task === task.ref && f.questionId === id
          : f.kind === "held" && f.owner === slug && f.task === task.ref && f.held === id;
      if (mine && c.state === "open" && c.options.length && !c.detail)
        return { slug: at, choice: choiceView(c) };
    }
  return null;
}

export interface ThreadChoice {
  /** The agent whose record the card is: a tap goes there. */
  slug: string;
  choice: ChoiceView;
}

/** bindings.forThreads (keyed): what a thread's surfaces draw. */
export async function forThreads(rt: Runtime, threadIds: readonly string[]) {
  const listed = threadIds.length
    ? await listByIds(rt, threadIds)
    : new Map<string, ListedThread>();
  const mine = internalThreadIds(rt);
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
      /** Why it cannot be bound, in a few words; null when it can. */
      blocked: string | null;
      hereWorking: boolean;
      /** The agent whose work thread this is (a task's worker), or null. */
      worker: { slug: string; name: string } | null;
      /** AGT-639: the agent whose front-desk thread this is, or was; else null. */
      desk: { slug: string; name: string } | null;
      /** AGT-557: the header of a work thread; null for any other thread. */
      head: (ThreadHead & { ask?: ThreadChoice }) | null;
      /** AGT-321: BB keeps it out of its list (visibility hidden). */
      hidden: boolean;
    }
  > = {};
  const owners = workerOwners(rt);
  const desks = await deskOwners(
    rt,
    threadIds.filter((id) => !owners.has(id)),
    (id) => listed.get(id)?.originPluginId === rt.bb.pluginId,
  );
  const work = new Map<string, Map<string, Task>>();
  const headOf = (id: string, slug: string | undefined) => {
    const tasks = slug ? rt.store.get(slug)?.tasks.tasks : undefined;
    if (!slug || !tasks) return null;
    let byThread = work.get(slug);
    if (!byThread) {
      byThread = threadTasks(tasks);
      work.set(slug, byThread);
    }
    const task = byThread.get(id);
    if (!task) return null;
    const ask = openChoice(rt, slug, task);
    return { ...threadHead(task), ...(ask ? { ask } : {}) };
  };
  for (const id of threadIds) {
    const maker = owners.get(id) ?? rt.roles.get(id)?.slug;
    const t = listed.get(id);
    const slug = boundAgent(rt, id);
    const rec = slug ? rt.store.require(slug) : null;
    const blocked = t
      ? shortWhy(whyNotBindable(t, mine, false, rt.bb.pluginId))
      : "Thread not found";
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
      bindable: !blocked,
      blocked,
      hereWorking: rec
        ? rec.tasks.tasks.some((x) => x.route?.threadId === id && isRoutedOpen(x))
        : false,
      // AGT-299: every thread the plugin made for an agent (its chat and work
      // threads, also those whose task left the list) names the agent.
      worker: workerOf(rt, maker),
      desk: workerOf(rt, desks.get(id)),
      head: headOf(id, maker),
      hidden: !!t?.visibility && t.visibility !== "visible",
    };
  }
  return out;
}

const madeAs = new WeakMap<Runtime, Map<string, string | null>>();

/**
 * AGT-639: the agent of each front-desk thread. A replaced one is known only by what
 * BB keeps with the plugin's own thread since it was made.
 */
async function deskOwners(
  rt: Runtime,
  ids: readonly string[],
  isOwn: (id: string) => boolean,
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const id of ids) {
    const role = rt.roles.get(id);
    if (role?.role === "front-desk") out.set(id, role.slug);
  }
  // Written when the thread is made and never changed: each is asked for once.
  const known = madeAs.get(rt) ?? new Map<string, string | null>();
  madeAs.set(rt, known);
  const rest = ids.filter((id) => !rt.roles.get(id) && isOwn(id));
  const unknown = rest.filter((id) => !known.has(id));
  for (let i = 0; i < unknown.length; i += 200) {
    const found = await rt.sdk.threads
      .experimental_listPluginMetadata({ threadIds: unknown.slice(i, i + 200) })
      .catch(() => null);
    for (const { threadId, metadata: m } of found?.threads ?? [])
      known.set(threadId, m.role === "front-desk" && typeof m.agent === "string" ? m.agent : null);
  }
  for (const id of rest) {
    const slug = known.get(id);
    if (slug) out.set(id, slug);
  }
  return out;
}

function workerOf(rt: Runtime, slug: string | undefined): { slug: string; name: string } | null {
  const rec = slug ? rt.store.get(slug) : null;
  return rec ? { slug: rec.agent.slug, name: rec.agent.name } : null;
}

/**
 * threads.all (AGT-627): every live agent's threads in one list, for the page
 * only. One pass over the agents and one batched lookup, none per thread.
 */
export async function listAllThreads(
  rt: Runtime,
  caller: { readonly kind: "client" | "plugin"; readonly pluginId?: string },
): Promise<{ rows: HouseThreadRow[] }> {
  if (caller.kind !== "client") throw new Error("The list of threads is for the Agents page only.");
  const agents = rt.store.slugs().flatMap((slug) => {
    const rec = rt.store.require(slug);
    // A test agent is left out, as in the work list.
    if (rec.agent.archivedAt || isSandbox(slug, rec)) return [];
    return [
      {
        slug,
        name: rec.agent.name,
        archived: false,
        bound: boundThreadsOf(rt, slug).map((b) => b.threadId),
        matters: matterRows(rec.tasks.tasks).open,
        routes: rec.routes.routes,
      },
    ];
  });
  const ids = new Set(
    agents.flatMap((a) => [
      ...a.bound,
      ...a.matters.flatMap((m) => (m.threadId ? [m.threadId] : [])),
      ...a.routes.map((r) => r.threadId),
    ]),
  );
  const listed = new Map(
    [...(await listByIds(rt, [...ids]))].map(([id, t]) => [
      id,
      {
        title: t.title ?? t.titleFallback ?? "(untitled)",
        project: rt.projectName(t.projectId) ?? "",
        updatedAt: new Date(t.updatedAt).toISOString(),
      },
    ]),
  );
  return { rows: houseThreads(agents, listed, (id) => sha256(`thread:${id}`).slice(0, 16)) };
}

/** bindings.listForAgent: the agent's threads and its projects. */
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
        trusted: isTrusted(rt, slug, threadId),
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
  const m = matterRows(rec.tasks.tasks);
  const named = (r: MatterRow) => ({
    ...r,
    project: r.projectId ? (rt.projectName(r.projectId) ?? "") : "",
  });
  return {
    threads,
    projects,
    workers: workerThreads(rec.tasks.tasks),
    matters: { open: m.open.map(named), archive: m.archive.map(named) },
  };
}
