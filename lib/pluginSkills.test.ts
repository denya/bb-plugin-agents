// AGT-529: live manifest skill filtering and failure isolation in configure().

import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeRuntime } from "./fakes.ts";
import { availablePluginSkills } from "./pluginSkills.ts";
import {
  ALL_PLUGIN_SKILLS,
  FRONT_DESK_SKILLS,
  FRONT_DESK_TOOLS,
  OTHER_SKILLS,
  WORKER_SKILLS,
} from "./runtime.ts";

function makeSkillsDir(ids: readonly string[]): string {
  const dir = mkdtempSync(join(tmpdir(), "agents-skills-"));
  for (const id of ids) {
    mkdirSync(join(dir, id), { recursive: true });
    writeFileSync(join(dir, id, "SKILL.md"), `# ${id}\n`);
  }
  return dir;
}

function ctx(threadId: string) {
  return {
    thread: { id: threadId },
    origin: { pluginId: "agents" },
    pluginMetadata: {},
  } as Parameters<Awaited<ReturnType<typeof fakeRuntime>>["rt"]["configure"]>[0];
}

test("availablePluginSkills: deduplicates ids, requires SKILL.md file, and handles null dir", () => {
  const dir = makeSkillsDir(["alpha", "beta"]);
  try {
    mkdirSync(join(dir, "empty-dir"), { recursive: true });
    expect(availablePluginSkills(["alpha", "alpha", "empty-dir", "beta", "missing"], dir)).toEqual({
      skills: ["alpha", "beta"],
      missing: ["empty-dir", "missing"],
    });
    expect(availablePluginSkills(["alpha", "alpha", "beta"], null)).toEqual({
      skills: [],
      missing: ["alpha", "beta"],
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("configure(front-desk): missing skill or empty dir keeps all FRONT_DESK_TOOLS and warns once", async () => {
  const { rt } = await fakeRuntime({});
  const warns: string[] = [];
  rt.bb.log.warn = (msg: string) => warns.push(msg);
  const [firstSkill = "", secondSkill = "", ...present] = FRONT_DESK_SKILLS;
  const dir = makeSkillsDir(present);
  try {
    // Empty directory for the first missing skill (no SKILL.md inside).
    mkdirSync(join(dir, firstSkill), { recursive: true });
    rt.resolveSkillsDir = () => dir;
    rt.seeds.set("s", "front-desk-seed");

    // Memory off: 25 tools (all except agents_recall).
    const first = rt.configure(ctx("thr_fd"));
    expect(first.tools).toHaveLength(FRONT_DESK_TOOLS.length - 1);
    expect(first.tools).not.toContain("agents_recall");
    expect(first.skills).toEqual(present);
    expect(first.instructions).toBe("front-desk-seed");
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain(firstSkill);
    expect(warns[0]).toContain(secondSkill);

    // Repeated call with the same missing set does not spam warnings; memory on restores 26 tools.
    rt.memoryOn = () => true;
    const second = rt.configure(ctx("thr_fd"));
    expect(second.tools).toHaveLength(FRONT_DESK_TOOLS.length);
    expect(second.tools).toContain("agents_recall");
    expect(second.skills).toEqual(present);
    expect(warns).toHaveLength(1);
  } finally {
    rt.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("configure(front-desk): missing skills directory keeps tools and seed with skills: []", async () => {
  const { rt } = await fakeRuntime({});
  const warns: string[] = [];
  rt.bb.log.warn = (msg: string) => warns.push(msg);
  rt.resolveSkillsDir = () => null;
  rt.memoryOn = () => true;
  rt.seeds.set("s", "seed-text");
  try {
    const out = rt.configure(ctx("thr_fd"));
    expect(out.tools).toHaveLength(FRONT_DESK_TOOLS.length);
    expect(out.skills).toEqual([]);
    expect(out.instructions).toBe("seed-text");
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain("(missing plugin skills directory)");
  } finally {
    rt.dispose();
  }
});

test("configure: all skills present returns full lists without warning, and recovery logs info", async () => {
  const { rt } = await fakeRuntime({});
  const warns: string[] = [];
  const infos: string[] = [];
  rt.bb.log.warn = (msg: string) => warns.push(msg);
  rt.bb.log.info = (msg: string) => infos.push(msg);
  const dir = makeSkillsDir(ALL_PLUGIN_SKILLS);
  try {
    rt.resolveSkillsDir = () => dir;
    rt.roles.set("thr_w", { slug: "s", role: "worker", ref: "t_1" });

    expect(rt.configure(ctx("thr_fd")).skills).toEqual(FRONT_DESK_SKILLS);
    expect(rt.configure(ctx("thr_w")).skills).toEqual(WORKER_SKILLS);
    expect(rt.configure(ctx("thr_other")).skills).toEqual(OTHER_SKILLS);
    expect(warns).toHaveLength(0);
    expect(infos).toHaveLength(0);

    // Drop skills dir, then restore it: missingPluginSkills clears and info logs once.
    rt.resolveSkillsDir = () => null;
    expect(rt.checkPluginSkills()).toEqual(ALL_PLUGIN_SKILLS);
    expect(warns).toHaveLength(1);

    rt.resolveSkillsDir = () => dir;
    expect(rt.configure(ctx("thr_fd")).skills).toEqual(FRONT_DESK_SKILLS);
    expect(rt.missingPluginSkills).toEqual([]);
    expect(infos).toContain("plugin skills restored");
  } finally {
    rt.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("configure(worker & other): missing skills and broken memoryOn()/skillsBlock() isolate failures", async () => {
  const { rt, store } = await fakeRuntime({});
  const warns: string[] = [];
  rt.bb.log.warn = (msg: string) => warns.push(msg);
  const emptyDir = mkdtempSync(join(tmpdir(), "agents-skills-empty-"));
  try {
    rt.resolveSkillsDir = () => emptyDir;
    rt.roles.set("thr_w", { slug: "s", role: "worker", ref: "t_1" });

    // Worker with missing agent-worker still gets WORKER_RULES and its own skillsBlock.
    const rec = store.require("s");
    rec.agent.skills = [
      {
        name: "custom-skill",
        description: "desc",
        path: "/tmp/custom-skill",
        addedAt: "2026-12-12T00:00:00.000Z",
      },
    ];
    const wOk = rt.configure(ctx("thr_w"));
    expect(wOk.tools).toEqual([]);
    expect(wOk.skills).toEqual([]);
    expect(wOk.instructions).toContain("custom-skill");
    expect(wOk.instructions).toContain("STATUS: done | question | failed");

    // Broken agent.skills entry (non-string path) warns and preserves WORKER_RULES.
    rec.agent.skills = [
      {
        name: "bad",
        description: "bad",
        path: null as unknown as string,
        addedAt: "2026-12-12T00:00:00.000Z",
      },
    ];
    const wBad = rt.configure(ctx("thr_w"));
    expect(wBad.skills).toEqual([]);
    expect(wBad.instructions).toContain("STATUS: done | question | failed");
    expect(warns.some((w) => w.includes("skillsBlock failed"))).toBe(true);

    // Exception in memoryOn() warns and preserves the other 25 FRONT_DESK_TOOLS.
    rt.memoryOn = () => {
      throw new Error("hindsight boom");
    };
    const fd = rt.configure(ctx("thr_fd"));
    expect(fd.tools).toHaveLength(FRONT_DESK_TOOLS.length - 1);
    expect(fd.tools).not.toContain("agents_recall");
    expect(warns.some((w) => w.includes("memoryOn failed"))).toBe(true);

    // Other thread with missing agents skill returns empty skills without throwing.
    expect(rt.configure(ctx("thr_other"))).toEqual({ tools: [], skills: [] });
  } finally {
    rt.dispose();
    rmSync(emptyDir, { recursive: true, force: true });
  }
});
