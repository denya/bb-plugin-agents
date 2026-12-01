// P0 v2: the protect-plugin PreToolUse hook (scripts/protect-plugin.sh), run as
// Claude Code runs it: JSON on stdin, exit 2 = deny, 0 = allow. Synthetic paths only.
import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRIPT = join(import.meta.dir, "..", "scripts", "protect-plugin.sh");
const dir = mkdtempSync(join(tmpdir(), "protect-"));
const HOME = join(dir, "home");
const REPO = join(dir, "code", "bb-plugin-agents");
const CONF = join(dir, "protect.conf");
writeFileSync(CONF, `PROTECT_REPO="${REPO}"\nPROTECT_PROJECT="proj_plugin"\n`);

let n = 0;
function run(
  tool: string,
  input: Record<string, unknown>,
  who: { agent: string | null; pluginTeam: boolean } | null,
  env: Record<string, string> = {},
): number {
  n += 1;
  const r = spawnSync("/bin/bash", [SCRIPT], {
    input: JSON.stringify({ tool_name: tool, tool_input: input }),
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME,
      TMPDIR: dir,
      PROTECT_CONF: CONF,
      // A fresh thread id per call, so the cache never answers.
      BB_THREAD_ID: `thr_t${n}`,
      BB_PROJECT_ID: "proj_other",
      PROTECT_WHO: who ? `printf '%s' '${JSON.stringify(who)}'` : "false",
      ...env,
    },
  });
  return r.status ?? -1;
}

const movers = { agent: "movers", pluginTeam: false };
const forge = { agent: "forge", pluginTeam: true };

test("deny: a non-team agent's worker touching the plugin, agents, .claude or bb plugin", () => {
  expect(run("Edit", { file_path: `${REPO}/lib/x.ts` }, movers)).toBe(2);
  expect(run("Bash", { command: `git -C ${REPO} commit -am x` }, movers)).toBe(2);
  expect(run("Bash", { command: `cd ${REPO} && git push` }, movers)).toBe(2);
  expect(run("Bash", { command: "bb plugin reload agents" }, movers)).toBe(2);
  expect(run("Bash", { command: "echo hi && bb plugins install x" }, movers)).toBe(2);
  expect(run("Write", { file_path: `${HOME}/.bb/agents/lead/IDENTITY.md` }, movers)).toBe(2);
  expect(run("Write", { file_path: "/w/x/.claude/settings.json" }, movers)).toBe(2);
  expect(run("Write", { file_path: "/w/x/CLAUDE.md" }, movers)).toBe(2);
  expect(run("Bash", { command: "sed -i '' s/a/b/ /w/x/AGENTS.md" }, movers)).toBe(2);
  expect(run("Bash", { command: `echo x > ${HOME}/.bb/plugins/a/b` }, movers)).toBe(2);
  expect(run("Bash", { command: "cp a ~/.bb/agents/lead/notes.json" }, movers)).toBe(2);
  // No agent, outside the plugin's project.
  expect(run("Edit", { file_path: `${REPO}/lib/x.ts` }, { agent: null, pluginTeam: false })).toBe(
    2,
  );
});

test("allow: team workers, drafts, reads, the owner's threads, sessions outside BB", () => {
  expect(run("Edit", { file_path: `${REPO}/lib/x.ts` }, forge)).toBe(0);
  expect(run("Bash", { command: `cd ${REPO} && git commit -am x` }, forge)).toBe(0);
  expect(run("Write", { file_path: "/w/work-1/draft.md" }, movers)).toBe(0);
  expect(run("Write", { file_path: `${HOME}/.bb/thread-storage/x.md` }, movers)).toBe(0);
  expect(run("Bash", { command: "git commit -am x" }, movers)).toBe(0);
  expect(run("Bash", { command: `cat ${REPO}/README.md | head -5` }, movers)).toBe(0);
  expect(run("Bash", { command: `git -C ${REPO} log --oneline -3` }, movers)).toBe(0);
  expect(run("Read", { file_path: `${REPO}/lib/x.ts` }, movers)).toBe(0);
  // No agent, in the plugin's own project: the owner's thread there.
  expect(
    run(
      "Edit",
      { file_path: `${REPO}/lib/x.ts` },
      { agent: null, pluginTeam: false },
      {
        BB_PROJECT_ID: "proj_plugin",
      },
    ),
  ).toBe(0);
  // Outside BB.
  expect(run("Edit", { file_path: `${REPO}/lib/x.ts` }, movers, { BB_THREAD_ID: "" })).toBe(0);
});

test("the plugin cannot be asked: no agent known, so a protected write is denied", () => {
  expect(run("Write", { file_path: "/w/CLAUDE.md" }, null)).toBe(2);
});
