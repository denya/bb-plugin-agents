// The sidebar History: the newest work threads of all live agents that BB
// keeps out of its thread list, flat and newest first. One BB list call per
// 200 candidates; read only while the History disclosure is open.

import type { Runtime } from "./runtime.ts";
import {
  HISTORY_ROWS,
  type HistoryRow,
  historyCandidates,
  historyRows,
  type ListedLite,
} from "./workerThreads.ts";

export async function hiddenThreads(rt: Runtime): Promise<{ rows: HistoryRow[]; more: boolean }> {
  const agents = [];
  for (const slug of rt.store.slugs()) {
    const rec = rt.store.get(slug);
    if (!rec || rec.agent.archivedAt) continue;
    agents.push({ slug, name: rec.agent.name, tasks: rec.tasks.tasks });
  }
  const candidates = historyCandidates(agents);
  const ids = candidates.map((c) => c.threadId);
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
  const rows = historyRows(candidates, listed, HISTORY_ROWS + 1);
  return { rows: rows.slice(0, HISTORY_ROWS), more: rows.length > HISTORY_ROWS };
}
