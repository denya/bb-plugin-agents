// AGT-16: where a dragged agent row lands, as pure functions. The UI
// (ui/listDrag.ts) measures the list once when a drag starts: a flat
// sequence of section headers and rows, top to bottom, in pixels from the
// list's top. Every group starts with a header item; a group whose header is
// not shown gives a zero-height one. A folded section is its header alone.
//
// The model: lift the dragged row out (the items below it move up by its
// height h), then open a gap of h at the landing slot (the items from there
// on move down by h). An item counts as above the gap once the dragged row's
// centre passes the item's middle plus h/2 in the lifted-out layout. That
// point does not depend on where the gap is now, so the gap never flickers
// between two slots, and the drag starts on the row's own slot.

export interface DropAt {
  /** The section the agent lands in; null is «Unassigned». */
  sectionId: string | null;
  /** The agent it lands before; null is the end of the section. */
  before: string | null;
}

export interface LayoutItem {
  kind: "header" | "row";
  /** A row's agent slug; a header's section id ("" for Unassigned). */
  key: string;
  sectionId: string | null;
  top: number;
  height: number;
}

export interface Landing extends DropAt {
  /** The gap's place among the items without the dragged row (1…n). */
  slot: number;
  /** The gap's top in list pixels. */
  gapTop: number;
}

function split(items: readonly LayoutItem[], dragged: string) {
  const origin = items.findIndex((i) => i.kind === "row" && i.key === dragged);
  const row = items[origin];
  if (!row) return null;
  const h = row.height;
  const others = items
    .filter((_, i) => i !== origin)
    .map((it, j) => ({ ...it, top: j >= origin ? it.top - h : it.top }));
  return { origin, h, others };
}

/** The landing for the dragged row whose centre is at `centerY`. */
export function landing(
  items: readonly LayoutItem[],
  dragged: string,
  centerY: number,
): Landing | null {
  const s = split(items, dragged);
  if (!s) return null;
  const { h, others } = s;
  let slot = 0;
  while (slot < others.length) {
    const it = others[slot]!;
    if (centerY > it.top + it.height / 2 + h / 2) slot++;
    else break;
  }
  // The gap always follows a header: above the first header is the first
  // section's top.
  if (slot === 0) slot = 1;
  let sectionId: string | null = null;
  for (let j = slot - 1; j >= 0; j--) {
    const it = others[j]!;
    if (it.kind === "header") {
      sectionId = it.sectionId;
      break;
    }
  }
  const next = others[slot];
  const prev = others[slot - 1];
  return {
    sectionId,
    before: next?.kind === "row" ? next.key : null,
    slot,
    gapTop: prev ? prev.top + prev.height : 0,
  };
}

/**
 * How far each item moves (by index in `items`) while the gap is at `slot`:
 * -h for those that fill the dragged row's old place, +h for those that make
 * room at the new one, 0 for the rest and for the dragged row itself.
 */
export function shifts(items: readonly LayoutItem[], dragged: string, slot: number): number[] {
  const s = split(items, dragged);
  if (!s) return items.map(() => 0);
  const { origin, h } = s;
  return items.map((_, i) => {
    if (i === origin) return 0;
    const j = i > origin ? i - 1 : i;
    if (i < origin && j >= slot) return h;
    if (i > origin && j < slot) return -h;
    return 0;
  });
}

export interface Group {
  sectionId: string | null;
  slugs: readonly string[];
}

/** Where the agent is now, in the terms of `DropAt`. */
export function placeOf(groups: readonly Group[], slug: string): DropAt | null {
  for (const g of groups) {
    const i = g.slugs.indexOf(slug);
    if (i >= 0) return { sectionId: g.sectionId, before: g.slugs[i + 1] ?? null };
  }
  return null;
}

/** True when dropping there leaves the agent where it is: no call. */
export function isNoop(groups: readonly Group[], slug: string, at: DropAt): boolean {
  if (at.before === slug) return true;
  const now = placeOf(groups, slug);
  return !!now && now.sectionId === at.sectionId && now.before === at.before;
}

/**
 * One step up or down for the keyboard (Alt+Arrow): past the neighbour in
 * the section; from a section's edge into the next section's near end.
 * Null at the top of the first section or the bottom of the last one.
 */
export function stepTarget(groups: readonly Group[], slug: string, dir: -1 | 1): DropAt | null {
  const gi = groups.findIndex((g) => g.slugs.includes(slug));
  const g = groups[gi];
  if (!g) return null;
  const list = g.slugs.filter((s) => s !== slug);
  const i = g.slugs.indexOf(slug);
  if (dir === -1) {
    if (i > 0) return { sectionId: g.sectionId, before: g.slugs[i - 1]! };
    const prev = groups[gi - 1];
    return prev ? { sectionId: prev.sectionId, before: null } : null;
  }
  if (i < list.length) return { sectionId: g.sectionId, before: list[i + 1] ?? null };
  const next = groups[gi + 1];
  return next ? { sectionId: next.sectionId, before: next.slugs[0] ?? null } : null;
}

/**
 * The groups with one agent moved, for the list to show the new order
 * before the server's answer (same rule as ops.moveAgent: before an unknown
 * agent means the end). A target section with no group gets one at the end;
 * an Unassigned group left empty goes, unless there are no sections.
 */
export function applyMove<A extends { slug: string }, S extends { id: string }>(
  groups: ReadonlyArray<{ section: S | null; agents: readonly A[] }>,
  slug: string,
  at: DropAt,
): Array<{ section: S | null; agents: A[] }> {
  let moving: A | undefined;
  const out = groups.map((g) => ({
    section: g.section,
    agents: g.agents.filter((a) => {
      if (a.slug !== slug) return true;
      moving = a;
      return false;
    }),
  }));
  if (!moving) return out;
  let target = out.find((g) => (g.section?.id ?? null) === at.sectionId);
  if (!target) {
    if (at.sectionId !== null) return groups.map((g) => ({ ...g, agents: [...g.agents] }));
    target = { section: null, agents: [] };
    out.push(target);
  }
  const i = at.before ? target.agents.findIndex((a) => a.slug === at.before) : -1;
  target.agents.splice(i < 0 ? target.agents.length : i, 0, moving);
  // As homeAgent.sidebarGroups: with sections, an empty Unassigned is not shown.
  return out.filter((g) => g.section || g.agents.length > 0 || out.every((x) => !x.section));
}

/** The 1-based place and the count in the agent's section, for announcements. */
export function positionIn(groups: readonly Group[], slug: string): { n: number; of: number } {
  for (const g of groups) {
    const i = g.slugs.indexOf(slug);
    if (i >= 0) return { n: i + 1, of: g.slugs.length };
  }
  return { n: 0, of: 0 };
}

/**
 * Auto-scroll speed in pixels per frame for a pointer at `y` in a scroller
 * spanning `top`…`bottom`: negative near the top edge, positive near the
 * bottom, faster the closer to the edge, 0 elsewhere.
 */
export function edgeSpeed(y: number, top: number, bottom: number, zone = 48, max = 16): number {
  const room = Math.min(zone, (bottom - top) / 3);
  if (room <= 0) return 0;
  if (y < top + room) return -Math.ceil(max * Math.min(1, (top + room - y) / room));
  if (y > bottom - room) return Math.ceil(max * Math.min(1, (y - (bottom - room)) / room));
  return 0;
}
