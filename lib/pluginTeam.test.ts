import { expect, test } from "bun:test";
import { pluginTeamLine } from "./permission.ts";
import { expandTilde } from "./probe-sources.ts";

test("P0 v2: the brief line goes to every agent off the plugin team, never to a team member", () => {
  const s = { pluginTeam: "forge, lead", agentsRoot: "/r/agents" };
  const line = pluginTeamLine(s, "movers") ?? "";
  expect(line).toContain("Do not change, commit, release or reload the Agents plugin");
  expect(line).toContain("/r/agents");
  expect(line).toContain("bb agents skills movers add");
  expect(pluginTeamLine(s, "movers", "/access")).toContain("/access/skills/<name>/SKILL.md");
  for (const p of [".claude/", "CLAUDE.md", "AGENTS.md", ".mcp.json"]) expect(line).toContain(p);
  expect(pluginTeamLine(s, "forge")).toBeNull();
  expect(pluginTeamLine(s, "lead")).toBeNull();
  expect(pluginTeamLine({ pluginTeam: "", agentsRoot: "/r" }, "forge")).not.toBeNull();
});

test("0.3.2: thread-agent tells the agent, the team and routine lineage", async () => {
  const { fakeRuntime } = await import("./fakes.ts");
  const { threadAgent } = await import("./threadAgent.ts");
  const { rt, store } = await fakeRuntime({});
  rt.settings.pluginTeam = "s";
  const base = {
    title: "x",
    state: "running",
    revision: 1,
    where: { mode: "scratch" },
    kind: "text",
  };
  store.require("s").tasks.tasks.push(
    { ...base, ref: "t_plain1", threadId: "thr_plain" } as never,
    { ...base, ref: "t_rtn001", threadId: "thr_rtn", fromRoutine: true } as never,
    {
      ...base,
      ref: "t_run001",
      threadId: "thr_run",
      routine: { id: "rt_a", run: "rn_1" },
    } as never,
  );
  expect(threadAgent(rt, "thr_plain")).toEqual({
    agent: "s",
    pluginTeam: true,
    routineOrigin: false,
    routineFolders: [],
    readArchives: [],
    userApproved: false,
    grants: expect.any(Array),
  });
  expect(threadAgent(rt, "thr_rtn")).toEqual({
    agent: "s",
    pluginTeam: true,
    routineOrigin: true,
    routineFolders: [],
    // AGT-211: routine lineage gets the setting telegramArchives, ~ expanded.
    readArchives: [expandTilde("~/tg-archive*/imported/latest.db")],
    userApproved: false,
    grants: expect.any(Array),
  });
  expect(threadAgent(rt, "thr_run").routineOrigin).toBe(true);
  expect(threadAgent(rt, "thr_none")).toEqual({
    agent: null,
    pluginTeam: false,
    routineOrigin: false,
    routineFolders: [],
    readArchives: [],
    userApproved: false,
    grants: expect.any(Array),
  });
  // 0.3.2: routine lineage names the routine agent's bound folders (canonical), plain work none.
  const { mkdtemp, realpath } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const repo = await realpath(await mkdtemp(join(tmpdir(), "team-repo-")));
  const { mkdir } = await import("node:fs/promises");
  await mkdir(join(repo, ".git"));
  store.require("s").agent.bindings = [{ path: repo, note: "" }];
  expect(threadAgent(rt, "thr_rtn").routineFolders).toEqual([repo]);
  expect(threadAgent(rt, "thr_plain").routineFolders).toEqual([]);
  rt.settings.pluginTeam = "";
  expect(threadAgent(rt, "thr_plain").pluginTeam).toBe(false);
});
