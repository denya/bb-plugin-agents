// AGT-16: the landing of a dragged agent row, its gap, the keyboard steps
// and the optimistic order (lib/reorder.ts).

import { expect, test } from "bun:test";
import {
  applyMove,
  edgeSpeed,
  type Group,
  isNoop,
  type LayoutItem,
  landing,
  placeOf,
  positionIn,
  shifts,
  stepTarget,
} from "./reorder.ts";

const H = 56; // a row
const HEAD = 28; // a section header
const GAP = 10; // between sections

/** Lay out groups as the sidebar does: header, then rows, then a gap. */
function layout(
  groups: Array<{ id: string | null; slugs: string[]; header?: boolean; folded?: boolean }>,
): LayoutItem[] {
  const out: LayoutItem[] = [];
  let y = 0;
  for (const [gi, g] of groups.entries()) {
    if (gi > 0) y += GAP;
    const hh = g.header === false ? 0 : HEAD;
    out.push({ kind: "header", key: g.id ?? "", sectionId: g.id, top: y, height: hh });
    y += hh;
    if (g.folded) continue;
    for (const s of g.slugs) {
      out.push({ kind: "row", key: s, sectionId: g.id, top: y, height: H });
      y += H;
    }
  }
  return out;
}

const one = layout([{ id: null, slugs: ["a", "b", "c", "d"], header: false }]);
const two = layout([
  { id: "s1", slugs: ["a", "b"] },
  { id: "s2", slugs: ["c", "d"] },
]);
const center = (items: LayoutItem[], slug: string) => {
  const r = items.find((i) => i.key === slug)!;
  return r.top + r.height / 2;
};

test("a drag that has not moved lands on the row's own slot", () => {
  for (const slug of ["a", "b", "c", "d"]) {
    const at = landing(one, slug, center(one, slug))!;
    expect(isNoop([{ sectionId: null, slugs: ["a", "b", "c", "d"] }], slug, at)).toBe(true);
  }
  expect(landing(two, "c", center(two, "c"))).toMatchObject({ sectionId: "s2", before: "d" });
  expect(landing(two, "b", center(two, "b"))).toMatchObject({ sectionId: "s1", before: null });
});

test("moving half a row past a neighbour swaps with it, not before", () => {
  const start = center(one, "a");
  expect(landing(one, "a", start + H / 2 - 1)?.before).toBe("b");
  expect(landing(one, "a", start + H / 2 + 1)?.before).toBe("c");
  expect(landing(one, "a", start + 3 * H)?.before).toBe(null);
  const d = center(one, "d");
  expect(landing(one, "d", d - H / 2 + 1)?.before).toBe(null);
  expect(landing(one, "d", d - H / 2 - 1)?.before).toBe("c");
  expect(landing(one, "d", -500)?.before).toBe("a");
});

test("dragging across a header moves the agent into that section", () => {
  // b from s1 down past s2's header: the top of s2, before c.
  const b = center(two, "b");
  // Past the gap and half the header.
  expect(landing(two, "b", b + GAP + HEAD / 2 - 1)).toMatchObject({
    sectionId: "s1",
    before: null,
  });
  expect(landing(two, "b", b + GAP + HEAD / 2 + 1)).toMatchObject({ sectionId: "s2", before: "c" });
  expect(landing(two, "b", 10_000)).toMatchObject({ sectionId: "s2", before: null });
  // c up past its own header: the end of s1.
  const c = center(two, "c");
  expect(landing(two, "c", c - HEAD)).toMatchObject({ sectionId: "s1", before: null });
  expect(landing(two, "c", -10)).toMatchObject({ sectionId: "s1", before: "a" });
});

test("a folded or empty section takes the agent at its end", () => {
  const items = layout([
    { id: "s1", slugs: ["a", "b"] },
    { id: "s2", slugs: ["x"], folded: true },
    { id: "s3", slugs: [] },
  ]);
  const s2 = items.find((i) => i.key === "s2")!;
  const a = center(items, "a");
  // With a lifted out, s2's header sits H higher: past its middle + h/2.
  const y = s2.top - H + HEAD / 2 + H / 2 + 1;
  expect(landing(items, "a", y)).toMatchObject({ sectionId: "s2", before: null });
  expect(landing(items, "a", 10_000)).toMatchObject({ sectionId: "s3", before: null });
  expect(landing(items, "a", a)).toMatchObject({ sectionId: "s1", before: "b" });
});

test("the gap sits where the row will land; the items in between make room", () => {
  // a to the end: b, c and d move up one row; the gap is under d.
  const l = landing(one, "a", 10_000)!;
  expect(l.gapTop).toBe(3 * H);
  expect(shifts(one, "a", l.slot)).toEqual([0, 0, -H, -H, -H]);
  // d to the top: a, b and c move down; the gap is the first row.
  const t = landing(one, "d", -10)!;
  expect(t.gapTop).toBe(0);
  expect(shifts(one, "d", t.slot)).toEqual([0, H, H, H, 0]);
  // Unmoved: nothing shifts, the gap is the row's own place.
  const u = landing(one, "b", center(one, "b"))!;
  expect(u.gapTop).toBe(H);
  expect(shifts(one, "b", u.slot)).toEqual([0, 0, 0, 0, 0]);
  // Across sections the header between moves too.
  const x = landing(two, "b", 10_000)!;
  expect(shifts(two, "b", x.slot)).toEqual([0, 0, 0, -H, -H, -H]);
});

test("an unknown dragged row has no landing", () => {
  expect(landing(one, "zz", 0)).toBeNull();
  expect(shifts(one, "zz", 1)).toEqual([0, 0, 0, 0, 0]);
});

const groups: Group[] = [
  { sectionId: "s1", slugs: ["a", "b", "c"] },
  { sectionId: null, slugs: ["d"] },
];

test("dropping on its own place or before itself is no move", () => {
  expect(isNoop(groups, "b", { sectionId: "s1", before: "c" })).toBe(true);
  expect(isNoop(groups, "c", { sectionId: "s1", before: null })).toBe(true);
  expect(isNoop(groups, "b", { sectionId: "s1", before: "b" })).toBe(true);
  expect(isNoop(groups, "b", { sectionId: "s1", before: "a" })).toBe(false);
  expect(isNoop(groups, "c", { sectionId: null, before: null })).toBe(false);
  expect(placeOf(groups, "d")).toEqual({ sectionId: null, before: null });
});

test("keyboard steps pass one neighbour and cross into the next section", () => {
  expect(stepTarget(groups, "b", -1)).toEqual({ sectionId: "s1", before: "a" });
  expect(stepTarget(groups, "a", 1)).toEqual({ sectionId: "s1", before: "c" });
  expect(stepTarget(groups, "b", 1)).toEqual({ sectionId: "s1", before: null });
  expect(stepTarget(groups, "c", 1)).toEqual({ sectionId: null, before: "d" });
  expect(stepTarget(groups, "d", -1)).toEqual({ sectionId: "s1", before: null });
  expect(stepTarget(groups, "a", -1)).toBeNull();
  expect(stepTarget(groups, "d", 1)).toBeNull();
  expect(stepTarget([...groups, { sectionId: "s3", slugs: [] }], "d", 1)).toEqual({
    sectionId: "s3",
    before: null,
  });
});

test("the optimistic order matches the server's move rule", () => {
  const s1 = { id: "s1" };
  const g = [
    { section: s1, agents: [{ slug: "a" }, { slug: "b" }, { slug: "c" }] },
    { section: null, agents: [{ slug: "d" }] },
  ];
  const names = (x: ReturnType<typeof applyMove<{ slug: string }, { id: string }>>) =>
    x.map((y) => y.agents.map((a) => a.slug).join(""));
  expect(names(applyMove(g, "c", { sectionId: "s1", before: "a" }))).toEqual(["cab", "d"]);
  expect(names(applyMove(g, "a", { sectionId: null, before: "d" }))).toEqual(["bc", "ad"]);
  expect(names(applyMove(g, "d", { sectionId: "s1", before: "zz" }))).toEqual(["abcd"]);
  // The input is left as it was.
  expect(names(g)).toEqual(["abc", "d"]);
  // No Unassigned group yet: one is added.
  expect(names(applyMove([g[0]!], "a", { sectionId: null, before: null }))).toEqual(["bc", "a"]);
  // The last unassigned agent leaves: no empty Unassigned header.
  expect(names(applyMove(g, "d", { sectionId: "s1", before: null }))).toEqual(["abcd"]);
  // Without sections the one group stays, even empty.
  const flat = [{ section: null, agents: [{ slug: "a" }] }];
  expect(applyMove(flat, "a", { sectionId: null, before: null }).length).toBe(1);
  // An unknown section changes nothing.
  expect(names(applyMove(g, "a", { sectionId: "nope", before: null }))).toEqual(["abc", "d"]);
});

test("the announced position counts within the section", () => {
  expect(positionIn(groups, "b")).toEqual({ n: 2, of: 3 });
  expect(positionIn(groups, "d")).toEqual({ n: 1, of: 1 });
});

test("auto-scroll runs only near the edges, faster closer to them", () => {
  expect(edgeSpeed(300, 0, 600)).toBe(0);
  expect(edgeSpeed(0, 0, 600)).toBe(-16);
  expect(edgeSpeed(600, 0, 600)).toBe(16);
  expect(edgeSpeed(40, 0, 600)).toBeLessThan(0);
  expect(edgeSpeed(40, 0, 600)).toBeGreaterThan(-16);
  expect(edgeSpeed(700, 0, 600)).toBe(16);
  expect(edgeSpeed(50, 50, 50)).toBe(0);
});
