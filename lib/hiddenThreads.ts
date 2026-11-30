// The house's "Show hidden threads": each live agent's newest work threads
// with their subthreads, for the agent list and the phone overview. Read only
// while the switch is on; BB is asked twice (the work threads by id, then the
// child threads), not once per agent.

import type { Runtime } from "./runtime.ts";
import {
  type HiddenThreadRow,
  HOUSE_ROWS,
  type ListedLite,
  withSubthreads,
  workerThreads,
} from "./workerThreads.ts";

const CHILD_PAGES = 5;

export async function hiddenThreads(
  rt: Runtime,
): Promise<Record<string, { rows: HiddenThreadRow[]; total: number }>> {
  const per: Array<{ slug: string; rows: ReturnType<typeof workerThreads> }> = [];
  for (const slug of rt.store.slugs()) {
    const rec = rt.store.get(slug);
    if (!rec || rec.agent.archivedAt) continue;
    per.push({ slug, rows: workerThreads(rec.tasks.tasks, HOUSE_ROWS) });
  }
  const ids = per.flatMap((p) => p.rows.rows.map((r) => r.threadId));
  const listed = new Map<string, ListedLite>();
  for (let i = 0; i < ids.length; i += 200) {
    const chunk = ids.slice(i, i + 200);
    for (const t of await rt.sdk.threads.list({
      threadIds: chunk,
      limit: chunk.length,
      includeHidden: true,
    }))
      listed.set(t.id, t);
  }
  const children: ListedLite[] = [];
  if (ids.length)
    for (let offset = 0, pages = 0; pages < CHILD_PAGES; pages++) {
      const page = await rt.sdk.threads.list({
        hasParent: true,
        includeHidden: true,
        archived: false,
        limit: 200,
        offset,
      });
      if (!page.length) break;
      offset += page.length;
      children.push(...page);
    }
  const out: Record<string, { rows: HiddenThreadRow[]; total: number }> = {};
  for (const p of per)
    out[p.slug] = { rows: withSubthreads(p.rows.rows, listed, children), total: p.rows.total };
  return out;
}
