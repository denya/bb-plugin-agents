import { expect, test } from "bun:test";
import { pluginTeamLine } from "./permission.ts";

test("P0 v2: the brief line goes to every agent off the plugin team, never to a team member", () => {
  const s = { pluginTeam: "forge, lead", agentsRoot: "/r/agents" };
  const line = pluginTeamLine(s, "movers") ?? "";
  expect(line).toContain("Do not change, commit, release or reload the Agents plugin");
  expect(line).toContain("/r/agents");
  for (const p of [".claude/", "CLAUDE.md", "AGENTS.md", ".mcp.json"]) expect(line).toContain(p);
  expect(pluginTeamLine(s, "forge")).toBeNull();
  expect(pluginTeamLine(s, "lead")).toBeNull();
  expect(pluginTeamLine({ pluginTeam: "", agentsRoot: "/r" }, "forge")).not.toBeNull();
});
