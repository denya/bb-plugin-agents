// Which agent the Agents "house" (the panel with no agent named) opens on a
// wide screen: the one last opened on this device, else Lead, else the first
// row of the sidebar. The sidebar's grouping lives here too, so both agree.

import { type ListOrder, sortAgents } from "./agentOrder.ts";

export interface ListedAgent {
  slug: string;
  archived: boolean;
  sectionId: string | null;
  order: number;
  unread: boolean;
  lastAt: string | null;
}

/** The agent the house falls back to when none was opened yet. */
export const LEAD_SLUG = "lead";

/** Live agents grouped as the sidebar shows them: sections first, then the loose ones. */
export function sidebarGroups<A extends ListedAgent, S extends { id: string }>(
  agents: readonly A[],
  sections: readonly S[],
  order: ListOrder,
): Array<{ section: S | null; agents: A[] }> {
  const known = new Set(sections.map((s) => s.id));
  const live = sortAgents(
    agents.filter((a) => !a.archived),
    order,
  );
  const groups: Array<{ section: S | null; agents: A[] }> = sections.map((s) => ({
    section: s,
    agents: live.filter((a) => a.sectionId === s.id),
  }));
  const loose = live.filter((a) => !a.sectionId || !known.has(a.sectionId));
  if (sections.length === 0 || loose.length > 0) groups.push({ section: null, agents: loose });
  return groups;
}

export function homeAgent<A extends ListedAgent>(
  agents: readonly A[],
  opts: { lastOpened: string | null; sections: readonly { id: string }[]; order: ListOrder },
): A | null {
  const live = (slug: string | null) =>
    slug ? agents.find((a) => a.slug === slug && !a.archived) : undefined;
  return (
    live(opts.lastOpened) ??
    live(LEAD_SLUG) ??
    sidebarGroups(agents, opts.sections, opts.order).flatMap((g) => g.agents)[0] ??
    agents[0] ??
    null
  );
}
