// B-073 (AGT-69): one agent's matters and bound threads, grouped by project,
// for «Threads by agent» in the house. Pure.

export interface ThreadRowIn {
  threadId: string | null;
  title: string;
  project: string;
  /** ISO of the newest activity, for the order within a project. */
  at: string;
  kind: "matter" | "thread";
}

export interface ProjectGroup {
  project: string;
  rows: ThreadRowIn[];
}

/** Matters first by recency within each project; projects by their newest row; one row per thread. */
export function groupByProject(rows: readonly ThreadRowIn[]): ProjectGroup[] {
  const seen = new Set<string>();
  const groups = new Map<string, ThreadRowIn[]>();
  for (const r of [...rows].sort((a, b) => b.at.localeCompare(a.at))) {
    if (r.threadId) {
      if (seen.has(r.threadId)) continue;
      seen.add(r.threadId);
    }
    const list = groups.get(r.project) ?? [];
    list.push(r);
    groups.set(r.project, list);
  }
  return [...groups.entries()].map(([project, rows]) => ({ project, rows }));
}
