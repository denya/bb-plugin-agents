// Shared constants and data hooks for the Agents page.

import { useRealtime, experimental_useRpcQuery as useRpcQuery } from "@get-bb/plugin-sdk/app";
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

export function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

const forSlug = (slug: string) => (payload: unknown) =>
  (payload as { slug?: string } | null)?.slug === slug;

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

export function useAgents() {
  const q = useRpcQuery({ contract: rpcContract, method: "agents.list", input: null });
  useRealtime("agents", () => void q.refetch());
  return q;
}

export function useChat(slug: string, window: { around?: string; after?: string } = {}) {
  const q = useRpcQuery({
    contract: rpcContract,
    method: "chat.list",
    input: { slug, limit: window.around ? 200 : 300, ...window },
    enabled: slug !== "",
  });
  const mine = forSlug(slug);
  useRealtime("agents", (payload) => {
    if (mine(payload)) void q.refetch();
  });
  return q;
}

export function useTasks(slug: string) {
  const q = useRpcQuery({
    contract: rpcContract,
    method: "tasks.list",
    input: { slug },
    enabled: slug !== "",
  });
  const mine = forSlug(slug);
  useRealtime("agents", (payload) => {
    if (mine(payload)) void q.refetch();
  });
  return q;
}
