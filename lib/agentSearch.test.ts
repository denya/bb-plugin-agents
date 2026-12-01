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
  a("outings", "Outings", T(11)),
  a("lead", "Plugin Lead", T(12)),
  a("money", "Money", null),
  a("cafe-sale", "Cafe bar", T(8)),
  a("old", "Gone agent", T(13), true),
];
const slugs = (q: string, cur: string | null = null) =>
  rankAgents(AGENTS, q, cur).map((x) => x.slug);

test("empty query: live agents, most recent first, null last, without the one in view", () => {
  expect(slugs("")).toEqual(["lead", "outings", "groceries", "cafe-sale", "money"]);
  expect(slugs("  ", "lead")).toEqual(["outings", "groceries", "cafe-sale", "money"]);
});

test("tiers: name prefix, word start, substring, slug; ties by recency; archived last", () => {
  // «go»: prefix Outings, Groceries? no; Gone agent prefix but archived → last.
  expect(slugs("go")).toEqual(["outings", "old"]);
  // «ag»: word start (Plugin Lead), substring (Cafe), archived last.
  expect(slugs("ag")).toEqual(["lead", "cafe-sale", "old"]);
  // «ar»: substring of «Cafe bar» only.
  expect(slugs("ar")).toEqual(["cafe-sale"]);
  // «sell»: the slug only.
  expect(slugs("sell")).toEqual(["cafe-sale"]);
  // «g»: prefixes by recency (Outings 11, Groceries 9), then word starts, then substrings.
  expect(slugs("g").slice(0, 2)).toEqual(["outings", "groceries"]);
  expect(slugs("g").at(-1)).toBe("old");
  expect(slugs("CEO")).toEqual(["lead"]);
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
