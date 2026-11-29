// State shared by the Agents page and the Agent tab (spec v3 7.1, G 15):
// both are components of one bundle, so a module-level store is enough.

import { useSyncExternalStore } from "react";

export type PanelPart = "files" | "starred" | "memory" | "routines" | "settings";

interface State {
  parts: ReadonlyMap<string, PanelPart>;
  /** A request to scroll the chat to an entry; `n` makes repeats distinct. */
  scroll: { slug: string; anchor: string; n: number } | null;
  /** The chat was opened from a Starred card: it offers the way back. */
  back: { slug: string; key: string } | null;
  /** The Starred card to expand and show, asked for from the chat. */
  focus: { slug: string; key: string; n: number } | null;
}

let state: State = { parts: new Map(), scroll: null, back: null, focus: null };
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

/** Jump from a Starred card to its message and remember the way back. */
export function jumpFromStar(slug: string, key: string, anchor: string): void {
  emit({
    ...state,
    back: { slug, key },
    scroll: { slug, anchor, n: (state.scroll?.n ?? 0) + 1 },
  });
}

export function clearBack(): void {
  if (state.back) emit({ ...state, back: null });
}

export function useBack(slug: string) {
  const b = useSyncExternalStore(subscribe, () => state.back);
  return b && b.slug === slug ? b : null;
}

/** Show a star in the Starred part: switch to it and expand the card. */
export function focusStar(slug: string, key: string): void {
  const parts = new Map(state.parts);
  parts.set(slug, "starred");
  emit({ ...state, parts, back: null, focus: { slug, key, n: (state.focus?.n ?? 0) + 1 } });
}

export function useStarFocus(slug: string) {
  const f = useSyncExternalStore(subscribe, () => state.focus);
  return f && f.slug === slug ? f : null;
}

/** A phone-width window, where the side panel covers the chat. */
export function isNarrow(): boolean {
  return typeof window !== "undefined" && window.matchMedia("(max-width: 767px)").matches;
}
