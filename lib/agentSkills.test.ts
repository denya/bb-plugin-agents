// Per-agent skills: references checked on add, a block only for the agent's own
// workers, a short list in its front desk's seed, nothing for other agents.

import { expect, test } from "bun:test";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineCli } from "@get-bb/plugin-sdk";
import {
  MAX_AGENT_SKILLS,
  parseFrontmatter,
  readSkillRef,
  refreshSkillRefs,
  skillsBlock,
  withoutSkill,
  withSkill,
} from "./agentSkills.ts";
import { moreCommands, refuseFromAgentWork } from "./cliMore.ts";
import { fakeRuntime, startTurn } from "./fakes.ts";
import { addAgentSkill, refreshAllSkills, removeAgentSkill } from "./ops.ts";
import { newAgentJson } from "./store.ts";
import type { AgentSkill } from "./types.ts";

const NOW = "2026-11-30T00:00:00.000Z";

async function skillDir(name: string, frontmatter: string, parent?: string): Promise<string> {
  const base = parent ?? (await mkdtemp(join(tmpdir(), "agent-skill-")));
  const dir = join(base, name);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "SKILL.md"), `---\n${frontmatter}\n---\n\n# Body\n`);
  return dir;
}

const cfgFor = (rt: Awaited<ReturnType<typeof fakeRuntime>>["rt"], threadId: string) =>
  rt.configure({
    thread: { id: threadId },
    pluginMetadata: {},
    origin: { kind: null, pluginId: null },
  } as unknown as Parameters<typeof rt.configure>[0]);

test("frontmatter: plain, quoted and folded descriptions", () => {
  expect(parseFrontmatter("---\nname: a-b\ndescription: Does X.\n---\n")).toEqual({
    name: "a-b",
    description: "Does X.",
  });
  expect(parseFrontmatter("---\nname: 'a'\ndescription: \"Q\"\n---")?.description).toBe("Q");
  expect(
    parseFrontmatter("---\nname: a\ndescription: >\n  One\n  two.\nother: 1\n---")?.description,
  ).toBe("One two.");
  expect(parseFrontmatter("---\nname: a\n---")).toBeNull();
  expect(parseFrontmatter("no frontmatter")).toBeNull();
});

test("readSkillRef: accepts a folder or its SKILL.md, refuses the bad ones", async () => {
  const dir = await skillDir("crm", "name: crm-sync\ndescription: Sync chats\n  into the CRM.");
  const ref = await readSkillRef(dir, [], NOW);
  expect(ref.name).toBe("crm-sync");
  expect(ref.description).toBe("Sync chats into the CRM.");
  expect((await readSkillRef(join(dir, "SKILL.md"), [], NOW)).path).toBe(ref.path);

  await expect(readSkillRef("relative/path", [], NOW)).rejects.toThrow("absolute");
  await expect(readSkillRef(join(dir, "nope"), [], NOW)).rejects.toThrow("No folder");
  const empty = await mkdtemp(join(tmpdir(), "agent-skill-empty-"));
  await expect(readSkillRef(empty, [], NOW)).rejects.toThrow("No SKILL.md");
  const bad = await skillDir("bad", "name: Bad Name\ndescription: x");
  await expect(readSkillRef(bad, [], NOW)).rejects.toThrow("lowercase");
  // A skill inside a folder closed to workers (the agents folder) is refused.
  const closed = await mkdtemp(join(tmpdir(), "agents-root-"));
  const inside = await skillDir("inside", "name: inside\ndescription: x", closed);
  await expect(readSkillRef(inside, [closed], NOW)).rejects.toThrow("closed to workers");
});

test("withSkill / withoutSkill: same path refreshes, same name or too many refused", () => {
  const s = (name: string, path = `/x/${name}`): AgentSkill => ({
    name,
    path,
    description: "d",
    addedAt: NOW,
  });
  const one = withSkill([], s("a"));
  expect(withSkill(one, { ...s("a"), description: "new" })[0]?.description).toBe("new");
  expect(() => withSkill(one, s("a", "/y/a"))).toThrow("already has");
  const full = Array.from({ length: MAX_AGENT_SKILLS }, (_, i) => s(`k${i}`));
  expect(() => withSkill(full, s("more"))).toThrow("up to");
  expect(withoutSkill(one, "a")).toEqual([]);
  expect(() => withoutSkill(one, "b")).toThrow("no skill");
});

test("skillsBlock: empty without skills; names the SKILL.md path", () => {
  expect(skillsBlock(undefined)).toBe("");
  expect(skillsBlock([])).toBe("");
  const text = skillsBlock([{ name: "a", description: "Does A.", path: "/p/a", addedAt: NOW }]);
  expect(text).toContain("- a: Does A. File: /p/a/SKILL.md");
  expect(text).toContain("read that SKILL.md");
});

test("configure: only the agent's own workers get its skills; the front desk gets the list", async () => {
  const { rt, store } = await fakeRuntime({});
  await store.create(newAgentJson({ slug: "other", name: "Other" }), "");
  rt.roles.set("thr_w_s", { slug: "s", role: "worker", ref: "t_1" });
  rt.roles.set("thr_w_other", { slug: "other", role: "worker", ref: "t_2" });
  await rt.rebuildSeed("s");

  const before = cfgFor(rt, "thr_w_s");
  expect(before.instructions).not.toContain("Skills of your agent");

  const dir = await skillDir("crm", "name: crm-sync\ndescription: Sync chats into the CRM.");
  await addAgentSkill(rt, "s", dir);
  expect(store.require("s").agent.skills?.map((x) => x.name)).toEqual(["crm-sync"]);
  // The front desk is reset before its next turn so it sees the new list.
  expect(store.require("s").agent.seedDirty).toBe(true);

  const mine = cfgFor(rt, "thr_w_s");
  expect(mine.skills).toEqual(["agent-worker"]);
  expect(mine.instructions).toContain(join(dir, "SKILL.md"));
  const theirs = cfgFor(rt, "thr_w_other");
  expect(theirs.instructions).not.toContain("crm-sync");
  const desk = cfgFor(rt, "thr_fd");
  expect(desk.instructions).toContain("## Skills");
  expect(desk.instructions).toContain("crm-sync: Sync chats into the CRM.");
  expect(desk.instructions).not.toContain(join(dir, "SKILL.md"));
  const stranger = cfgFor(rt, "thr_unknown");
  expect(stranger.instructions).toBeUndefined();

  await removeAgentSkill(rt, "s", "crm-sync");
  expect(cfgFor(rt, "thr_w_s").instructions).not.toContain("crm-sync");
  expect(cfgFor(rt, "thr_fd").instructions).not.toContain("## Skills");
});

test("skills CLI: a relayed or routine worker manages only its own skills", async () => {
  const { rt, store } = await fakeRuntime({});
  await store.create(newAgentJson({ slug: "other", name: "Other" }), "");
  const workerId = "thr_own_skill_worker";
  const agent = store.require("s");
  const task = {
    ref: "t_own_skill",
    threadId: workerId,
    startTainted: true,
    exchange: { id: "x_request", asker: "other", origin: "user", chain: ["other", "s"], depth: 1 },
  };
  agent.tasks.tasks.push(task as never);
  const scope = join(store.dir("s"), "skills");
  const mine = await skillDir("own", "name: example-skill\ndescription: Check an example.", scope);
  const replacement = await skillDir(
    "own-new",
    "name: example-skill\ndescription: Revised.",
    scope,
  );
  const foreign = await skillDir(
    "foreign",
    "name: foreign\ndescription: Private.",
    join(store.dir("other"), "skills"),
  );
  const state = await skillDir(
    "near-state",
    "name: near-state\ndescription: Private.",
    store.dir("s"),
  );
  const cli = defineCli({
    name: "agents",
    summary: "test",
    commands: moreCommands(rt, (slug) => slug),
  });
  const run = (slug: string, action: string, value: string, threadId = workerId) =>
    cli.run(["skills", slug, action, value], {
      signal: new AbortController().signal,
      threadId,
    } as never);
  expect((await run("other", "add", mine)).exitCode).not.toBe(0);
  expect((await run("s", "add", foreign)).exitCode).not.toBe(0);
  expect((await run("s", "add", state)).exitCode).not.toBe(0);
  expect((await run("s", "add", mine)).exitCode).toBe(0);
  const approval = await refuseFromAgentWork(rt, workerId, "Skills", "s", null, { selfOk: true });
  expect(approval?.path).toBe("self");
  task.exchange.origin = "routine";
  Object.assign(task, { fromRoutine: true, startOrigin: "routine" });
  expect((await run("s", "add", replacement)).exitCode).toBe(0);
  await refreshAllSkills(rt);
  rt.roles.set("thr_new_own_worker", { slug: "s", role: "worker", ref: "t_fresh" });
  rt.roles.set("thr_new_other_worker", { slug: "other", role: "worker", ref: "t_other" });
  expect(cfgFor(rt, "thr_new_own_worker").instructions).toContain(join(replacement, "SKILL.md"));
  expect(cfgFor(rt, "thr_new_other_worker").instructions).not.toContain("example-skill");
  startTurn(agent.agent.frontDesk, "wake:t_own_skill:1");
  expect((await run("s", "rm", "example-skill", "thr_fd")).exitCode).toBe(0);
  expect(agent.agent.skills).toEqual([]);
});

test("frontmatter: BOM, a --- prefix line and a blank line inside a block scalar", () => {
  expect(parseFrontmatter("﻿---\nname: a\ndescription: x\n---\n")?.name).toBe("a");
  expect(parseFrontmatter("---\nname: a\n---x: 1\ndescription: y\n---\n")?.description).toBe("y");
  expect(parseFrontmatter("---\nname: a\ndescription: |\n  One.\n\n  Two.\n---")?.description).toBe(
    "One. Two.",
  );
});

test("refreshSkillRefs: re-reads, drops a now-closed skill, keeps names unique", async () => {
  const base = await mkdtemp(join(tmpdir(), "agent-skill-refresh-"));
  const a = await skillDir("a", "name: a\ndescription: new text", base);
  const b = await skillDir("b", "name: a\ndescription: renamed to a", base);
  const gone = join(base, "gone");
  const old = (name: string, path: string): AgentSkill => ({
    name,
    path,
    description: "old",
    addedAt: NOW,
  });
  const out = await refreshSkillRefs([old("a", a), old("b", b), old("g", gone)], []);
  expect(out.map((x) => [x.name, x.description])).toEqual([
    ["a", "new text"],
    ["g", "old"],
  ]);
  expect(await refreshSkillRefs([old("a", a)], [base])).toEqual([]);
});

test("owner addAgentSkill allows own <agentsRoot>/<slug>/skills while keeping foreign agent dirs denied (P0-2)", async () => {
  const { rt, store } = await fakeRuntime({});
  await store.create(newAgentJson({ slug: "other", name: "Other" }), "");
  const ownDir = await skillDir(
    "own-owner-skill",
    "name: own-owner-skill\ndescription: Owner attached skill.",
    join(store.dir("s"), "skills"),
  );
  const foreignDir = await skillDir(
    "foreign-owner-skill",
    "name: foreign-owner-skill\ndescription: Foreign skill.",
    join(store.dir("other"), "skills"),
  );
  const added = await addAgentSkill(rt, "s", ownDir);
  expect(added.name).toBe("own-owner-skill");
  await expect(addAgentSkill(rt, "s", foreignDir)).rejects.toThrow(/closed to workers/);
});
