// State shared by the Agents page and the Agent tab:
// both are components of one bundle, so a module-level store is enough.

import { useSyncExternalStore } from "react";
import { DEFAULT_PART, type PanelPart, topTabOf } from "../lib/agentNav.ts";

export type { PanelPart };

interface State {
  parts: ReadonlyMap<string, PanelPart>;
  /** The Settings sub-tab each agent showed last (General, Memory, Skills, Threads). */
  lastSettings: ReadonlyMap<string, PanelPart>;
  /** A request to scroll the chat to an entry; `n` makes repeats distinct. */
  scroll: { slug: string; anchor: string; n: number } | null;
  /** The chat was opened from a Starred card: it offers the way back. */
  back: { slug: string; key: string } | null;
  /** The Starred card to expand and show, asked for from the chat. */
  focus: { slug: string; key: string; n: number } | null;
}

let state: State = {
  parts: new Map(),
  lastSettings: new Map(),
  scroll: null,
  back: null,
  focus: null,
};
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
  const lastSettings =
    topTabOf(part) === "settings"
      ? new Map(state.lastSettings).set(slug, part)
      : state.lastSettings;
  emit({ ...state, parts, lastSettings });
}

export function usePanelPart(slug: string): PanelPart {
  return useSyncExternalStore(subscribe, () => state.parts.get(slug) ?? DEFAULT_PART);
}

/** The Settings sub-tab to reopen for this agent; General at first. */
export function useLastSettingsPart(slug: string): PanelPart {
  return useSyncExternalStore(subscribe, () => state.lastSettings.get(slug) ?? "settings");
}

/** In place of an entry's id: the end of the chat, past the «N new» line. */
export const NEWEST = "newest";

export function requestScroll(slug: string, anchor: string): void {
  emit({ ...state, scroll: { slug, anchor, n: (state.scroll?.n ?? 0) + 1 } });
}

/** The chat has taken the request: opening that chat again must not repeat the jump. */
export function clearScroll(n: number): void {
  if (state.scroll?.n === n) emit({ ...state, scroll: null });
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

// ----- the background-work panel beside the chat --------------------------------
// One flag for all agents, like a messenger's info pane. A wide window
// remembers it; on a phone the panel is a sheet and always starts closed.

const BG_KEY = "agents:background-open";
let bgOpen = (() => {
  try {
    return !isNarrow() && localStorage.getItem(BG_KEY) === "1";
  } catch {
    return false;
  }
})();
const bgListeners = new Set<() => void>();
const bgSubscribe = (l: () => void) => {
  bgListeners.add(l);
  return () => bgListeners.delete(l);
};

export function setBackgroundOpen(open: boolean): void {
  if (open === bgOpen) return;
  bgOpen = open;
  if (!isNarrow()) {
    try {
      localStorage.setItem(BG_KEY, open ? "1" : "0");
    } catch {
      // Storage off: the choice lasts for this window only.
    }
  }
  for (const l of bgListeners) l();
}

export function toggleBackground(): void {
  setBackgroundOpen(!bgOpen);
}

export function useBackgroundOpen(): boolean {
  return useSyncExternalStore(
    bgSubscribe,
    () => bgOpen,
    () => false,
  );
}

// ----- the overview's list of work ----------------------------------------------
// AGT-627: folded until the user opens it; the choice stays, on a phone too.

const WORK_KEY = "agents:work-open";
let workOpen = (() => {
  try {
    return localStorage.getItem(WORK_KEY) === "1";
  } catch {
    return false;
  }
})();
const workListeners = new Set<() => void>();
const workSubscribe = (l: () => void) => {
  workListeners.add(l);
  return () => workListeners.delete(l);
};

export function toggleWork(): void {
  workOpen = !workOpen;
  try {
    localStorage.setItem(WORK_KEY, workOpen ? "1" : "0");
  } catch {
    // Storage off: the choice lasts for this window only.
  }
  for (const l of workListeners) l();
}

export function useWorkOpen(): boolean {
  return useSyncExternalStore(
    workSubscribe,
    () => workOpen,
    () => false,
  );
}

/** A phone-width window, where the side panel covers the chat. */
export function isNarrow(): boolean {
  return typeof window !== "undefined" && window.matchMedia("(max-width: 767px)").matches;
}
