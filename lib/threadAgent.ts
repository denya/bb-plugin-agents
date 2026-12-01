// For the protect-plugin hook (scripts/protect-plugin.ts, 0.3.2): whose BB thread
// this is, whether that agent is on the plugin team, and whether the work in it is
// routine lineage (a routine run, work it started, or a front desk turn that wakes
// on one). Stored fields only; the hook asks on every guarded call, never caches.

import { routineLineage, routineOrigin } from "./exchange.ts";
import type { Runtime } from "./runtime.ts";

export type ThreadAgent = { agent: string | null; pluginTeam: boolean; routineOrigin: boolean };

export function threadAgent(rt: Runtime, threadId: string): ThreadAgent {
  const id = threadId.trim();
  let agent: string | null = rt.roles.get(id)?.slug ?? null;
  let routine = false;
  let frontDesk = false;
  for (const s of rt.store.slugs()) {
    const r = rt.store.get(s);
    if (!r) continue;
    const task = r.tasks.tasks.find((t) => t.threadId === id);
    if (task) {
      agent ??= s;
      if (agent === s) routine = routineOrigin(task);
      break;
    }
    if (r.agent.frontDesk.threadId === id) {
      agent ??= s;
      frontDesk = agent === s;
      break;
    }
  }
  if (frontDesk && agent) routine = routineLineage(rt, agent);
  const team = rt.settings.pluginTeam
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);
  return { agent, pluginTeam: agent !== null && team.includes(agent), routineOrigin: routine };
}
