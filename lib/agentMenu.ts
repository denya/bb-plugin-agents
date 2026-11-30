// The thread menu's "Agent" entry: present for every thread whose row has
// loaded; greyed with a short reason when the thread cannot be bound, so it
// never disappears without a word.

export interface AgentMenuRow {
  agent: { name: string } | null;
  blocked: string | null;
}

export type AgentMenuEntry =
  | { kind: "pick"; detail: string }
  | { kind: "disabled"; detail: string };

/** null only while the row has not loaded. */
export function agentMenuEntry(row: AgentMenuRow | undefined): AgentMenuEntry | null {
  if (!row) return null;
  if (row.blocked)
    return {
      kind: "disabled",
      detail: row.agent ? `${row.agent.name} · ${row.blocked}` : row.blocked,
    };
  return { kind: "pick", detail: row.agent?.name ?? "None" };
}
