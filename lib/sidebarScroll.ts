// Pure helpers for keeping the selected agent visible and highlighted in the sidebar (AGT-452).

export const SIDEBAR_REVEAL_MARGIN_PX = 8;

export interface RevealInput {
  containerTop: number;
  containerHeight: number;
  containerScrollTop: number;
  containerScrollHeight: number;
  itemTop: number;
  itemBottom: number;
  marginPx?: number;
}

/**
 * Compute the scrollTop needed to show the selected agent row, or null when it is
 * already fully visible inside the scroll container (preserving the user's scroll position).
 */
export function computeRevealScrollTop({
  containerTop,
  containerHeight,
  containerScrollTop,
  containerScrollHeight,
  itemTop,
  itemBottom,
  marginPx = SIDEBAR_REVEAL_MARGIN_PX,
}: RevealInput): number | null {
  if (containerHeight <= 0 || containerScrollHeight <= containerHeight) return null;
  const itemHeight = itemBottom - itemTop;
  const margin = Math.min(marginPx, Math.max(0, (containerHeight - itemHeight) / 2));
  const visibleTop = containerTop + margin;
  const visibleBottom = containerTop + containerHeight - margin;
  if (itemTop >= visibleTop && itemBottom <= visibleBottom) return null;
  const raw = containerScrollTop + (itemTop - containerTop) - (containerHeight - itemHeight) / 2;
  const maxScroll = Math.max(0, containerScrollHeight - containerHeight);
  return Math.round(Math.min(maxScroll, Math.max(0, raw)));
}

/**
 * Auto-expand a collapsed section when the currently open agent is inside it,
 * unless the user just manually folded that same section+agent until the next
 * sidebar open or agent switch.
 */
export function isSectionAutoExpanded({
  sectionId,
  collapsed,
  memberSlugs,
  currentSlug,
  manuallyFoldedKey,
}: {
  sectionId: string;
  collapsed: boolean;
  memberSlugs: readonly string[];
  currentSlug: string;
  manuallyFoldedKey: string | null;
}): boolean {
  if (!collapsed || !currentSlug) return false;
  if (!memberSlugs.includes(currentSlug)) return false;
  return manuallyFoldedKey !== `${sectionId}:${currentSlug}`;
}

export interface PanelAttributesLike {
  getAttribute(name: string): string | null;
}

/**
 * Mobile SidebarMobilePanel keeps its DOM mounted while closed, toggling
 * `data-state="open"|"closed"` and `data-sidebar-state="expanded"|"collapsed"`.
 */
export function isPanelOpenState(panel: PanelAttributesLike | null): boolean {
  if (!panel) return true;
  const dataState = panel.getAttribute("data-state");
  if (dataState !== null) return dataState === "open";
  const sidebarState = panel.getAttribute("data-sidebar-state");
  if (sidebarState !== null) return sidebarState === "expanded";
  return true;
}

/** Locate BB's sidebar scroll container (`[data-sidebar="content"]` or scrollable parent). */
export function findSidebarScrollContainer(nav: HTMLElement | null): HTMLElement | null {
  if (!nav) return null;
  const marked = nav.closest<HTMLElement>('[data-sidebar="content"]');
  if (marked) return marked;
  for (let p = nav.parentElement; p; p = p.parentElement) {
    const oy = getComputedStyle(p).overflowY;
    if (oy === "auto" || oy === "scroll") return p;
  }
  return null;
}
