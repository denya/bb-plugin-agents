// Shared constants and data hooks for the Agents page.

import { useRealtime, experimental_useRpcQuery as useRpcQuery } from "@get-bb/plugin-sdk/app";
import { useSyncExternalStore } from "react";
import { rpcContract } from "../contract.ts";
import { homeAgent } from "../lib/homeAgent.ts";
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

/** Phone width: BB folds the sidebar into a drawer below Tailwind's md. */
const COMPACT_QUERY = "(max-width: 767px)";

function subscribeCompact(onChange: () => void): () => void {
  const query = window.matchMedia?.(COMPACT_QUERY);
  query?.addEventListener("change", onChange);
  return () => query?.removeEventListener("change", onChange);
}

const compactNow = () =>
  typeof window !== "undefined" && !!window.matchMedia?.(COMPACT_QUERY).matches;

export function useCompactViewport(): boolean {
  return useSyncExternalStore(subscribeCompact, compactNow, () => false);
}

const LAST_KEY = "agents:last-opened";

/** The agent last opened on this device, or null (storage off or never set). */
export function lastOpenedAgent(): string | null {
  try {
    return localStorage.getItem(LAST_KEY);
  } catch {
    return null;
  }
}

export function rememberOpenedAgent(slug: string): void {
  try {
    if (localStorage.getItem(LAST_KEY) !== slug) localStorage.setItem(LAST_KEY, slug);
  } catch {
    // Storage off: the house falls back to Lead.
  }
}

type AgentsData = NonNullable<ReturnType<typeof useAgents>["data"]>;

/**
 * The agent a subPath shows, the same for the page and the header. With no
 * known slug a phone shows the overview (null); a wider screen, which has the
 * agent list beside it, shows the agent last opened here, else Lead, else the
 * sidebar's first row.
 */
export function resolveAgent(
  data: Pick<AgentsData, "agents" | "sections" | "listOrder"> | undefined,
  slug: string,
  compact: boolean,
): AgentSummary | null {
  const agents = data?.agents ?? [];
  const named = slug ? agents.find((a) => a.slug === slug) : undefined;
  if (named) return named;
  if (compact) return null;
  return homeAgent(agents, {
    lastOpened: lastOpenedAgent(),
    sections: data?.sections ?? [],
    order: data?.listOrder ?? "manual",
  });
}

/** The agent the panel at this subPath shows; null on the overview or while loading. */
export function useCurrentAgent(subPath: string): AgentSummary | null {
  const { data } = useAgents();
  const compact = useCompactViewport();
  return resolveAgent(data, decodeSlug(subPath), compact);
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
