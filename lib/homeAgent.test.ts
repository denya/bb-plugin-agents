// The Agents "house": opens the agent last opened here, else Lead, else the
// sidebar's first row, never the alphabetically first slug.

import { expect, test } from "bun:test";
import { homeAgent, sidebarGroups } from "./homeAgent.ts";

const A = (slug: string, extra: Partial<Parameters<typeof homeAgent>[0][number]> = {}) => ({
  slug,
  archived: false,
  sectionId: null as string | null,
  order: 0,
  unread: false,
  lastAt: null as string | null,
  ...extra,
});

// Alphabetical order puts "architect" first; the sidebar does not.
const agents = [
  A("architect", { sectionId: "s_work", order: 2 }),
  A("home", { sectionId: "s_family", order: 1 }),
  A("lead", { order: 1 }),
  A("money", { sectionId: "s_work", order: 1 }),
  A("old", { archived: true }),
];
const sections = [{ id: "s_family" }, { id: "s_work" }];
const opts = (lastOpened: string | null) => ({ lastOpened, sections, order: "manual" as const });

test("opens the agent last opened", () => {
  expect(homeAgent(agents, opts("money"))?.slug).toBe("money");
});

test("falls back to Lead when nothing, a deleted or an archived agent was last opened", () => {
  expect(homeAgent(agents, opts(null))?.slug).toBe("lead");
  expect(homeAgent(agents, opts("gone"))?.slug).toBe("lead");
  expect(homeAgent(agents, opts("old"))?.slug).toBe("lead");
});

test("with no Lead, the sidebar's first row, not the alphabetically first", () => {
  const noLead = agents.filter((a) => a.slug !== "lead");
  expect(homeAgent(noLead, opts(null))?.slug).toBe("home");
  expect(homeAgent(noLead, { lastOpened: null, sections: [], order: "manual" })?.slug).toBe("home");
});

test("an archived Lead is skipped; only archived agents leave the first one", () => {
  const archivedLead = agents.map((a) => (a.slug === "lead" ? { ...a, archived: true } : a));
  expect(homeAgent(archivedLead, opts(null))?.slug).toBe("home");
  expect(homeAgent([A("x", { archived: true })], opts(null))?.slug).toBe("x");
  expect(homeAgent([], opts(null))).toBeNull();
});

test("sidebar groups: sections in their order, then the loose agents; archived left out", () => {
  const groups = sidebarGroups(agents, sections, "manual");
  expect(groups.map((g) => [g.section?.id ?? null, g.agents.map((a) => a.slug)])).toEqual([
    ["s_family", ["home"]],
    ["s_work", ["money", "architect"]],
    [null, ["lead"]],
  ]);
});
