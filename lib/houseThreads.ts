// AGT-627: every thread of every live agent in one list, one row per thread:
// the threads bound to an agent, its open matters' threads and the user's
// threads it writes to.
//
// Pure, and safe for the page's bundle: lib/bindings.ts listAllThreads gathers
// the input.

export type ThreadTie = "bound" | "matter" | "writes";

export interface ThreadsAgent {
  slug: string;
  name: string;
  archived: boolean;
  /** Ids of the threads bound to it. */
  bound: readonly string[];
  /** Its open matters. */
  matters: ReadonlyArray<{ threadId: string | null; title: string }>;
  /** The user's threads it writes to. */
  routes: ReadonlyArray<{ threadId: string; title: string; lastAt: string }>;
}

/** What BB says of a thread it lists. */
export interface ListedFacts {
  title: string;
  project: string;
  updatedAt: string;
}

export interface HouseThreadRow {
  key: string;
  /** Null for a thread BB no longer lists: the row is not a link. */
  threadId: string | null;
  title: string;
  project: string;
  updatedAt: string;
  agents: Array<{ slug: string; name: string; ties: ThreadTie[] }>;
}

interface Found {
  agents: Map<string, { slug: string; name: string; ties: Set<ThreadTie> }>;
  matterTitle: string | null;
  route: { title: string; lastAt: string } | null;
}

/** In the order a chip says them. */
const TIES: readonly ThreadTie[] = ["bound", "matter", "writes"];

/**
 * Newest first. A thread BB does not list is left out, unless an agent wrote to
 * it: then its row keeps the time and name of the last message, and no id.
 */
export function houseThreads(
  agents: readonly ThreadsAgent[],
  listed: ReadonlyMap<string, ListedFacts>,
  /** The row key of an unlisted thread: it must not show the id. */
  hide: (threadId: string) => string,
): HouseThreadRow[] {
  const found = new Map<string, Found>();
  for (const a of agents) {
    if (a.archived) continue;
    const tie = (threadId: string, word: ThreadTie) => {
      let f = found.get(threadId);
      if (!f) {
        f = { agents: new Map(), matterTitle: null, route: null };
        found.set(threadId, f);
      }
      let mine = f.agents.get(a.slug);
      if (!mine) {
        mine = { slug: a.slug, name: a.name, ties: new Set() };
        f.agents.set(a.slug, mine);
      }
      mine.ties.add(word);
      return f;
    };
    for (const threadId of a.bound) tie(threadId, "bound");
    for (const m of a.matters) if (m.threadId) tie(m.threadId, "matter").matterTitle ??= m.title;
    for (const r of a.routes) {
      const f = tie(r.threadId, "writes");
      if (!f.route || r.lastAt > f.route.lastAt) f.route = r;
    }
  }

  const rows: HouseThreadRow[] = [];
  for (const [threadId, f] of found) {
    const t = listed.get(threadId);
    const chips = [...f.agents.values()].map((a) => ({
      slug: a.slug,
      name: a.name,
      ties: TIES.filter((word) => a.ties.has(word)),
    }));
    if (t) {
      const bound = chips.some((a) => a.ties.includes("bound"));
      rows.push({
        key: threadId,
        threadId,
        title: (bound ? null : f.matterTitle) ?? t.title,
        project: t.project,
        updatedAt: t.updatedAt,
        agents: chips,
      });
    } else if (f.route) {
      rows.push({
        key: hide(threadId),
        threadId: null,
        title: f.route.title,
        project: "",
        updatedAt: f.route.lastAt,
        agents: chips,
      });
    }
  }
  return rows.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.key.localeCompare(b.key));
}

/** The search field: title, project or an agent's name, in any case. */
export function filterThreads(rows: readonly HouseThreadRow[], query: string): HouseThreadRow[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...rows];
  return rows.filter((r) =>
    [r.title, r.project, ...r.agents.map((a) => a.name)].some((s) => s.toLowerCase().includes(q)),
  );
}
