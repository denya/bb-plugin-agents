// Shared constants and data hooks for the Agents page.

import { experimental_useRpcQuery as useRpcQuery } from "@get-bb/plugin-sdk/app";
import { useIsCompactViewport } from "@/components/ui/hooks/use-compact-viewport";
import { rpcContract } from "../contract.ts";
import { shownAgent } from "../lib/homeAgent.ts";
import type { AgentSummary } from "../lib/ops.ts";
import { decodeSlug } from "./format.ts";

export const PANEL_ID = "home";
export const TASK_TAB = {
  id: "task",
  context: { kind: "nav-panel" as const, panelId: PANEL_ID },
  availability: "action" as const,
};
export const AGENT_TAB = {
  id: "agent",
  context: { kind: "nav-panel" as const, panelId: PANEL_ID },
  availability: "fixed" as const,
};

export function randomKey(): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return `ck_${Array.from(bytes, (b) => alphabet[b % alphabet.length]).join("")}`;
}

export { errorText } from "../lib/errorText.ts";

/**
 * The agent a subPath shows, the same for the page and the header. The
 * house (no known slug) shows none on any width: the list of agents
 * (ADR-0033).
 */
export function resolveAgent(
  data: { agents: readonly AgentSummary[] } | undefined,
  slug: string,
): AgentSummary | null {
  return shownAgent(data?.agents ?? [], slug);
}

/** The agent the panel at this subPath shows; null on the overview or while loading. */
export function useCurrentAgent(subPath: string): AgentSummary | null {
  const { data } = useAgents();
  return resolveAgent(data, decodeSlug(subPath));
}

// These reads refresh by their contract tags: the server marks them stale in
// Runtime.signal (bb.rpc.experimental_invalidate) wherever the data changes.
// No hook refetches by hand on the "agents" realtime signal: that doubled every
// read, once per mounted hook (B-060: one change made 12 agents.list calls).

export function useAgents() {
  return useRpcQuery({ contract: rpcContract, method: "agents.list", input: null });
}

export function useChat(
  slug: string,
  window: { around?: string; after?: string; keep?: string } = {},
) {
  const latestLimit = useIsCompactViewport() ? 50 : 300;
  return useRpcQuery({
    contract: rpcContract,
    method: "chat.list",
    input: { slug, limit: window.around ? 200 : latestLimit, ...window },
    enabled: slug !== "",
  });
}

export function useTasks(slug: string) {
  return useRpcQuery({
    contract: rpcContract,
    method: "tasks.list",
    input: { slug },
    enabled: slug !== "",
  });
}
