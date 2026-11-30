// The Agents "house" (the panel with no agent named) selects no agent: it
// shows the list of agents on every width (ADR-0033). The sidebar's grouping
// lives here too, so the sidebar and the house list agree.

import { type ListOrder, sortAgents } from "./agentOrder.ts";

export interface ListedAgent {
  slug: string;
  archived: boolean;
  sectionId: string | null;
  order: number;
  unread: boolean;
  lastAt: string | null;
}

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

/**
 * The agent a subPath's slug names, or null: the house (no slug, or one that
 * names no agent) selects none, on a phone and on a wide screen alike.
 */
export function shownAgent<A extends { slug: string }>(
  agents: readonly A[],
  slug: string,
): A | null {
  if (!slug) return null;
  return agents.find((a) => a.slug === slug) ?? null;
}

/** The unread mark of a row: BB's blue dot and the count; null when all is read. */
export function unreadMark(agent: {
  unreadCount: number;
}): { count: string; label: string } | null {
  const n = agent.unreadCount;
  if (n <= 0) return null;
  return { count: n > 99 ? "99+" : String(n), label: `${n} unread` };
}
