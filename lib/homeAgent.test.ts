// The Agents "house" selects no agent (ADR-0033); the sidebar groups agents
// by section; a row's unread mark carries the count.

import { expect, test } from "bun:test";
import { shownAgent, sidebarGroups, unreadMark } from "./homeAgent.ts";

const A = (
  slug: string,
  extra: Partial<{ archived: boolean; sectionId: string | null; order: number }> = {},
) => ({
  slug,
  archived: false,
  sectionId: null as string | null,
  order: 0,
  unread: false,
  lastAt: null as string | null,
  ...extra,
});

const agents = [
  A("architect", { sectionId: "s_work", order: 2 }),
  A("home", { sectionId: "s_family", order: 1 }),
  A("lead", { order: 1 }),
  A("money", { sectionId: "s_work", order: 1 }),
  A("old", { archived: true }),
];
const sections = [{ id: "s_family" }, { id: "s_work" }];

test("the house selects no agent: not Lead, not the first row, not the alphabetically first", () => {
  expect(shownAgent(agents, "")).toBeNull();
  expect(shownAgent([A("only")], "")).toBeNull();
  expect(shownAgent([], "")).toBeNull();
});

test("a slug that names no agent selects none either", () => {
  expect(shownAgent(agents, "gone")).toBeNull();
});

test("a named agent opens, archived ones too", () => {
  expect(shownAgent(agents, "money")?.slug).toBe("money");
  expect(shownAgent(agents, "old")?.slug).toBe("old");
});

test("sidebar groups: sections in their order, then the loose agents; archived left out", () => {
  const groups = sidebarGroups(agents, sections, "manual");
  expect(groups.map((g) => [g.section?.id ?? null, g.agents.map((a) => a.slug)])).toEqual([
    ["s_family", ["home"]],
    ["s_work", ["money", "architect"]],
    [null, ["lead"]],
  ]);
});

test("unread mark: none when all is read, else the count", () => {
  expect(unreadMark({ unreadCount: 0 })).toBeNull();
  expect(unreadMark({ unreadCount: 1 })).toEqual({ count: "1", label: "1 unread" });
  expect(unreadMark({ unreadCount: 7 })).toEqual({ count: "7", label: "7 unread" });
  expect(unreadMark({ unreadCount: 140 })).toEqual({ count: "99+", label: "140 unread" });
});
