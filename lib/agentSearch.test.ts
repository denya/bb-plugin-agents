import { expect, test } from "bun:test";
import { isSwitcherKey, rankAgents, type SwitchAgent } from "./agentSearch.ts";

const a = (
  slug: string,
  name: string,
  lastAt: string | null = null,
  archived = false,
): SwitchAgent => ({
  slug,
  name,
  archived,
  lastAt,
  needsYou: 0,
  hasFrontDesk: true,
});
const T = (h: number) => `2026-12-01T${String(h).padStart(2, "0")}:00:00.000Z`;
const AGENTS = [
  a("groceries", "Groceries", T(9)),
  a("go-shop", "Go Shopping", T(11)),
  a("lead", "Lead of Agents", T(12)),
  a("money", "Money", null),
  a("cafe-bar-sell", "Bragi bar", T(8)),
  a("old", "Gone agent", T(13), true),
];
const slugs = (q: string, cur: string | null = null) =>
  rankAgents(AGENTS, q, cur).map((x) => x.slug);

test("empty query: live agents, most recent first, null last, without the one in view", () => {
  expect(slugs("")).toEqual(["lead", "go-shop", "groceries", "cafe-bar-sell", "money"]);
  expect(slugs("  ", "lead")).toEqual(["go-shop", "groceries", "cafe-bar-sell", "money"]);
});

test("tiers: name prefix, word start, substring, slug; ties by recency; archived last", () => {
  // «go»: prefix Go Shopping, Groceries? no; Gone agent prefix but archived → last.
  expect(slugs("go")).toEqual(["go-shop", "old"]);
  // «ag»: word start (Lead of Agents), substring (Bragi), archived last.
  expect(slugs("ag")).toEqual(["lead", "cafe-bar-sell", "old"]);
  // «ar»: substring of «Bragi bar» only.
  expect(slugs("ar")).toEqual(["cafe-bar-sell"]);
  // «sell»: the slug only.
  expect(slugs("sell")).toEqual(["cafe-bar-sell"]);
  // «g»: prefixes by recency (Go Shopping 11, Groceries 9), then word starts, then substrings.
  expect(slugs("g").slice(0, 2)).toEqual(["go-shop", "groceries"]);
  expect(slugs("g").at(-1)).toBe("old");
  expect(slugs("Lead")).toEqual(["lead"]);
  expect(slugs("zzz")).toEqual([]);
});

test("Cmd+K by key position, Mod only, no repeat, no IME", () => {
  const k = (o: Partial<Parameters<typeof isSwitcherKey>[0]>) => ({
    code: "KeyK",
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    repeat: false,
    isComposing: false,
    ...o,
  });
  expect(isSwitcherKey(k({ metaKey: true, key: "л" }), true)).toBe(true); // Russian layout
  expect(isSwitcherKey(k({ ctrlKey: true }), false)).toBe(true);
  expect(isSwitcherKey(k({ ctrlKey: true }), true)).toBe(false);
  expect(isSwitcherKey(k({ metaKey: true, shiftKey: true }), true)).toBe(false);
  expect(isSwitcherKey(k({ metaKey: true, repeat: true }), true)).toBe(false);
  expect(isSwitcherKey(k({ metaKey: true, isComposing: true }), true)).toBe(false);
  expect(isSwitcherKey(k({ metaKey: true, code: "KeyJ" }), true)).toBe(false);
});

// AGT-190: BB's closed mobile sheets below 768 px are not open dialogs.
test("only a dialog that is really open keeps Cmd+K from the panel", async () => {
  const { openForeignModal } = await import("./agentSearch.ts");
  const el = (
    attrs: Record<string, string>,
    ancestors: string[] = [],
    rects = 1,
  ): Parameters<typeof openForeignModal>[0] => ({
    getAttribute: (n) => attrs[n] ?? null,
    closest: (sel) => (ancestors.some((a) => sel.includes(a)) ? {} : null),
    getClientRects: () => ({ length: rects }),
  });
  const open = { role: "dialog", "aria-modal": "true", "data-state": "open" };
  expect(openForeignModal(el(open))).toBe(true);
  expect(
    openForeignModal(el(open), { visibility: "visible", display: "block", opacity: "1" }),
  ).toBe(true);
  // BB's closed mobile sheet: data-state closed inside an aria-hidden wrapper.
  expect(openForeignModal(el({ ...open, "data-state": "closed" }, ['aria-hidden="true"']))).toBe(
    false,
  );
  expect(openForeignModal(el({ ...open, "data-state": "closed" }))).toBe(false);
  expect(openForeignModal(el(open, ['aria-hidden="true"']))).toBe(false);
  expect(openForeignModal(el(open, ["[inert]"]))).toBe(false);
  expect(openForeignModal(el(open, ["[hidden]"]))).toBe(false);
  expect(openForeignModal(el({ ...open, "aria-hidden": "true" }))).toBe(false);
  expect(openForeignModal(el(open, [], 0))).toBe(false);
  expect(openForeignModal(el(open), { visibility: "hidden" })).toBe(false);
  expect(openForeignModal(el(open), { display: "none" })).toBe(false);
  expect(openForeignModal(el(open), { opacity: "0" })).toBe(false);
  // Our own panel's dialog never counts.
  expect(openForeignModal(el(open, ["data-agents-panel"]))).toBe(false);
});
