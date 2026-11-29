// The agent mark on a sidebar thread row (spec v3 19.3).
// bb draws plugin row marks on a metadata line under the title and grows the
// row to two lines for it; no plugin slot sits on the title line. So the mark
// is opt-in (`showAgentInSidebar`, off by default) and, when on, takes the
// least room: one glyph, the full name in the tooltip.

export interface RowMarkAgent {
  name: string;
  emoji: string | null;
}

export interface RowMark {
  /** The agent's emoji, else its initials. */
  glyph: string;
  /** Tooltip and accessible label. */
  label: string;
}

/** What the row shows for a thread's agent, or null for nothing. */
export function rowMark(
  agent: RowMarkAgent | null | undefined,
  enabled: boolean,
  initialsOf: (name: string) => string,
): RowMark | null {
  if (!enabled || !agent) return null;
  const glyph = agent.emoji?.trim() || initialsOf(agent.name) || "?";
  return { glyph, label: `Agent: ${agent.name}` };
}
