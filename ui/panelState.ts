// State shared by the Agents page and the Agent tab (spec v3 7.1, G 15):
// both are components of one bundle, so a module-level store is enough.

import { useSyncExternalStore } from "react";

export type PanelPart = "files" | "starred" | "memory" | "settings";

interface State {
  parts: ReadonlyMap<string, PanelPart>;
  /** A request to scroll the chat to an entry; `n` makes repeats distinct. */
  scroll: { slug: string; anchor: string; n: number } | null;
}

let state: State = { parts: new Map(), scroll: null };
const listeners = new Set<() => void>();
const emit = (next: State) => {
  state = next;
  for (const l of listeners) l();
};
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

export function setPanelPart(slug: string, part: PanelPart): void {
  const parts = new Map(state.parts);
  parts.set(slug, part);
  emit({ ...state, parts });
}

export function usePanelPart(slug: string): PanelPart {
  return useSyncExternalStore(subscribe, () => state.parts.get(slug) ?? "memory");
}

export function requestScroll(slug: string, anchor: string): void {
  emit({ ...state, scroll: { slug, anchor, n: (state.scroll?.n ?? 0) + 1 } });
}

export function useScrollRequest(slug: string) {
  const s = useSyncExternalStore(subscribe, () => state.scroll);
  return s && s.slug === slug ? s : null;
}
