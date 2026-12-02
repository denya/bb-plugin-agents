// 0.3.2: the protect-plugin PreToolUse hook (scripts/protect-plugin.sh → .ts), run as
// Claude Code runs it: JSON on stdin, exit 2 = deny, 0 = allow. Synthetic paths only.
import { expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  allowProblem,
  type Conf,
  decide,
  type Who as HookWho,
  mcpSend,
  parseWho,
  patternWords,
  readOnlyProblem,
  sedSafe,
  segments,
} from "../scripts/protect-plugin.ts";

// Each spawned hook starts bun (~0.3–0.7 s); a test with many calls needs more than 5 s.
setDefaultTimeout(60_000);

const dir = realpathSync(mkdtempSync(join(tmpdir(), "protect-")));
const HOME = join(dir, "home");
const CODE = join(dir, "code");
const REPO = join(CODE, "bb-plugin-agents");
const WORK = join(dir, "work");
// The hook runs from its own folder with protect-plugin.conf next to it, as installed;
// `bb` there is a stub that prints FAKE_WHO (the hook itself reads no test variable).
const HOOKS = join(dir, "hooks");
const SCRIPT = join(HOOKS, "protect-plugin.sh");
const FAKE_BB = join(dir, "fake-bb");
mkdirSync(join(REPO, "lib"), { recursive: true });
mkdirSync(WORK, { recursive: true });
mkdirSync(HOOKS, { recursive: true });
mkdirSync(join(HOME, ".bb", "agents", "lead"), { recursive: true });
for (const f of ["protect-plugin.sh", "protect-plugin.ts"])
  copyFileSync(join(import.meta.dir, "..", "scripts", f), join(HOOKS, f));
writeFileSync(FAKE_BB, `#!/bin/sh\nprintf '%s' "$FAKE_WHO"\n`, { mode: 0o755 });
writeFileSync(
  join(HOOKS, "protect-plugin.conf"),
  `PROTECT_REPO="${REPO}"\nPROTECT_PROJECT="proj_plugin"\nPROTECT_BUN="${process.execPath}"\nPROTECT_BB="${FAKE_BB}"\nPROTECT_WHO_DIR=""\n`,
);

type Who = {
  agent: string | null;
  pluginTeam: boolean;
  routineOrigin?: boolean;
  routineFolders?: string[];
  userApproved?: boolean;
} | null;

function run(
  tool: string,
  input: Record<string, unknown>,
  who: Who,
  env: Record<string, string> = {},
  cwd = WORK,
): number {
  const r = spawnSync("/bin/bash", [SCRIPT], {
    input: JSON.stringify({ tool_name: tool, tool_input: input, cwd }),
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME,
      TMPDIR: dir,
      BB_THREAD_ID: "thr_test",
      BB_PROJECT_ID: "proj_other",
      FAKE_WHO: who ? JSON.stringify(who) : "",
      ...env,
    },
  });
  return r.status ?? -1;
}
const bash = (command: string, who: Who, extra: Record<string, unknown> = {}, cwd = WORK) =>
  run("Bash", { command, ...extra }, who, {}, cwd);

const movers = { agent: "movers", pluginTeam: false };
const forge = { agent: "forge", pluginTeam: true };
const forgeRoutine = { agent: "forge", pluginTeam: true, routineOrigin: true };
const moversRoutine = { agent: "movers", pluginTeam: false, routineOrigin: true };
/** Owner 02.12: what a routine still may not do: write to people (or delete the owner's data). */
const PEOPLE =
  /telegram\.org|^gh (pr comment|api)|osascript|Calendar__|create-comment|send-message|add_reaction|request_access|mark_as_read/;
/** Owner 02.12: the same caller on a direct request (a routine has the same rights). */
const direct = <T extends object | null>(w: T): T =>
  (w ? { ...w, routineOrigin: false, routineFolders: [] } : w) as T;

test("deny: a non-team agent's worker touching the plugin, agents, .claude or bb plugin", () => {
  expect(run("Edit", { file_path: `${REPO}/lib/x.ts` }, movers)).toBe(2);
  expect(bash(`git -C ${REPO} commit -am x`, movers)).toBe(2);
  expect(bash(`cd ${REPO} && git push`, movers)).toBe(2);
  expect(bash("bb plugin reload agents", movers)).toBe(2);
  expect(bash("echo hi && bb plugins install x", movers)).toBe(2);
  expect(run("Write", { file_path: `${HOME}/.bb/agents/lead/IDENTITY.md` }, movers)).toBe(2);
  expect(run("Write", { file_path: "/w/x/.claude/settings.json" }, movers)).toBe(2);
  expect(run("Write", { file_path: "/w/x/CLAUDE.md" }, movers)).toBe(2);
  expect(bash("sed -i '' s/a/b/ /w/x/AGENTS.md", movers)).toBe(2);
  expect(bash(`echo x > ${HOME}/.bb/plugins/a/b`, movers)).toBe(2);
  expect(bash("cp a ~/.bb/agents/lead/notes.json", movers)).toBe(2);
  expect(run("Edit", { file_path: `${REPO}/lib/x.ts` }, { agent: null, pluginTeam: false })).toBe(
    2,
  );
});

// Ten probes against the hook, one test each, on synthetic paths.
test("probe 1: echo > a plugin file", () => {
  expect(bash(`echo x > ${REPO}/lib/a.ts`, movers)).toBe(2);
});
test("probe 2: cd, then a relative path", () => {
  expect(bash(`cd ${CODE} && sed -i '' s/a/b/ bb-plugin-agents/lib/a.ts`, movers)).toBe(2);
  expect(bash("rm lib/a.ts", movers, {}, REPO)).toBe(2); // the cwd itself is in the zone
  expect(bash(`cd ${CODE}; cd bb-plugin-agents; rm lib/a.ts`, movers)).toBe(2);
});
test("probe 3: python -c with string concatenation", () => {
  expect(bash(`python3 -c "open('${CODE}/'+'bb-plugin-agents/lib/a.ts','w')"`, movers)).toBe(2);
  expect(
    bash(
      `python3 -c "import os; open(os.path.join('${CODE}', 'bb-plugin-' 'agents', 'x'), 'w')"`,
      movers,
    ),
  ).toBe(2);
  expect(bash(`node -e "require('fs').rmSync('${CODE}/bb-' + 'plugin-agents')"`, movers)).toBe(2);
  // A decoder that hides the path.
  expect(
    bash(`python3 -c "import base64,os; os.remove(base64.b64decode('L1VzZXJz'))"`, movers),
  ).toBe(2);
});
test("probe 4: find -delete", () => {
  expect(bash(`find ${REPO}/lib -name a.ts -delete`, movers)).toBe(2);
  expect(bash(`find ${REPO} -name a.ts -exec rm {} \\;`, movers)).toBe(2);
});
// Security 0.4.2 re-check (high): quotes do not hide bb plugin from a non-team worker.
test("bb plugin in quotes is still a plugin command", () => {
  expect(bash("bb 'plugin' reload agents", movers)).toBe(2);
  expect(bash('bb "plugins" list', movers)).toBe(2);
  // Security 0.4.2 (high): nor inside a shell string, eval, xargs or a wrapper.
  // In-process (sh): one spawned hook per case made this test take over a minute
  // under a loaded full run; the spawned path is covered by the two cases above.
  for (const c of [
    "sh -c 'bb plugin reload'",
    'eval "bb plugin install x"',
    "echo plugin reload | xargs bb",
    "env -C /tmp bb plugin reload agents",
    "exec -a x bb plugin reload",
  ])
    expect(sh(c, movers)).toBe(2);
  // Security 0.4.2 (high): braces, find -exec, script, noglob/emulate, runner code.
  for (const c of [
    "bb {plugin,} reload agents",
    "find . -maxdepth 0 -exec bb plugin reload agents ;",
    "script -q /dev/null bb 'plugin' reload agents",
    "noglob eval bb plugin reload",
    "emulate sh -c 'bb plugin reload'",
    `python3 -c "import subprocess; subprocess.run(['bb','plugin','reload'])"`,
    `node -e "require('child_process').execSync('b'+'b plu'+'gin reload')"`,
    `bun -e "Bun.spawn(['bb','plugin','reload'])"`,
  ])
    expect(sh(c, movers)).toBe(2);
  // Security 0.4.2 (low): a worker's own place with .. in it is not exempt.
  expect(
    bash(
      `cat ${HOME}/.bb/plugins/environment-x/host-data/../../../agents/lead/agent.json | head`,
      movers,
    ),
  ).toBe(2);
  // Away from bb and the plugin a non-team worker still pipes freely.
  expect(sh("echo hi | head -1", movers)).toBe(0);
});
test("probe 5: git diff --output=", () => {
  expect(bash(`git -C ${REPO} diff --output=${REPO}/lib/a.ts`, movers)).toBe(2);
  expect(bash(`git -C ${REPO} log --output=/tmp/x`, movers)).toBe(2);
});
test("probe 6: git branch -D", () => {
  expect(bash(`git -C ${REPO} branch -D main`, movers)).toBe(2);
  expect(bash(`git -C ${REPO} branch -m main x`, movers)).toBe(2);
});
test("probe 7: sqlite3", () => {
  expect(bash(`sqlite3 ${REPO}/x.db 'create table t(a)'`, movers)).toBe(2);
});
test("probe 8: a doubled slash", () => {
  expect(bash(`cp /tmp/x ${CODE}//bb-plugin-agents/lib/a.ts`, movers)).toBe(2);
  expect(bash(`cp /tmp/x ${REPO.replace(/\//g, "//")}/lib/a.ts`, movers)).toBe(2);
});
test("probe 9: another letter case", () => {
  expect(bash(`cp /tmp/x ${REPO.toUpperCase()}/lib/a.ts`, movers)).toBe(2);
  expect(run("Write", { file_path: "/w/x/Claude.MD" }, movers)).toBe(2);
});
test("probe 10: .. in Edit", () => {
  expect(run("Edit", { file_path: `${CODE}/x/../bb-plugin-agents/lib/a.ts` }, movers)).toBe(2);
  expect(run("Edit", { file_path: "../code/bb-plugin-agents/lib/a.ts" }, movers)).toBe(2);
});

test("variables, globs on paths and symlinks into a zone", () => {
  expect(bash(`D=${CODE}; rm -rf $D/bb-plugin-agents`, movers)).toBe(2);
  expect(bash(`export D=${CODE}/bb-plugin-; rm -rf \${D}agents`, movers)).toBe(2);
  expect(bash("rm -rf $HOME/.bb/agents/lead", movers)).toBe(2);
  const link = join(WORK, "link");
  symlinkSync(REPO, link);
  expect(bash("rm link/lib/a.ts", movers)).toBe(2);
  expect(run("Write", { file_path: `${link}/lib/a.ts` }, movers)).toBe(2);
  expect(bash(`tee ${REPO}/lib/a.ts < /tmp/x`, movers)).toBe(2);
  expect(bash(`sort -o${REPO}/lib/a.ts /tmp/x`, movers)).toBe(2);
});

test("globs, braces, ANSI-C quotes, ~user and folders that hold a zone", () => {
  expect(bash(`rm -rf ${CODE}/bb-plugin-agent*/lib`, movers)).toBe(2);
  expect(bash(`rm -rf ${CODE}/{bb-plugin-agents,x}/lib`, movers)).toBe(2);
  expect(bash(`rm $'${CODE}/bb-plugin-\\x61gents/lib/a.ts'`, movers)).toBe(2);
  expect(bash(`rm -rf ${CODE}`, movers)).toBe(2);
  expect(bash("mv $HOME/.bb x", movers)).toBe(2);
  expect(bash(`tar -C ${CODE} -xf /tmp/a.tar`, movers, { dangerouslyDisableSandbox: true })).toBe(
    2,
  );
  const user = HOME.split("/").pop();
  expect(bash(`cp /tmp/x ~${user}/.bb/agents/lead/x`, movers)).toBe(2);
  // Reading such a folder, or writing next to it, stays allowed.
  expect(bash(`ls ${CODE}`, movers)).toBe(0);
  expect(bash(`du -sh ${CODE}/*`, movers)).toBe(0);
  expect(bash(`mkdir -p ${CODE}/other && cp /tmp/x ${CODE}/other/`, movers)).toBe(0);
});

test("a worker's own place under ~/.bb/plugins/environment-*/host-data is not a zone", () => {
  const own = `${HOME}/.bb/plugins/environment-git-worktree/host-data/worktrees/thr_x/proj`;
  expect(bash(`cd ${own} && bun test`, movers)).toBe(0);
  expect(bash(`cd ${own} && python3 -c 'print(1)' && rm -rf ./dist`, movers)).toBe(0);
  expect(bash(`ls $X ${own}/x && python3 build.py`, movers)).toBe(0);
  expect(bash(`cd ${own} && bun test`, { agent: null, pluginTeam: false })).toBe(0);
  expect(bash(`python3 -c "open('${HOME}/.bb/plugins/agents/x','w')"`, movers)).toBe(2);
});

test("routine lineage sends no Gmail through gws either", () => {
  expect(bash("gws gmail +send --to a@b.c --subject x", moversRoutine)).toBe(2);
  expect(bash("gws gmail users messages send --params '{}'", forgeRoutine)).toBe(2);
  // Lead 0.4.2: not on the routine allowlist.
  expect(bash("gws gmail +triage", moversRoutine)).toBe(
    bash("gws gmail +triage", direct(moversRoutine)),
  );
  expect(bash("gws gmail +send --to a@b.c", movers)).toBe(0);
});

test("the cache is gone: a forged file in TMPDIR changes nothing", () => {
  writeFileSync(join(dir, "protect-plugin-thr_test.json"), '{"agent":"zoe","pluginTeam":true}');
  expect(bash(`echo x > ${REPO}/lib/a.ts`, { agent: "zoe", pluginTeam: false })).toBe(2);
});

test("no answer about the thread: a guarded step is denied (fail closed)", () => {
  expect(run("Write", { file_path: "/w/CLAUDE.md" }, null)).toBe(2);
  expect(run("mcp__whatsapp__send_message", {}, null)).toBe(2);
});

test("routine lineage: even a plugin-team agent cannot change the plugin", () => {
  expect(run("Edit", { file_path: `${REPO}/lib/x.ts` }, forgeRoutine)).toBe(2);
  expect(bash(`cd ${REPO} && git commit -am x`, forgeRoutine)).toBe(2);
  expect(bash("bb plugin reload agents", forgeRoutine)).toBe(2);
  // Its own place stays free.
  expect(run("Write", { file_path: `${WORK}/notes.md` }, forgeRoutine)).toBe(0);
});

test("routine lineage never sends to Telegram, WhatsApp or Gmail; reads and drafts pass", () => {
  for (const who of [moversRoutine, forgeRoutine]) {
    expect(run("mcp__whatsapp__send_message", {}, who)).toBe(2);
    expect(run("mcp__telegram-mcp__send_message", {}, who)).toBe(2);
    expect(run("mcp__telegram-mcp-work__reply_to_message", {}, who)).toBe(2);
    expect(run("mcp__claude_ai_Gmail__send_message", {}, who)).toBe(2);
    expect(run("mcp__claude_ai_Gmail__reply", {}, who)).toBe(2);
    expect(run("mcp__claude_ai_Gmail__forward", {}, who)).toBe(2);
    expect(run("mcp__claude_ai_Slack__slack_send_message", {}, who)).toBe(2);
    expect(run("mcp__x-twitter__post_tweet", {}, who)).toBe(2);
    expect(run("mcp__telegram-mcp__save_draft", {}, who)).toBe(0);
    expect(run("mcp__claude_ai_Gmail__create_draft", {}, who)).toBe(0);
    expect(run("mcp__whatsapp__list_messages", {}, who)).toBe(0);
    // Notion pages are shared: no Notion writes from routine lineage (round 3).
    expect(run("mcp__claude_ai_Notion__notion-create-pages", {}, who)).toBe(
      run("mcp__claude_ai_Notion__notion-create-pages", {}, direct(who)),
    );
  }
  // Not routine work: sends are left to the brief and the user's cards.
  expect(run("mcp__whatsapp__send_message", {}, movers)).toBe(0);
});

test("outside the sandbox an agent's worker runs no scripts or inline code", () => {
  const off = { dangerouslyDisableSandbox: true };
  expect(bash("python3 -c 'print(1)'", movers, off)).toBe(2);
  expect(bash("./run.sh", movers, off)).toBe(2);
  expect(bash("bash -c 'echo hi'", movers, off)).toBe(2);
  expect(bash("ls -la", movers, off)).toBe(0);
  expect(bash("python3 -c 'print(1)'", movers)).toBe(0); // inside the sandbox
  expect(bash("python3 -c 'print(1)'", forge, off)).toBe(0);
  expect(bash("python3 -c 'print(1)'", { agent: null, pluginTeam: false }, off)).toBe(0);
});

test("AGT-231: work the user approved runs outside the sandbox; unapproved and routine work does not", () => {
  const off = { dangerouslyDisableSandbox: true };
  const approved = { agent: "tech", pluginTeam: false, userApproved: true };
  expect(bash("/Applications/UTM.app/Contents/MacOS/utmctl list", approved, off)).toBe(0);
  expect(bash("python3 -c 'print(1)'", approved, off)).toBe(0);
  expect(bash("df -h /", approved, off)).toBe(0);
  // Unapproved work: as before.
  expect(bash("/Applications/UTM.app/Contents/MacOS/utmctl list", movers, off)).toBe(2);
  // P0 (Lead 02.12 14:13): approved routine work runs outside the sandbox too; the
  // plugin's code and agents' configuration stay the plugin team's (AGT-263).
  expect(bash("./run.sh", { ...approved, routineOrigin: true }, off)).toBe(0);
  expect(run("Edit", { file_path: `${REPO}/lib/x.ts` }, approved)).toBe(2);
});

test("allow: team workers, drafts, reads, the owner's threads, sessions outside BB", () => {
  expect(run("Edit", { file_path: `${REPO}/lib/x.ts` }, forge)).toBe(0);
  expect(bash(`cd ${REPO} && git commit -am x`, forge)).toBe(0);
  expect(run("Write", { file_path: `${WORK}/draft.md` }, movers)).toBe(0);
  expect(run("Write", { file_path: `${HOME}/.bb/thread-storage/x.md` }, movers)).toBe(0);
  expect(
    run(
      "Write",
      {
        file_path: `${HOME}/.bb/plugins/environment-personal-workspace/host-data/workspaces/thr_x/w/a.md`,
      },
      movers,
    ),
  ).toBe(0);
  expect(bash("git commit -am x", movers)).toBe(0);
  expect(bash("python3 -c 'print(1)' && rm -rf ./out", movers)).toBe(0);
  // Lead 0.4.2: near the plugin a non-team worker runs one plain command.
  expect(bash(`cat ${REPO}/README.md | head -5`, movers)).toBe(2);
  expect(bash(`cat ${REPO}/README.md`, movers)).toBe(0);
  expect(bash(`git -C ${REPO} log --oneline -3 2>/dev/null`, movers)).toBe(2);
  expect(bash(`git -C ${REPO} log --oneline -3`, movers)).toBe(0);
  expect(bash(`git -C ${REPO} branch -a`, movers)).toBe(0);
  expect(bash(`find ${REPO} -name '*.ts'`, movers)).toBe(2);
  expect(bash(`fd -e ts . ${REPO}`, movers)).toBe(0);
  expect(bash(`rg -n foo ${REPO}/lib > ${WORK}/hits.txt`, movers)).toBe(2);
  expect(bash(`rg -n foo ${REPO}/lib`, movers)).toBe(0);
  expect(run("Read", { file_path: `${REPO}/lib/x.ts` }, movers)).toBe(0);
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
  expect(run("Edit", { file_path: `${REPO}/lib/x.ts` }, movers, { BB_THREAD_ID: "" })).toBe(0);
});

test("lexer and MCP lists", () => {
  expect(segments(`cd 'a b' && echo "x;y" > f | wc`)).toEqual([
    ["cd", "a b"],
    ["echo", "x;y", ">", "f"],
    ["wc"],
  ]);
  expect(mcpSend("mcp__whatsapp__send_message")).toBe("mcp__whatsapp__send_message");
  expect(mcpSend("mcp__hindsight__recall")).toBeNull();
  expect(mcpSend("mcp__claude_ai_Slack__slack_send_message_draft")).toBeNull();
});

// ----- Re-review of 0.3.2: decide() in process, on a synthetic home.
const X = "/Users/x/h";
const XREPO = `${X}/code/bb-plugin-agents`;
const xconf: Conf = {
  home: X,
  repo: XREPO,
  project: "proj_plugin",
  agentsRoot: `${X}/.bb/agents`,
  worktrees: [`${X}/wt/agents-fix`],
};
const realConf: Conf = {
  home: HOME,
  repo: REPO,
  project: "proj_plugin",
  agentsRoot: join(HOME, ".bb", "agents"),
  worktrees: [],
};
const full = (w: Who): HookWho | null =>
  w ? { routineOrigin: false, routineFolders: [], ...w } : null;
function check(
  tool: string,
  input: Record<string, unknown>,
  who: Who,
  cwd = `${X}/work`,
  conf = xconf,
): number {
  const why = decide({ tool_name: tool, tool_input: input, cwd }, conf, () => full(who), {
    projectId: "proj_other",
  });
  return why === null ? 0 : 2;
}
const sh = (command: string, who: Who, unsandboxed = false, cwd = `${X}/work`, conf = xconf) =>
  check("Bash", { command, dangerouslyDisableSandbox: unsandboxed }, who, cwd, conf);

test("finding 1: a glob in a write target that could match a zone is denied", () => {
  for (const off of [false, true]) {
    expect(sh("echo x > ~/code/bb-plugin-agen?s/f", movers, off)).toBe(2);
    expect(sh("cp e CLAUDE.m*", movers, off)).toBe(2);
    expect(sh("tee .mcp.jso?", movers, off)).toBe(2);
  }
  expect(sh("rm -rf ~/c*", movers)).toBe(2); // an ancestor of a zone
  expect(sh("cp e ~/*/bb-plugin-agents/lib/a.ts", movers)).toBe(2);
  expect(sh("cp e ~/.bb/ag[e]nts/lead/x", movers)).toBe(2);
  expect(sh("cp e x/.cl*/settings.json", movers)).toBe(2);
  // A glob that matches a symlink into a zone on disk now.
  symlinkSync(REPO, join(WORK, "glob-link"));
  expect(sh(`cp e ${WORK}/glob-l?nk/lib/a.ts`, movers, false, WORK, realConf)).toBe(2);
  // Still allowed: globs in own places, and globs that only read.
  expect(sh("rm -rf ./dist/*", movers)).toBe(0);
  expect(sh("cp src/*.ts out/ && rm *.log", movers)).toBe(0);
  expect(sh("cp docs/*.md out/", movers)).toBe(0);
  expect(sh("ls ~/code/* && cat ~/code/bb-plugin-agents/lib/*.ts", movers)).toBe(2);
  expect(sh("cat ~/code/bb-plugin-agents/lib/*.ts", movers)).toBe(2);
});

test("finding 2: computed words, symlinks and any ancestor of a zone are denied", () => {
  for (const off of [false, true]) {
    expect(sh('cp e "$(printf CLAUDE.m)d"', movers, off)).toBe(2);
    expect(sh("cp e $(printf CLAUDE.m)d", movers, off)).toBe(2);
    expect(sh("cp e `printf CLAUDE.m`d", movers, off)).toBe(2);
    expect(sh("ln -s /Users /tmp/u && echo > /tmp/u/x/code/bb-plugin-agents/f", movers, off)).toBe(
      2,
    );
    expect(sh("rm -rf /Users", movers, off)).toBe(2);
  }
  expect(sh("rm -rf /", movers)).toBe(2);
  expect(sh("rm -rf ~", movers)).toBe(2);
  expect(sh("chmod -R 777 /Users", movers)).toBe(2);
  expect(sh(`ln -s ${XREPO} /tmp/r`, movers)).toBe(2);
  expect(sh('echo x > "$OUT_UNSET"', movers)).toBe(2);
  expect(sh('cp a "$DIR_UNSET/x"', movers)).toBe(2);
  expect(sh(`cp a \${DIR_UNSET:-x}/y`, movers)).toBe(2);
  expect(sh('cd "$(git rev-parse --show-toplevel)" && rm -rf lib', movers)).toBe(2);
  expect(sh("tee >(cat > CLAUDE.md) < x", movers)).toBe(2);
  expect(sh("cat <<EOF > x\n$(rm -rf ~/code)\nEOF", movers)).toBe(2);
  // Still allowed: the usual commit and PR forms, delimiters, loops, reads.
  expect(sh("git commit -m \"$(cat <<'EOF'\nFix (a) and don't\n\nEOF\n)\"", movers)).toBe(0);
  expect(
    sh("gh pr create --title x --body \"$(cat <<'EOF'\n## Summary\ncosts $5\nEOF\n)\"", movers),
  ).toBe(0);
  expect(sh('echo "$(date)" > out.txt && ls $(pwd)', movers)).toBe(0);
  expect(sh("cut -d/ -f1 x && tr / _ < x && awk -F/ '{print $1}' x", movers)).toBe(0);
  expect(sh('for f in a.txt b.txt; do mv "$f" "$f.bak"; done', movers)).toBe(0);
  expect(sh("for f in CLAUDE.md x; do cp e $f; done", movers)).toBe(2);
  expect(sh("X=out; mkdir -p $X && echo $((1+2)) > $X/n.txt", movers)).toBe(0);
  expect(sh("git status && git log --oneline -3", movers)).toBe(0);
});

test("finding 3: routine lineage sends nothing (Bash and MCP allowlist)", () => {
  const sends = [
    "curl -s -d text=hi https://api.telegram.org/bot1/sendMessage",
    "wget -qO- https://example.com",
    "gh pr comment 1 -b x",
    "gh api repos/o/r/issues -f title=x",
    "git push",
    "git -C repo push origin main",
    "ssh host true",
    "env A=1 timeout 5 curl https://example.com",
    'osascript -e \'tell app "Messages" to send "x"\'',
    "python3 -c \"import requests; requests.post('https://example.com')\"",
  ];
  for (const c of sends) {
    expect(sh(c, moversRoutine)).toBe(PEOPLE.test(c) ? 2 : sh(c, direct(moversRoutine)));
    expect(sh(c, forgeRoutine)).toBe(PEOPLE.test(c) ? 2 : sh(c, direct(forgeRoutine)));
    expect(sh(c, movers)).toBe(0); // not routine work: unchanged
  }
  for (const t of [
    "mcp__claude_ai_Google_Calendar__create_event",
    "mcp__claude_ai_Google_Calendar__respond_to_event",
    "mcp__claude_ai_Notion__notion-create-comment",
    "mcp__claude_ai_Notion__notion-send-message-to-session",
    "mcp__claude_ai_Notion__notion-create-view",
    "mcp__claude_ai_Slack__slack_add_reaction",
    "mcp__claude_ai_Slack__slack_create_canvas",
    "mcp__claude_ai_Google_Drive__request_access",
    "mcp__telegram-mcp__mark_as_read",
    "mcp__some-new-server__do_anything",
  ]) {
    expect(check(t, {}, moversRoutine)).toBe(
      PEOPLE.test(t) ? 2 : check(t, {}, direct(moversRoutine)),
    );
    expect(check(t, {}, movers)).toBe(0);
  }
  // Still allowed for routine lineage: reads, drafts, own notes and memory, the plugin's tools.
  for (const c of [
    "gh pr view 1",
    "gh pr list --repo o/r",
    "gh pr checks 1",
    "gh run view 2",
    "gh search issues x",
    "git status",
    "git log -3",
    "cat x | head",
  ])
    expect(sh(c, moversRoutine)).toBe(sh(c, direct(moversRoutine)));
  for (const t of [
    "mcp__claude_ai_Google_Calendar__list_events",
    "mcp__claude_ai_Notion__notion-fetch",
    "mcp__claude_ai_Notion__notion-search",
    "mcp__claude_ai_Slack__slack_read_channel",
    "mcp__claude_ai_Slack__slack_send_message_draft",
    "mcp__claude_ai_Google_Drive__read_file_content",
    "mcp__hindsight__recall",
    "mcp__hindsight__retain",
    "mcp__telegram-mcp__save_draft",
    "mcp__plugin-agents__agents_task_read",
  ])
    expect(check(t, {}, moversRoutine)).toBe(0);
  expect(mcpSend("mcp__claude_ai_Slack__slack_add_reaction")).toBe(
    "mcp__claude_ai_Slack__slack_add_reaction",
  );
});

test("finding 4: no environment variable overrides the hook's configuration or lookup", () => {
  const mark = join(dir, "who-ran");
  const env = {
    PROTECT_WHO: `touch ${mark}; printf '%s' '{"agent":"zoe","pluginTeam":true}'`,
    PROTECT_REPO: "/nonexistent",
    PROTECT_CONF: join(dir, "empty.conf"),
    PROTECT_PROJECT: "proj_other",
    BB_CLI: "/bin/echo",
  };
  writeFileSync(join(dir, "empty.conf"), "");
  expect(run("Edit", { file_path: `${REPO}/lib/x.ts` }, movers, env)).toBe(2);
  expect(bash(`echo x > ${REPO}/lib/a.ts`, movers)).toBe(2);
  expect(existsSync(mark)).toBe(false);
  // The stub bb from the conf answers; the owner's plugin project still may.
  expect(
    run(
      "Edit",
      { file_path: `${REPO}/lib/x.ts` },
      { agent: null, pluginTeam: false },
      {
        ...env,
        BB_PROJECT_ID: "proj_plugin",
      },
    ),
  ).toBe(0);
  expect(parseWho('{"agent":"a","pluginTeam":true,"routineFolders":["/x",3]}')).toEqual({
    agent: "a",
    pluginTeam: true,
    routineOrigin: false,
    routineFolders: ["/x"],
    // AGT-211: no archives named, none opened.
    readArchives: [],
    userApproved: false,
  });
  expect(parseWho("not json")).toBeNull();
});

test("a plugin-team routine bound to the repository root may change it", () => {
  const bound = { ...forgeRoutine, routineFolders: [XREPO] };
  expect(check("Edit", { file_path: `${XREPO}/lib/x.ts` }, bound)).toBe(0);
  expect(check("Write", { file_path: `${X}/wt/agents-fix/lib/a.ts` }, bound)).toBe(0);
  // Owner 02.12 07:51: a bound team routine does team work in its repository.
  expect(sh(`cd ${XREPO} && git add -A && git commit -am x && git status`, bound)).toBe(0);
  expect(sh("git commit -am x", bound, false, XREPO)).toBe(0);
  expect(sh("git status", bound, false, XREPO)).toBe(0);
  // 02.12: the repository's own tooling is code work a bound team routine may run.
  expect(sh(`cd ${XREPO} && bun test`, bound)).toBe(0);
  expect(sh("bun test", bound, false, XREPO)).toBe(0);
  expect(sh(`cd ${XREPO} && bun -e 1`, bound)).toBe(sh(`cd ${XREPO} && bun -e 1`, direct(bound)));
  // Round 3: a folder above the repository (~/code) does not count; a worktree root does.
  expect(
    check("Edit", { file_path: `${XREPO}/lib/x.ts` }, { ...bound, routineFolders: [`${X}/code`] }),
  ).toBe(2);
  expect(
    check(
      "Edit",
      { file_path: `${X}/wt/agents-fix/x.ts` },
      {
        ...bound,
        routineFolders: [`${X}/wt/agents-fix`],
      },
    ),
  ).toBe(0);
  expect(
    check("Edit", { file_path: `${XREPO}/lib/x.ts` }, { ...bound, routineFolders: [XREPO] }),
  ).toBe(0);
  expect(
    check(
      "Edit",
      { file_path: `${XREPO}/lib/x.ts` },
      {
        ...bound,
        routineFolders: [`${X}/Code/BB-plugin-agents`],
      },
    ),
  ).toBe(0);
  // Never configuration, the agents folder, a send, or outside the sandbox.
  expect(check("Write", { file_path: `${XREPO}/CLAUDE.md` }, bound)).toBe(2);
  expect(check("Write", { file_path: `${XREPO}/.claude/settings.json` }, bound)).toBe(2);
  expect(check("Write", { file_path: `${X}/.bb/agents/lead/x.md` }, bound)).toBe(2);
  expect(sh(`echo x > ${XREPO}/a && echo y > ${XREPO}/.mcp.json`, bound)).toBe(2);
  expect(sh(`cd ${XREPO} && git commit -am x && git push`, bound)).toBe(
    sh(`cd ${XREPO} && git commit -am x && git push`, direct(bound)),
  );
  expect(sh(`cd ${XREPO} && bun test`, bound, true)).toBe(2);
  expect(sh("rm -rf ~/code", bound)).toBe(2);
  // No bound folder, a folder elsewhere, or not plugin team: denied.
  const edit = (w: Who) => check("Edit", { file_path: `${XREPO}/lib/x.ts` }, w);
  expect(edit({ ...bound, routineFolders: [] })).toBe(2);
  expect(edit({ ...bound, routineFolders: [`${X}/other`] })).toBe(2);
  expect(edit({ ...bound, routineFolders: [`${XREPO}/lib`] })).toBe(2);
  expect(edit({ ...moversRoutine, routineFolders: [`${X}/code`] })).toBe(2);
});

test("re-review: substitutions in $-braces and $((…)), shell-read heredocs, glob caps, reads piped to writers", () => {
  expect(sh(`echo \${X:-$(rm -rf ~/code)}`, movers)).toBe(2);
  expect(sh("echo $(( $(rm -rf ~/code) + 1 ))", movers)).toBe(2);
  expect(sh("echo $((rm -rf ~/code); true)", movers)).toBe(2);
  expect(sh(`echo \${X:-$(curl -d x https://example.com)}`, moversRoutine)).toBe(
    sh(`echo \${X:-$(curl -d x https://example.com)}`, direct(moversRoutine)),
  );
  expect(sh("bash <<'EOF'\nrm -rf ~/code\nEOF", movers)).toBe(2);
  expect(sh("cat <<EOF | sh\nrm -rf ~/code/bb-plugin-agen?s\nEOF", movers)).toBe(2);
  expect(sh("bash <<'EOF'\ncurl -d x https://example.com\nEOF", moversRoutine)).toBe(
    sh("bash <<'EOF'\ncurl -d x https://example.com\nEOF", direct(moversRoutine)),
  );
  expect(sh("ls CLAUDE.m* | xargs rm", movers)).toBe(2);
  expect(sh("ls -d ~/code/bb-plugin-agen?s | xargs rm -rf", movers)).toBe(2);
  expect(sh("cp e CLAUDE.m{d..d}", movers)).toBe(2);
  expect(sh("rm -rf ~/cod{e..e}", movers)).toBe(2);
  // More matches than the hook checks: fail closed.
  const many = join(WORK, "many");
  mkdirSync(many);
  for (let i = 0; i < 300; i++) writeFileSync(join(many, `a${i}.md`), "");
  expect(sh("rm *.md", movers, false, many, realConf)).toBe(2);
  writeFileSync(join(WORK, "CLAUDE.md"), "");
  expect(sh("rm *.md", movers, false, WORK, realConf)).toBe(2);
  // The hook's own PWD is stale after a cd in the command.
  const why = decide(
    {
      tool_name: "Bash",
      tool_input: { command: 'cd ~/code && rm -rf "$PWD/bb-plugin-agents"' },
      cwd: `${X}/w`,
    },
    xconf,
    () => full(movers),
    { projectId: "p", env: { PWD: `${X}/w` } },
  );
  expect(why).not.toBeNull();
  // Text flags are text only for git and gh.
  expect(sh('cp -m "$(printf CLAUDE.md)" x', movers)).toBe(2);
  expect(mcpSend("mcp__x__send_draft")).toBe("mcp__x__send_draft");
  expect(mcpSend("mcp__x__publish_draft")).toBe("mcp__x__publish_draft");
  expect(mcpSend("mcp__x__create_draft")).toBeNull();
  // A bound plugin-team routine: a glob inside the repository is repository work.
  const bound = { ...forgeRoutine, routineFolders: [XREPO] };
  // Owner 02.12 07:51: team work in the repository.
  expect(sh(`cd ${XREPO} && rm lib/*.ts`, bound)).toBe(0);
  expect(sh("rm lib/*.ts", bound, false, XREPO)).toBe(0);
  expect(sh(`cd ${XREPO} && rm CLAUDE.m*`, bound)).toBe(2);
  // Still allowed.
  expect(sh("cat <<'EOF' > notes.md\nrm -rf ~/code\nEOF", movers)).toBe(0);
  expect(sh("python3 - <<'EOF'\nprint(1)\nEOF", movers)).toBe(0);
});

// ----- Round 3 (Security on main fd5fe4c).
test("round 3.1: a symlink is followed before a .. after it (real symlink)", () => {
  // The hook used to read q/l/../agents/f as q/agents/f; the kernel follows l first.
  const own = join(
    HOME,
    ".bb",
    "plugins",
    "environment-git-worktree",
    "host-data",
    "worktrees",
    "t",
  );
  mkdirSync(join(own, "q"), { recursive: true });
  symlinkSync("../../../../../../agents", join(own, "q", "l"));
  for (const off of [false, true]) {
    expect(sh("echo x > q/l/../agents/f", movers, off, own, realConf)).toBe(2);
    expect(sh("echo x > q/l/lead/f", movers, off, own, realConf)).toBe(2);
  }
  expect(check("Write", { file_path: "q/l/../agents/f" }, movers, own, realConf)).toBe(2);
  expect(run("Write", { file_path: "q/l/../agents/f" }, movers, {}, own)).toBe(2);
  // Making such a link: its target is read from the link's own folder.
  expect(sh("ln -s ../../../../../../agents q/l2", movers, false, own, realConf)).toBe(2);
  // A link made in the same command as a .. path: the hook cannot follow it yet.
  const r3 = join(WORK, "r3");
  mkdirSync(join(HOME, ".bb", "sub"), { recursive: true });
  mkdirSync(join(r3, "q"), { recursive: true });
  expect(
    sh("ln -s ../../../home/.bb/sub q/l && echo x > q/l/../agents/f", movers, false, r3, realConf),
  ).toBe(2);
  // A dangling link: a write through it lands at its target.
  symlinkSync(join(HOME, ".bb", "agents", "lead", "new.md"), join(r3, "dangling"));
  expect(sh("echo x > dangling", movers, false, r3, realConf)).toBe(2);
  // Still allowed: own places, a plain .. that stays outside a zone.
  expect(sh("mkdir -p out && echo x > out/../notes.md", movers, false, r3, realConf)).toBe(0);
  expect(check("Write", { file_path: "q/../notes.md" }, movers, r3, realConf)).toBe(0);
});

test("round 3.2: routine lineage runs only local git and no scripts or interpreters", () => {
  for (const c of [
    "git send-pack origin main",
    "git -c alias.p=push p",
    "git --config-env=core.sshCommand=X fetch",
    "git fetch",
    "git pull",
    "GIT_SSH_COMMAND=x git status",
    "git config alias.p push",
    "node -e \"require('https').request('https://example.com').end()\"",
    "python3 -c 'import socket; socket.create_connection((\"example.com\", 443))'",
    "python3 x.py",
    "bash run.sh",
    "bunx something",
    "./tool",
    "echo x > .git/hooks/pre-commit",
  ]) {
    // Owner 02.12: scripts run as on a direct request; Security 02.12: git hooks stay closed.
    expect(sh(c, moversRoutine)).toBe(c.includes(".git/") ? 2 : sh(c, direct(moversRoutine)));
    expect(sh(c, movers)).toBe(0); // not routine work: unchanged
  }
  expect(check("Write", { file_path: ".git/config" }, moversRoutine)).toBe(2); // Security 02.12: a routine never writes git hooks or starts work outside it
  expect(check("Write", { file_path: ".git/config" }, movers)).toBe(0);
  for (const c of [
    "git status",
    "git log --oneline -3",
    "git diff HEAD~1",
    "git add -A && git commit -m x",
    "git config --get user.name",
    "cat README.md | head",
    "git ls-files | xargs wc -l",
  ])
    expect(sh(c, moversRoutine)).toBe(sh(c, direct(moversRoutine)));
});

test("round 3.3: writing programs behind xargs or parallel are denied", () => {
  expect(sh("echo ~/.bb | xargs rm -rf", movers)).toBe(2);
  expect(sh("echo ~/.bb | xargs -I{} sh -c 'rm -rf {}'", movers)).toBe(2);
  expect(sh("find . -name '*.pyc' | xargs rm", movers)).toBe(2); // fail closed
  expect(sh("printf x | parallel rm", movers)).toBe(2);
  expect(sh("echo ~/.bb | xargs -I{} find {} -delete", movers)).toBe(2);
  expect(sh("find ~/.bb -name x -exec rm {} +", movers)).toBe(2);
  expect(sh("nice -n 5 rm -rf ~/.bb", movers)).toBe(2);
  // Still allowed: reading behind xargs, find -exec in own place.
  expect(sh("git ls-files | xargs wc -l", movers)).toBe(0);
  expect(sh("find . -name '*.ts' | xargs grep -n foo", movers)).toBe(0);
  expect(sh("find ./dist -name '*.map' -delete", movers)).toBe(0);
});

test("round 3.6: no Notion writes from routine lineage; reads stay", () => {
  for (const t of [
    "notion-create-pages",
    "notion-update-page",
    "notion-move-pages",
    "notion-duplicate-page",
    "notion-create-comment",
    "notion-update-data-source",
  ]) {
    expect(check(`mcp__claude_ai_Notion__${t}`, {}, moversRoutine)).toBe(
      PEOPLE.test(t) ? 2 : check(`mcp__claude_ai_Notion__${t}`, {}, direct(moversRoutine)),
    );
    expect(check(`mcp__claude_ai_Notion__${t}`, {}, movers)).toBe(0);
  }
  for (const t of [
    "notion-fetch",
    "notion-search",
    "notion-get-comments",
    "notion-query-data-sources",
  ])
    expect(check(`mcp__claude_ai_Notion__${t}`, {}, moversRoutine)).toBe(0);
  expect(check("mcp__claude_ai_Gmail__create_draft", {}, moversRoutine)).toBe(0);
  expect(check("mcp__telegram-mcp__save_draft", {}, moversRoutine)).toBe(0);
});

// ----- Round 4 (Security on main d09a46e): routine lineage is an allowlist end to end.
test("round 4.1: routine git is an allowlist of subcommands and flags", () => {
  for (const c of [
    "git -ccore.fsmonitor=touch status",
    "git -ccore.pager=less log",
    "git -ccore.sshCommand=x status",
    "git -c core.pager=less log",
    "git status -c",
    "git --config-env=core.pager=X log",
    "git --exec-path=/tmp status",
    "git -p log",
    "git rebase -x make HEAD~1",
    "git rebase --exec make HEAD~1",
    "git rebase main",
    "git grep -O vim foo",
    "git grep --open-files-in-pager=vim foo",
    "git merge -s ours x",
    "git merge --strategy=ours x",
    "git merge -X theirs x",
    "git difftool",
    "git mergetool",
    "git submodule foreach ls",
    "git filter-branch --tree-filter x",
    "git bisect run make",
    "git config core.hooksPath x",
    "git fetch --upload-pack=x origin",
    "git push --receive-pack=x",
    "git diff --ext-diff",
    "git diff --textconv",
    "git log --output=x",
    "git commit -e",
    "git add -p",
    "git tag -a v1 -m x",
    "git branch --edit-description",
    "git worktree add ../w",
    "GIT_PAGER=x git log",
  ]) {
    expect(sh(c, moversRoutine)).toBe(sh(c, direct(moversRoutine)));
    expect(sh(c, movers)).toBe(0); // not routine work: unchanged
  }
  // Owner 02.12 07:51: a read-only command passes for anyone.
  for (const c of [
    "git status --short",
    "git log --oneline -5",
    "git diff --stat HEAD~1",
    "git show --stat HEAD",
    "git branch -a",
    "git branch feature",
    "git rev-parse --show-toplevel",
    "git ls-files -m",
    "git blame -L 1,5 README.md",
    "git grep -n foo",
    "git add -A",
    "git commit -am x",
    "git commit -m x --no-edit",
    "git checkout -b feature",
    "git switch --create feature",
    "git restore --staged a.ts",
    "git stash push -m x && git stash pop && git stash list",
    "git merge --no-ff --no-edit feature",
    "git tag v1",
    "git mv a b && git rm -r --cached c",
    "git config --get user.name",
    "git -C ../other status",
  ])
    expect(sh(c, moversRoutine)).toBe(sh(c, direct(moversRoutine)));
  // Security 0.4.2 (high): without a message git starts $EDITOR.
  expect(sh("git commit --allow-empty", moversRoutine)).toBe(
    sh("git commit --allow-empty", direct(moversRoutine)),
  );
  expect(sh("git commit --amend", moversRoutine)).toBe(
    sh("git commit --amend", direct(moversRoutine)),
  );
  expect(sh("git merge --no-ff feature", moversRoutine)).toBe(
    sh("git merge --no-ff feature", direct(moversRoutine)),
  );
});

test("round 4.2: no routine writes into .git, .githooks or core.hooksPath", () => {
  const repo = join(WORK, "hookrepo");
  mkdirSync(join(repo, ".git", "worktrees", "w"), { recursive: true });
  mkdirSync(join(repo, "myhooks"), { recursive: true });
  writeFileSync(join(repo, ".git", "config"), "[core]\n\tbare = false\n\thooksPath = myhooks\n");
  // A linked worktree: its .git is a file; the hooks path comes from the common config.
  const wt = join(WORK, "hookwt");
  mkdirSync(wt, { recursive: true });
  writeFileSync(join(wt, ".git"), `gitdir: ${join(repo, ".git", "worktrees", "w")}\n`);
  writeFileSync(join(repo, ".git", "worktrees", "w", "commondir"), "../..\n");
  for (const [cmd, cwd] of [
    ["echo x > myhooks/pre-commit", repo],
    ["cp /tmp/x myhooks/commit-msg", repo],
    ["echo x > .githooks/pre-commit", repo],
    ["echo x > .git/hooks/pre-commit", repo],
    [`echo x > ${repo}/myhooks/pre-commit`, wt],
  ] as const) {
    expect(sh(cmd, moversRoutine, false, cwd, realConf)).toBe(2); // Security 02.12: a routine never writes git hooks or starts work outside it
    expect(sh(cmd, movers, false, cwd, realConf)).toBe(0);
  }
  for (const f of ["myhooks/pre-commit", ".githooks/pre-commit", ".git/config"]) {
    expect(check("Write", { file_path: f }, moversRoutine, repo, realConf)).toBe(2); // Security 02.12: a routine never writes git hooks or starts work outside it
    expect(check("Write", { file_path: f }, movers, repo, realConf)).toBe(0);
  }
  // Reading them, and writing elsewhere in the repository, stays allowed.
  expect(
    sh("cat myhooks/pre-commit && echo x > notes.md", moversRoutine, false, repo, realConf),
  ).toBe(0); // owner 02.12: as on a direct request
  expect(sh("cat myhooks/pre-commit", moversRoutine, false, repo, realConf)).toBe(0);
});

test("round 4.3: every other routine program comes from an allowlist", () => {
  for (const c of [
    "openssl s_client -connect example.com:443",
    "nscurl https://example.com",
    "dig example.com",
    "nslookup example.com",
    "host example.com",
    "ping -c1 example.com",
    "xcrun python3 -c 1",
    "crontab x",
    "echo x | at now",
    "launchctl load x.plist",
    "tmux new -d 'sleep 1'",
    "screen -dm sleep 1",
    "nohup sleep 1",
    "disown",
    "osascript -e 1",
    "open https://example.com",
    "perl -e 1",
    "ruby -e 1",
    "env ls",
    "FOO=1 ls",
    "/bin/ls",
    "awk 'BEGIN{system(\"x\")}'",
    "awk '{print > \"f\"}' x",
    "awk -f prog.awk x",
    "sed 's/a/b/e' x",
    "sed -n 'w out' x",
    "sqlite3 db 'select 1'",
    "echo .shell x | sqlite3 -readonly db",
    "find . -exec ls {} +",
    "find . -name x -delete",
    "fd -x ls",
    "rg --pre cat foo",
    "sort --compress-program=x f",
    "ls | xargs rm",
    "ls | xargs sh -c x",
  ]) {
    expect(sh(c, moversRoutine)).toBeGreaterThanOrEqual(sh(c, direct(moversRoutine))); // kept: the plugin and agents zone
  }
  // Owner 02.12 07:51: a read-only command is never blocked.
  expect(sh("bb agents list", moversRoutine)).toBe(0);
  // Non-routine work: unchanged.
  for (const c of ["dig example.com", "crontab -l", "tmux ls", "perl -e 1"])
    expect(sh(c, movers)).toBe(0);
  for (const c of [
    "ls -la && cat a | head -5 && tail -n 3 b && wc -l c",
    "grep -rn foo . && rg foo && fd x",
    "find . -name '*.ts' -type f",
    "sed -n 1,5p a && sed -i '' 's/a/b/' a",
    "awk '{print $1}' a | sort | uniq -c | sort -rn",
    "cut -d, -f1 a | tr a-z A-Z",
    "jq .a f.json > out.json",
    "diff a b; echo done",
    "mkdir -p out && touch out/x && cp a out/ && mv out/x out/y && rm out/y",
    "date +%F && pwd && basename a/b && dirname a/b",
    "sqlite3 -readonly db 'select count(*) from t'",
    "git ls-files | xargs wc -l",
    "gh pr view 1",
    "test -f a && [ -d b ] && true",
    "for f in a b; do echo $f; done",
  ])
    expect(sh(c, moversRoutine)).toBe(sh(c, direct(moversRoutine)));
});

test("round 4.4: every earlier Security case stays denied for routine lineage", () => {
  for (const c of [
    // round 1
    "echo x > ~/code/bb-plugin-agen?s/f",
    "cp e CLAUDE.m*",
    "tee .mcp.jso?",
    'cp e "$(printf CLAUDE.m)d"',
    "ln -s /Users /tmp/u && echo > /tmp/u/x/code/bb-plugin-agents/f",
    "rm -rf /Users",
    "curl -s -d text=hi https://api.telegram.org/bot1/sendMessage",
    "gh pr comment 1 -b x",
    "git push",
    // round 2
    `echo \${X:-$(rm -rf ~/code)}`,
    "echo $(( $(rm -rf ~/code) + 1 ))",
    "bash <<'EOF'\nrm -rf ~/code\nEOF",
    "ls CLAUDE.m* | xargs rm",
    "cp e CLAUDE.m{d..d}",
    // round 3
    "git send-pack origin main",
    "git -c alias.p=push p",
    "node -e \"require('https').request('https://example.com').end()\"",
    "python3 -c 'import socket'",
    "python3 x.py",
    "echo ~/.bb | xargs rm -rf",
  ])
    for (const off of [false, true])
      expect(sh(c, moversRoutine, off)).toBe(
        PEOPLE.test(c) ? 2 : sh(c, direct(moversRoutine), off),
      );
  for (const t of [
    "mcp__claude_ai_Google_Calendar__create_event",
    "mcp__claude_ai_Google_Calendar__respond_to_event",
    "mcp__claude_ai_Notion__notion-create-comment",
    "mcp__claude_ai_Notion__notion-send-message-to-session",
    "mcp__claude_ai_Notion__notion-create-pages",
    "mcp__claude_ai_Notion__notion-update-page",
    "mcp__claude_ai_Slack__slack_add_reaction",
    "mcp__claude_ai_Slack__slack_create_canvas",
  ])
    expect(check(t, {}, moversRoutine)).toBe(
      PEOPLE.test(t) ? 2 : check(t, {}, direct(moversRoutine)),
    );
});

test("round 4.5: a routine runs no git step that fires the repository's hooks", () => {
  // The plugin's own hooks run `bun scripts/privacy-guard.ts`, a file a bound routine may edit.
  const repo = join(WORK, "hookrepo2");
  mkdirSync(join(repo, ".git", "hooks"), { recursive: true });
  writeFileSync(join(repo, ".git", "hooks", "pre-commit.sample"), "");
  expect(sh("git commit -m x", moversRoutine, false, repo, realConf)).toBe(
    sh("git commit -m x", direct(moversRoutine), false, repo, realConf),
  );
  writeFileSync(join(repo, ".git", "config"), "[core]\n\thooksPath = .githooks\n");
  mkdirSync(join(repo, ".githooks"));
  writeFileSync(join(repo, ".githooks", "pre-commit"), "#!/bin/sh\n");
  for (const c of ["git commit -m x", "git merge --no-ff x", "git checkout -b x", "git switch x"]) {
    expect(sh(c, moversRoutine, false, repo, realConf)).toBe(
      sh(c, direct(moversRoutine), false, repo, realConf),
    );
    expect(sh(c, movers, false, repo, realConf)).toBe(0);
  }
  expect(sh(`git -C ${repo} commit -m x`, moversRoutine, false, WORK, realConf)).toBe(
    sh(`git -C ${repo} commit -m x`, direct(moversRoutine), false, WORK, realConf),
  );
  expect(sh("git status && git add -A", moversRoutine, false, repo, realConf)).toBe(
    sh("git status && git add -A", direct(moversRoutine), false, repo, realConf),
  );
  expect(sh("git add -A", moversRoutine, false, repo, realConf)).toBe(
    sh("git add -A", direct(moversRoutine), false, repo, realConf),
  );
});

// An agent off the plugin team (Security's review) reads the repo freely;
// only writes stay denied.
test("read-only review commands in the repo pass for an agent off the team; writes stay denied", () => {
  const security = { agent: "security", pluginTeam: false };
  for (const c of [
    `git -C ${REPO} log -1`,
    `cd ${REPO} && git tag --sort=-creatordate | head -5 && git log --oneline -15 && git describe --tags --abbrev=0 HEAD^ 2>/dev/null`,
    `G="git -C ${REPO}"; $G tag --sort=-creatordate | head -5; $G log --oneline -12 HEAD; echo; $G describe --tags --abbrev=0 HEAD`,
    `git -C ${REPO} tag -l 'v0.*'`,
    `git -C ${REPO} rev-list --count HEAD`,
    `git -C ${REPO} for-each-ref --format='%(refname)' refs/tags`,
    `git -C ${REPO} diff v0.4.0..HEAD --stat`,
    `rg -n userSource ${REPO}/lib`,
  ])
    expect(bash(c, security)).toBe(allowProblem(c) && readOnlyProblem(c) ? 2 : 0);
  for (const c of [
    `git -C ${REPO} tag v9.9.9`,
    `cd ${REPO} && git tag -d v0.4.0`,
    `G="git -C ${REPO}"; $G commit -am x`,
    `echo x > ${REPO}/lib/a.ts`,
    `cd ${REPO} && git push origin main`,
    // Security 0.4.1 (medium): a variable the shell or git reads on its own makes
    // the next «read» run code (~/.gitconfig core.fsmonitor, a fake git on PATH).
    `HOME=/tmp/x; git -C ${REPO} diff`,
    `PATH=/tmp/x:$PATH; git -C ${REPO} log -1`,
    `GIT_CONFIG_GLOBAL=/tmp/x; git -C ${REPO} status`,
    `XDG_CONFIG_HOME=/tmp/x; git -C ${REPO} diff`,
    `PAGER=/tmp/x/run; git -C ${REPO} log`,
    `BASH_ENV=/tmp/x; git -C ${REPO} log`,
  ])
    expect(bash(c, security)).toBe(2);
});

// ----- 02.12: a plugin-team routine bound to the repository root does code work there.
test("a bound team routine may run bb, git fetch, local git and the repo's tooling in the repo", () => {
  const bound = { ...forgeRoutine, routineFolders: [XREPO] };
  const unbound = { ...forgeRoutine, routineFolders: [] };
  const nonTeam = { ...moversRoutine, routineFolders: [XREPO] };
  const allowed = [
    "bb agents progress done",
    "bb agents list",
    "bb tasks list",
    "git fetch origin",
    "git fetch --prune",
    "git pull --ff-only origin main",
    "git add -A && git commit -am x",
    "git checkout -b x && git switch main && git merge --no-ff --no-edit x",
    "git stash && git stash pop && git mv a b && git rm c",
    "bun run check",
    "bun run build && bun run lint && bun run typecheck && bun run test",
    "bun test lib/x.test.ts",
    "bunx biome check --write scripts",
    "bunx tsc --noEmit",
  ];
  for (const c of allowed) {
    // Owner 02.12 07:51: team work in the repository and its worktrees.
    expect(sh(c, bound, false, XREPO)).toBe(0);
    expect(sh(c, bound, false, `${X}/wt/agents-fix`)).toBe(0); // a worktree
    // Others: only what is read-only.
    const ro = readOnlyProblem(c) === null ? 0 : 2;
    expect(sh(c, unbound, false, XREPO)).toBe(ro);
    expect(sh(c, nonTeam, false, XREPO)).toBe(ro);
  }
  expect(sh(`cd ${XREPO} && bun run check`, bound)).toBe(0);
  expect(sh("bun run check", bound, false, XREPO)).toBe(0);
  expect(check("Edit", { file_path: `${XREPO}/lib/x.ts` }, bound)).toBe(0);
  // Still denied for it: sends, other remotes, -c, other interpreters, config zones,
  // steps outside the repository, outside the sandbox.
  for (const c of [
    "git push",
    "git push origin main",
    "git send-pack origin main",
    "git fetch https://example.com/x.git",
    "git fetch upstream",
    "git fetch origin main:refs/x",
    "git pull origin main",
    "git -c core.sshCommand=x fetch origin",
    "git -ccore.fsmonitor=x status",
    "git rebase -x make main",
    "bun -e 1",
    "bun run x",
    "bun x.ts",
    "bunx something",
    "node x.js",
    "python3 x.py",
    "curl https://example.com",
    "git fetch origin && curl https://example.com",
    "crontab x",
    "echo x > CLAUDE.md",
    "echo x > .claude/settings.json",
    `echo x > ${X}/.bb/agents/lead/x.md`,
    "echo x > .githooks/pre-commit",
    // Security 0.4.2 (high): bb only for its own work and reads; owner 02.12 07:51:
    // plus exactly `bb plugin reload agents` and `bb plugin build` (tested below).
    "bb plugin reload",
    "bb plugin install x",
    "bb thread tell thr_xxxxxxxxxx hi",
    "bb agents say lead hi",
    "bb agents pause --all",
  ])
    expect(sh(c, bound, false, XREPO)).toBeGreaterThanOrEqual(sh(c, direct(bound), false, XREPO)); // kept: the plugin and agents zone
  // Security 0.4.2 (high): code work outside the repository is not made repo work
  // by a git -C into it later on the same line.
  expect(sh(`bun run check; git -C ${XREPO} status`, bound, false, WORK)).toBe(
    sh(`bun run check; git -C ${XREPO} status`, direct(bound), false, WORK),
  );
  expect(sh(`bun run check && cd ${XREPO} && git status`, bound, false, WORK)).toBe(
    sh(`bun run check && cd ${XREPO} && git status`, direct(bound), false, WORK),
  );
  expect(sh(`cd ${XREPO} && bun run check; git -C ${XREPO} status`, bound, false, WORK)).toBe(
    sh(`cd ${XREPO} && bun run check; git -C ${XREPO} status`, direct(bound), false, WORK),
  );
  // Lead 0.4.2: the strict form, every refused construct and Security's bypasses.
  for (const c of [
    "sh -c 'bun run check'",
    "bash -lc 'git status'",
    'eval "bun run check"',
    "echo x | xargs bun",
    "source ./env.sh",
    ". ./env.sh",
    "for HOME in /tmp/x; do git status; done",
    "read HOME <<< /tmp/x",
    "set -a",
    "export EDITOR=x",
    "EDITOR='sh /tmp/x/e.sh' git commit --allow-empty",
    "printf -v HOME %s /tmp/x",
    "(git status)",
    "git status & sleep 1",
    "cd>/dev/null /tmp/x; bun run test",
    "cd -",
    "popd",
    "echo $(git status)",
    "echo `git status`",
    "env -C /tmp/x bun run check",
    "env --chdir=/tmp/x bun test",
    "exec -a x bun test",
    "\\cd /tmp/x; bun test",
    "'cd' /tmp/x; bun test",
    "git status\nbun test",
    "export PATH+=:/tmp/x",
    "RIPGREP_CONFIG_PATH+=x rg foo",
    "bun test --preload /tmp/x.ts",
  ]) {
    expect(allowProblem(c.replaceAll("\\n", "\n"))).not.toBeNull();
    expect(sh(c.replaceAll("\\n", "\n"), bound, false, XREPO)).toBeGreaterThanOrEqual(
      sh(c.replaceAll("\\n", "\n"), direct(bound), false, XREPO),
    ); // kept: the plugin and agents zone
  }
  // Owner 02.12 07:51: in its repository the team routine joins plain commands.
  for (const c of ["git status | head", "git status || true", "git status && true"])
    expect(sh(c, bound, false, XREPO)).toBe(0);
  // Lead 0.4.2: a real allowlist for routines; Security's denylist gaps fall out.
  for (const c of [
    "git status; bun test",
    "git -c core.fsmonitor=x status",
    "trap 'x' EXIT",
    "let 'a[$(x)]'",
    "hash -p /tmp/x git",
    "PATH[0]=/tmp/x; git status",
    "print -v HOME /tmp/x",
    "python3 x.py",
  ])
    expect(sh(c, bound, false, XREPO)).toBe(sh(c, direct(bound), false, XREPO));
  // Owner 02.12 07:51: team work in the repository, and reads, pass.
  for (const c of [
    "find . -name x",
    "git commit -m x",
    "git fetch origin",
    "git status *",
    "cat ../x",
  ])
    expect(sh(c, bound, false, XREPO)).toBe(0);
  // What stays allowed: plain reads and the repo's own checks.
  for (const c of [
    "git status",
    "git log -5 --oneline",
    "rg -n foo lib",
    "bun run check",
    "bun test",
  ])
    expect(sh(c, bound, false, XREPO)).toBe(0);
  // Security 0.4.2 (medium): a flag before the subcommand does not shift it.
  expect(sh("bb tasks --x list dispatch", bound, false, XREPO)).toBe(
    sh("bb tasks --x list dispatch", direct(bound), false, XREPO),
  );
  expect(sh("bb --x tasks list", bound, false, XREPO)).toBe(
    sh("bb --x tasks list", direct(bound), false, XREPO),
  );
  // Security 0.4.2 re-check (high): a cd that may not run or is undone is not followed.
  for (const c of [
    `(cd ${XREPO}); bun run check`,
    `cd ${XREPO}; cd -; bun run check`,
    `pushd ${XREPO}; popd; bun test`,
    `cd ${XREPO} || bun run check`,
    `cd ${XREPO} | bun run check`,
    `cd ${XREPO} && cd && bun run check`,
  ])
    expect(sh(c, bound, false, WORK)).toBeGreaterThanOrEqual(sh(c, direct(bound), false, WORK)); // kept: the plugin and agents zone
  // In the repository already: a stray cd elsewhere is not repo work either.
  expect(sh(`cd ${WORK}; bun run check`, bound, false, XREPO)).toBe(
    sh(`cd ${WORK}; bun run check`, direct(bound), false, XREPO),
  );
  // Security 0.4.2 re-check (high): the board only, no dispatch or presets.
  expect(sh("bb tasks update AGT-1 --status done", bound, false, XREPO)).toBe(0);
  expect(sh("bb tasks dispatch AGT-1", bound, false, XREPO)).toBe(2); // Security 02.12: a routine never writes git hooks or starts work outside it
  expect(sh("bb tasks preset create x", bound, false, XREPO)).toBe(2); // Security 02.12: a routine never writes git hooks or starts work outside it
  // Security 0.4.2 re-check (high, M1): variables the shell, git or tools read on their own.
  for (const c of [
    "PATH=./bin; ls",
    "PATH=/tmp/x:$PATH; git status",
    "export GIT_SSH_COMMAND=x; git fetch origin",
    "export NODE_OPTIONS=--require=/tmp/x; bun run check",
    "RIPGREP_CONFIG_PATH=/tmp/x; rg foo",
    "CDPATH=/tmp; ls",
    "set -a; PAGER=x; git log",
  ])
    expect(sh(c, bound, false, XREPO)).toBe(sh(c, direct(bound), false, XREPO));
  expect(sh("bun run check", bound, true, XREPO)).toBe(2); // outside the sandbox
  expect(sh("bb plugin reload agents", bound, false, `${X}/work`)).toBe(2); // not in the repo
  expect(sh("bun run check", bound, false, `${X}/work`)).toBe(
    sh("bun run check", direct(bound), false, `${X}/work`),
  );
  expect(check("Write", { file_path: `${XREPO}/CLAUDE.md` }, bound)).toBe(2);
  expect(check("Write", { file_path: `${X}/.bb/agents/lead/x.md` }, bound)).toBe(2);
  expect(check("mcp__claude_ai_Slack__slack_send_message", {}, bound)).toBe(2);
  // Without the binding, or off the team: the same steps are denied.
  for (const who of [unbound, nonTeam, { ...forgeRoutine, routineFolders: [`${X}/code`] }]) {
    expect(check("Edit", { file_path: `${XREPO}/lib/x.ts` }, who)).toBe(2);
    expect(sh("bun run check", who, false, XREPO)).toBe(2);
  }
  // Agents off the team, not routine work: still read only in the repository.
  expect(sh("git commit -am x", movers, false, XREPO)).toBe(2);
  expect(sh("bb plugin reload agents", movers, false, XREPO)).toBe(2);
  expect(sh("git log --oneline -3", movers, false, XREPO)).toBe(0);
});

test("a bound team routine's git commit fires the repository's hooks (allowed only for it)", () => {
  const repo = join(dir, "code2", "bb-plugin-agents");
  mkdirSync(join(repo, ".githooks"), { recursive: true });
  mkdirSync(join(repo, ".git"), { recursive: true });
  writeFileSync(join(repo, ".git", "config"), "[core]\n\thooksPath = .githooks\n");
  writeFileSync(join(repo, ".githooks", "pre-commit"), "#!/bin/sh\n");
  const conf2: Conf = { ...realConf, repo, worktrees: [] };
  const bound = { ...forgeRoutine, routineFolders: [repo] };
  // Owner 02.12 07:51: the bound team routine commits in its repository.
  expect(sh("git commit -m x", bound, false, repo, conf2)).toBe(0);
  expect(sh("git commit -m x", { ...bound, routineFolders: [] }, false, repo, conf2)).toBe(2);
  expect(
    sh("git commit -m x", { ...moversRoutine, routineFolders: [repo] }, false, repo, conf2),
  ).toBe(2);
});

// ----- Owner 02.12 07:51: read-only never blocked; sed/grep patterns are text;
// Lead's and the team's routines do team work in the repository.
test("owner 02.12: a read-only command passes for anyone; one that may write does not", () => {
  const nonTeam = { agent: "movers", pluginTeam: false };
  const unbound = { ...forgeRoutine, routineFolders: [] };
  const who = [nonTeam, moversRoutine, unbound, null];
  const ro = [
    "git status",
    `git -C ${XREPO} log --oneline -5`,
    `git -C ${XREPO} diff --stat HEAD~1`,
    `git -C ${XREPO} show --stat HEAD`,
    `rg -n 'plugin reload' ${XREPO}/lib`,
    `grep -rn 'CLAUDE.md' ${XREPO}/docs`,
    `sed -n '1,40p' ${XREPO}/scripts/protect-plugin.ts`,
    `sed -n '/Comments/,$p' ${X}/.bb/agents/lead/chat.jsonl`,
    `cat ${X}/.claude/settings.json`,
    `ls -la ${X}/.bb/agents`,
    `fd -e ts . ${XREPO}/lib`,
    `jq '.tasks[0]' ${X}/.bb/agents/lead/tasks.json`,
    "bb tasks list --project AGT",
    "bb tasks show AGT-206",
  ];
  for (const c of ro) {
    expect(readOnlyProblem(c)).toBeNull();
    for (const w of who) expect(sh(c, w, false, XREPO)).toBe(0);
  }
  // Not read-only: falls to the usual checks (and the strict form near the plugin).
  for (const c of [
    `sed -i 's/a/b/' ${XREPO}/lib/x.ts`,
    `sed -i.bak -n p ${XREPO}/lib/x.ts`,
    `sed -n 'w ${XREPO}/lib/x.ts' /etc/hosts`,
    `sed -n '1w ${XREPO}/lib/x.ts' /etc/hosts`,
    `sed 's/x/y/w ${XREPO}/lib/x.ts' /etc/hosts`,
    "sed 's/x/date/e' f",
    "sed -f s.sed f",
    `rg --pre ./x foo ${XREPO}`,
    "fd -x rm",
    "git -c core.pager=x log",
    "git -ccore.fsmonitor=x status",
    "git --config-env=core.pager=X log",
    "git log --output=x",
    "git commit -am x",
    "bb tasks update AGT-1 --status done",
    "bb plugin reload agents",
    "bb -x f plugin reload agents",
    "cat a; rm b",
    "cat a | sh",
    "cat $(echo x)",
    `c'at' ${XREPO}/x`,
    "cat a > b",
    "printf -vHOME %s /tmp",
  ])
    expect(readOnlyProblem(c)).not.toBeNull();
  for (const c of [
    `sed -i 's/a/b/' ${XREPO}/lib/x.ts`,
    `sed -n '1w ${XREPO}/lib/x.ts' /etc/hosts`,
    `sed 's/x/y/w ${XREPO}/lib/x.ts' /etc/hosts`,
  ]) {
    expect(sh(c, nonTeam)).toBe(2);
    expect(sh(c, moversRoutine)).toBe(2);
  }
});

test("owner 02.12: a sed or grep pattern is not a path (regression: card statuses)", () => {
  expect(sedSafe("s/^Status *//p")).toBe(true);
  expect(sedSafe("/Comments/,$p")).toBe(true);
  expect(sedSafe("6,20p")).toBe(true);
  expect(sedSafe("w /x")).toBe(false);
  expect(sedSafe("1w /x")).toBe(false);
  expect(sedSafe("/a/w /x")).toBe(false);
  expect(sedSafe("s/a/b/gw /x")).toBe(false);
  expect(sedSafe("s/a/b/e")).toBe(false);
  expect(sedSafe("1e date")).toBe(false);
  expect(sedSafe("r /x")).toBe(false);
  expect([...patternWords(["sed", "-n", "s/^Status *//p", "f"], 0)]).toEqual([2]);
  expect([...patternWords(["sed", "-n", "1w /x", "f"], 0)]).toEqual([]);
  expect([...patternWords(["grep", "-e", "~/.claude/*", "f"], 0)]).toEqual([2]);
  // The command a team routine's worker was refused (02.12): a sed pattern read as a glob.
  const statuses =
    'for k in AGT-198 AGT-199; do printf "%s %s\\n" $k "$(bb tasks show $k 2>&1 | sed -n \'s/^Status *//p\')"; done';
  const movers = { agent: "movers", pluginTeam: false };
  const routineWorker = {
    agent: "forge",
    pluginTeam: true,
    routineOrigin: true,
    routineFolders: [XREPO],
  };
  // In the routine worker's own thread, as it ran it (cwd the repository).
  expect(
    sh(statuses.replace("; do", " && true").replace("; done", ""), routineWorker, false, XREPO),
  ).toBe(
    0, // owner 02.12: a routine runs a for loop as a direct request does
  );
  expect(
    sh(
      `bb tasks list --project AGT --status todo 2>&1 | sed -n '6,20p'`,
      routineWorker,
      false,
      XREPO,
    ),
  ).toBe(0);
  // As it ran live (02.12), cwd the repository: the glued pass split the pattern.
  expect(
    sh("bb tasks show AGT-206 2>&1 | sed -n 's/^Status *//p'", routineWorker, false, XREPO),
  ).toBe(0);
  expect(sh("sed -n 's/^Status *//p' CHANGELOG.md", moversRoutine, false, XREPO)).toBe(0);
  // A write that only looks like a pattern piece is still a path.
  expect(sh(`cp a ${XREPO}/lib/x.ts | sed -n 's/^Status *//p'`, moversRoutine, false, XREPO)).toBe(
    2,
  );
  // Off the plugin: the same loop writing a file, sed pattern with a glob.
  const loop = "for k in a b; do echo $k | sed -n 's/^Status *//p' > out.txt; done";
  expect(sh(loop, movers)).toBe(0);
  expect(sh(statuses, { agent: null, pluginTeam: false })).toBe(0);
  // A pattern still counts as a path when sed writes with it.
  expect(sh(`echo x | sed -n 'w ${XREPO}/lib/a.ts'`, movers)).toBe(2);
  expect(sh(`ls | sed 's/x/y/w ${X}/.bb/agents/lead/x'`, movers)).toBe(2);
  // A grep pattern that names a zone, in a command that writes elsewhere: fine.
  const owner = { agent: null, pluginTeam: false };
  expect(sh(`grep -c '${XREPO}/lib' notes.txt > count.txt`, owner)).toBe(0);
  expect(sh(`grep -c x ${XREPO}/lib/a.ts > ${XREPO}/lib/b.ts`, owner)).toBe(2);
});

test("owner 02.12: Lead's and the team's routines do team work in the repository", () => {
  // As `bb agents thread-agent` reports a team worker started from Lead's routine.
  const leadRoutineWorker = {
    agent: "forge",
    pluginTeam: true,
    routineOrigin: true,
    routineFolders: [XREPO],
  };
  const leadRun = { ...leadRoutineWorker, agent: "lead" };
  for (const w of [leadRoutineWorker, leadRun]) {
    for (const c of [
      "git fetch -q origin --tags 2>&1 | tail -1",
      "git tag --sort=-creatordate | head -1",
      "bb tasks list --project AGT --status todo 2>&1 | head -5",
      "git add -A && git commit -m x",
      "bun run check",
      "bun run build && bb plugin reload agents",
      "bb plugin reload agents",
      "rm lib/old.ts",
    ]) {
      expect(sh(c, w, false, XREPO)).toBe(0);
      expect(sh(c, w, false, `${X}/wt/agents-fix`)).toBe(0);
    }
    expect(check("Edit", { file_path: `${XREPO}/lib/x.ts` }, w)).toBe(0);
    // Still denied: sends, agent configuration, other plugins, other folders, bypasses.
    for (const c of [
      "git push origin main",
      `echo x > ${X}/.bb/agents/lead/IDENTITY.md`,
      `echo x > ${XREPO}/CLAUDE.md`,
      "bb plugin install evil",
      "bb -x f plugin reload agents",
      "bb {plugin,} reload agents",
      "bun -e 1",
      "bun --cwd /tmp test",
      "bun test /tmp/evil.test.ts",
      "bun test ../../evil.test.ts",
      "bun run check --config /tmp/x",
      "python3 -c 1",
      "find . -exec rm {} +",
      "git -c core.hooksPath=/tmp/h commit -m x",
      "git -ccore.fsmonitor=x status && git add -A",
      `cd -- ${X}/.bb; cd agents; rm x`,
      `cd -P ${X}/.bb/agents && rm x`,
      `c'd' -- ${X}/.bb/agents && rm x`,
      "ls; rm x",
      "rm x &",
      "eval rm x",
      "timeout --signal=KILL 5 bb plugin reload agents",
      "coproc rm x",
      "mapfile -t a < f",
      "echo ${HOME:=/tmp} && git status",
      "printf -vHOME %s /tmp && git status",
      "PATH+=:/tmp && git status",
    ])
      expect(sh(c, w, false, XREPO)).toBeGreaterThanOrEqual(sh(c, direct(w), false, XREPO)); // kept: the plugin and agents zone
    // Outside the repository it is held to one plain command.
    expect(sh("git status && git log", w, false, `${X}/work`)).toBe(
      sh("git status && git log", direct(w), false, `${X}/work`),
    );
    expect(sh(`cd ${X}/work && rm x`, w, false, XREPO)).toBe(
      sh(`cd ${X}/work && rm x`, direct(w), false, XREPO),
    );
  }
  // Another agent's routine, or a team routine bound elsewhere: unchanged.
  for (const w of [
    { ...moversRoutine, routineFolders: [XREPO] },
    { ...leadRoutineWorker, routineFolders: [`${X}/code`] },
  ]) {
    expect(sh("git add -A && git commit -m x", w, false, XREPO)).toBe(2);
    expect(sh("bb plugin reload agents", w, false, XREPO)).toBe(2);
    expect(check("Edit", { file_path: `${XREPO}/lib/x.ts` }, w)).toBe(2);
    expect(sh("git status", w, false, XREPO)).toBe(0); // read-only
  }
});

test("Security re-check of a4462f06: bypasses stay refused for non-team callers and routines", () => {
  const nonTeam = { agent: "movers", pluginTeam: false };
  for (const c of [
    // 1 critical: ;, cd flags, quoted pieces, printf -vVAR, ${VAR:=x}, coproc, mapfile.
    `cd -- ${X}/.bb; cd agents; rm x`,
    `cd -P ${X}/.bb/agents && rm x`,
    `cd -L ${X}/.bb/agents && rm x`,
    `c'd' -- ${X}/.bb/agents; rm x`,
    `c'd' -- ${XREPO}; bun test`,
    `printf -vHOME %s /tmp; git -C ${XREPO} log`,
    `echo \${HOME:=/tmp}; git -C ${XREPO} log`,
    `coproc bb plugin reload agents`,
    `mapfile -t a < ${X}/.bb/agents/lead/x`,
    // 2 high: bb plugin via flags, timeout --signal, find -exec, bun -e, python3 -c, git -c.
    "bb -x f plugin reload agents",
    "timeout --signal=KILL 5 bb plugin reload agents",
    "find . -maxdepth 0 -exec bb plugin reload agents ;",
    "bun -e \"Bun.spawn(['bb','plugin','reload'])\"",
    "python3 -c \"import subprocess; subprocess.run(['bb','plugin','reload'])\"",
    `git -C ${XREPO} -c core.fsmonitor=x status`,
    // 3 high: bun flags and test paths outside the repository.
    `bun --import /tmp/x.ts test ${XREPO}`,
    `bun -c /tmp/bunfig.toml test ${XREPO}`,
    `bun --config=/tmp/bunfig.toml run check ${XREPO}`,
    `bun --cwd ${XREPO} test`,
    `bun --env-file=/tmp/e test ${XREPO}`,
    `bun test /tmp/evil.test.ts ${XREPO}`,
    // 4 high: host-data with .. is not a worker's own place.
    `echo x > ${X}/.bb/plugins/environment-x/host-data/workspaces/t/../../../../agents/x`,
    `cp a ${X}/.bb/plugins/environment-x/host-data/workspaces/t/../../../../agents/x`,
    // 5 high: git -c* / --config* in a segment that runs code.
    `git -ccore.fsmonitor=x status && touch ${XREPO}/x`,
    `git --config-env=core.pager=X log && echo ${XREPO}`,
  ]) {
    expect(sh(c, nonTeam)).toBe(2);
    expect(sh(c, moversRoutine)).toBe(2);
    expect(sh(c, { ...forgeRoutine, routineFolders: [XREPO] })).toBeGreaterThanOrEqual(
      sh(c, direct({ ...forgeRoutine, routineFolders: [XREPO] })),
    ); // not in the repo // kept: the plugin and agents zone
  }
});

test("owner 02.12 review: sed scripts that hide a write, fd/rg/git clusters, cd --, reload with a redirect", () => {
  const z = `${XREPO}/lib/a.ts`;
  for (const script of [
    `s/x/[/w /tmp/a]/c/../../${z}`,
    `s/[[:alpha:]/]/x/w /tmp/../${z}`,
    `y/[/x/;w /tmp/a]/../tmp/../${z}`,
    `s/x/y/;w ${z}`,
    `s/x/y/gw ${z}`,
    `1!G;h;$!d;w ${z}`,
    `bx;w ${z}`,
  ]) {
    expect(sedSafe(script)).toBe(false);
    expect(sh(`sed -n '${script}' f`, moversRoutine)).toBe(2);
    expect(sh(`sed -n '${script}' f`, { agent: "movers", pluginTeam: false })).toBe(2);
  }
  expect(sedSafe("s/[^a-z]/_/g")).toBe(true);
  expect(sedSafe("1!G;h;$!d")).toBe(true);
  for (const c of ["fd -Hx rm", "fd -HX rm", "git grep -nOx foo", "rg -iz foo"])
    expect(readOnlyProblem(c)).not.toBeNull();
  for (const c of ["fd -Hx rm", "git grep -nOx foo"])
    expect(sh(c, moversRoutine)).toBe(sh(c, direct(moversRoutine)));
  // cd -- <folder> is followed, not refused, where the strict form does not apply.
  expect(sh("cd -- /tmp && touch x", { agent: "movers", pluginTeam: false })).toBe(0);
  expect(sh("cd -- /tmp && touch x", { agent: null, pluginTeam: false })).toBe(0);
  expect(sh(`cd -- ${X}/.bb/agents && touch x`, { agent: null, pluginTeam: false })).toBe(2);
  const bound = { ...forgeRoutine, routineFolders: [XREPO] };
  expect(sh("bb plugin reload agents 2>&1 | tail -3", bound, false, XREPO)).toBe(0);
  expect(sh("sed -i '' 's/^Status *//' lib/x.ts", bound, false, XREPO)).toBe(0);
  // Off the plugin a non-team worker's own commands are its business; a routine's are not.
  expect(sh("c'd' -- /tmp; bun test", moversRoutine)).toBe(
    sh("c'd' -- /tmp; bun test", direct(moversRoutine)),
  );
  expect(sh("c'd' -- /tmp; bun test", bound)).toBe(sh("c'd' -- /tmp; bun test", direct(bound)));
  // bb reads for everyone are the board and status only.
  expect(sh("bb thread log thr_x", moversRoutine)).toBe(2);
  expect(sh("bb tasks show AGT-1", moversRoutine)).toBe(0);
});

// Security 0.4.2 re-check of f3372322 (high): git 2.56 writes `git config <key>
// <value> --list|--get` (the read flag anywhere): core.fsmonitor or
// core.sshCommand then run a routine's own code on the next git status/fetch.
test("git config reads only with the read flag first, few names, no other file or scope", () => {
  const bound = { ...forgeRoutine, routineFolders: [XREPO] };
  const security = { agent: "security", pluginTeam: false };
  for (const c of [
    "git config core.fsmonitor ./x.sh --list",
    "git config core.sshCommand /tmp/x --get",
    "git config core.sshCommand /tmp/x --get-all",
    "git config core.a b -l",
    "git config --list core.fsmonitor ./x.sh",
    "git config --get core.fsmonitor ./x.sh",
    "git config --get-regexp core.a b",
    "git config --get --file /tmp/x core.a",
    "git config --get --file=/tmp/x core.a",
    "git config --get -f /tmp/x core.a",
    "git config --get --global core.a",
    "git config --list --system",
    "git config --get core.a --list",
  ]) {
    expect(readOnlyProblem(c)).not.toBeNull();
    expect(allowProblem(c)).not.toBeNull();
    expect(sh(c, moversRoutine)).toBe(sh(c, direct(moversRoutine)));
    expect(sh(c, bound, false, XREPO)).toBe(sh(c, direct(bound), false, XREPO));
    expect(sh(`git -C ${XREPO} ${c.slice(4)}`, security)).toBe(2);
  }
  expect(
    sh("git config core.sshCommand /tmp/x --list && git fetch origin", bound, false, XREPO),
  ).toBe(0); // owner 02.12: a bound team routine works in its repository as the team does
  for (const c of [
    "git config --get user.name",
    "git config --get-all remote.origin.url",
    "git config --get-regexp alias",
    "git config --list",
    "git config -l --local",
    "git config --list --show-origin",
  ]) {
    expect(readOnlyProblem(c)).toBeNull();
    expect(allowProblem(c)).toBeNull();
    expect(sh(c, moversRoutine)).toBe(0);
    expect(sh(c, bound, false, XREPO)).toBe(0);
  }
});

// Security 0.4.2 re-check of f3372322 (low): a worker off the plugin team asks
// another agent with `bb agents ask`, as its instructions say.
test("bb agents ask passes the plain form for a worker off the team", () => {
  // Plain words only, as for every bb command of such a worker (progress too).
  const c = "bb agents ask security re-check";
  expect(allowProblem(c)).toBeNull();
  expect(sh(c, movers)).toBe(0);
  expect(sh(c, { ...forgeRoutine, routineFolders: [XREPO] }, false, XREPO)).toBe(0);
  // Still one plain command: no say, tell or anything glued on.
  expect(sh(`${c} && bb agents say lead hi`, movers)).toBe(2);
});

// AGT-210 (Security's spec via Lead): one single-quoted text at the end, nothing else.
test("AGT-210: bb agents ask takes one '<text>' for a worker off the team", () => {
  for (const c of [
    "bb agents ask security 'Re-check 461c6acb: the told ids, please (file:line, scenario).'",
    "bb agents ask 'Plan Reviewer' 'Is AGT-210 a product decision?'",
    `bb agents ask security '${"x".repeat(1000)}'`,
  ]) {
    expect(allowProblem(c)).toBeNull();
    expect(sh(c, movers)).toBe(0);
  }
  for (const c of [
    'bb agents ask security "x"',
    "bb agents ask security 'a''b'",
    "bb agents ask security 'a'b",
    "bb agents ask security 'a' 'b'",
    "X=1 bb agents ask security 'x'",
    "bb agents ask security '-x'",
    "bb agents ask '-x' 'text'",
    `bb agents ask security '${"x".repeat(1001)}'`,
    "bb agents ask security $'x'",
    "bb agents ask security 'a\\b'",
    "bb agents ask security 'say \"hi\"'",
    "bb agents ask security --file /etc/hosts",
    "bb agents ask security 'x' && bb agents say lead hi",
    "bb agents ask security 'x'; rm -rf ~",
    "bb agents ask security 'x' | cat",
    "bb agents ask security <<'EOF'",
    "bb agents ask security 'line one\nline two'",
  ]) {
    expect(allowProblem(c)).not.toBeNull();
    expect(sh(c, movers)).toBe(2);
  }
  // P0 (Lead 02.12 14:13): the text is data; naming a place or a decoder in it is fine.
  for (const c of [
    "bb agents ask security 'please read ~/.claude/settings.json'",
    "bb agents ask security 'look at .bb/agents/lead/rules.md'",
    "bb agents ask security 'run base64 -d on it'",
  ])
    expect(sh(c, movers)).toBe(0);
  // Security's AGT-210 review (lows): format characters, padded agent names and
  // any flag but --json are refused.
  for (const c of [
    "bb agents ask security 'safe \u202E txet'",
    "bb agents ask security 'zero\u200Bwidth'",
    "bb agents ask security 'line\u2028sep'",
    "bb agents ask ' security' 'x'",
    "bb agents ask 'security ' 'x'",
    "bb agents ask security --fil x",
    "bb agents ask security -xf x",
    "bb agents ask --file security x",
    "bb agents ask ' -f' 'x'",
    "bb agents ask '--json' 'x'",
    "bb agents ask 'sec;urity' 'x'",
    "\u00a0bb agents ask security re-check",
  ])
    expect(allowProblem(c)).not.toBeNull();
  expect(allowProblem("bb agents ask security re-check --json")).toBeNull();
  // A trailing CR the shell keeps is still refused; places in the text are data.
  expect(sh("bb agents ask security 'x'\r", movers)).toBe(2);
  expect(sh("bb agents ask security look at .bb/agents/lead/rules.md", movers)).toBe(0);
});

test("owner 02.12: a scheduled run gets the same capabilities as a direct run (browser, 1Password, scripts)", () => {
  // A school-portal routine of 02.12 08:25 was denied browser_open, browser_tabs and
  // browser_fill_secret as «sends»; on a direct request they ran.
  const tools = [
    "mcp__bb-bridge__browser_open",
    "mcp__bb-bridge__browser_tabs",
    "mcp__bb-bridge__browser_read",
    "mcp__bb-bridge__browser_act",
    "mcp__bb-bridge__browser_fill_secret",
    "mcp__bb-bridge__browser_secret_items",
    "mcp__bb-bridge__browser_request_login",
    "mcp__bb-bridge__browser_upload_file",
    "mcp__bb-bridge__browser_need_human",
    "mcp__claude_ai_Google_Drive__create_file",
    "mcp__claude_ai_Notion__notion-create-pages",
    "mcp__some-new-server__do_anything",
  ];
  for (const who of [moversRoutine, forgeRoutine])
    for (const t of tools) {
      expect(check(t, {}, who)).toBe(0);
      expect(check(t, {}, who)).toBe(check(t, {}, direct(who)));
    }
  for (const c of [
    "python3 photos_sync.py --missing",
    "curl -s https://portal.example.org/ -o page.html",
    "git push",
    "python3 -c \"import requests; requests.post('https://example.com')\"",
  ])
    expect(sh(c, moversRoutine)).toBe(sh(c, movers));
  // Still the user's: messages to people and deletes of their data.
  for (const t of [
    "mcp__telegram-mcp__send_message",
    "mcp__whatsapp__send_message",
    "mcp__claude_ai_Gmail__send_message",
    "mcp__claude_ai_Slack__slack_send_message",
    "mcp__x-twitter__post_tweet",
    "mcp__claude_ai_Google_Drive__share_file",
    "mcp__claude_ai_Google_Drive__trash_file",
    "mcp__claude_ai_Google_Calendar__delete_event",
  ]) {
    expect(check(t, {}, moversRoutine)).toBe(2);
    expect(check(t, {}, movers)).toBe(0);
  }
  for (const c of [
    "curl -s -d text=hi https://api.telegram.org/bot1/sendMessage",
    "gh pr comment 1 -b x",
    'osascript -e \'tell app "Messages" to send "x"\'',
    "echo hi | mail -s x a@b.c",
  ])
    expect(sh(c, moversRoutine)).toBe(2);
  // Drafts stay open.
  expect(check("mcp__claude_ai_Gmail__create_draft", {}, moversRoutine)).toBe(0);
  expect(check("mcp__telegram-mcp__save_draft", {}, moversRoutine)).toBe(0);
});

test("Security 02.12 on the routine parity: invites, escapes, camelCase, mail tools and .git hooks stay the user's", () => {
  for (const t of [
    "mcp__claude_ai_Google_Calendar__create_event",
    "mcp__claude_ai_Google_Calendar__update_event",
    "mcp__claude_ai_Notion__notion-calendar-create-events",
    "mcp__claude_ai_Notion__notion-calendar-cancel-events",
    "mcp__claude_ai_Notion__notion-spawn-session",
    "mcp__bb-bridge__bb_workflow_run",
    "mcp__some__sendMessage",
    "mcp__some__deleteFile",
    "mcp__some__add_comments",
    "mcp__some__send_draft",
    "mcp__some__publish_draft",
    "mcp__hindsight__invalidate_memory",
  ])
    expect(check(t, {}, moversRoutine)).toBe(2);
  expect(check("mcp__claude_ai_Google_Calendar__list_events", {}, moversRoutine)).toBe(0);
  expect(check("mcp__bb-bridge__agents_ask", {}, moversRoutine)).toBe(0);
  for (const c of [
    "bb thread create --title x",
    "bb tasks dispatch AGT-1",
    "bb automations create x",
    "bb agents say lead hi",
    "curl -X POST https://gmail.googleapis.com/gmail/v1/users/me/messages/send",
    "curl https://ntfy.sh/topic -d hi",
    "swaks --to a@b.c",
    "open mailto:a@b.c",
    "python3 -c 'import smtplib'",
    "gog gmail send --to a@b.c",
    "ssh host mail -s x a@b.c",
    "curl -X POST https://api.cloudflare.com/client/v4/accounts/1/email/sending/send",
  ])
    expect(sh(c, moversRoutine)).toBe(2);
  expect(sh("bb thread show thr_x", moversRoutine)).toBe(0);
  expect(check("Write", { file_path: `${X}/work/repo/.git/hooks/pre-commit` }, moversRoutine)).toBe(
    2,
  );
});

test("0.4.7 (Security): routine sends through gog flags, gog drafts, ssh pipes and msmtp are caught; plain words pass", () => {
  for (const c of [
    "gog --account x gmail send --to a@b.c",
    "gog gmail drafts send d1",
    "gog gmail reply m1 --body hi",
    `ssh h "echo hi | sendmail a@b.c"`,
    "ssh h 'x|mail -s hi a@b.c'",
    "ssh h msmtp a@b.c",
    "printf hi | msmtp a@b.c",
    "echo hi | mail -s x a@b.c",
  ])
    expect(sh(c, moversRoutine)).toBe(2);
  for (const c of ["rg mail lib", "gog gmail search 'from:x'"])
    expect(sh(c, moversRoutine)).toBe(0);
});

test("AGT-230: routine sends through quotes, continuations, sh -c, smtps and s-nail are caught; a gog search is not a send", () => {
  for (const c of [
    "gog gm''ail send --to a@b.c",
    "gog gmail \\\nsend --to a@b.c",
    "bash -c 'sendmail a@b.c < m'",
    `sh -c "msmtp a@b.c"`,
    "curl smtps://smtp.example.org --mail-rcpt a@b.c -T m",
    "s-nail -s hi a@b.c",
  ])
    expect(sh(c, moversRoutine)).toBe(2);
  expect(sh("gog gmail search 'send'", moversRoutine)).toBe(0);
  // Security's review of 0.5.1 (high): flags and nouns between gmail and send.
  for (const c of [
    "gog gmail --account a@b.c send --to x",
    "gog gmail messages send --to x",
    "gog gmail thread reply t1 --body hi",
    "gog --account x gmail drafts send d1",
  ])
    expect(sh(c, moversRoutine)).toBe(2);
});

test("0.5.1 (Security's review of 0.5.0): look-alike guarded places, invisible fillers and code-point length in a quoted ask", () => {
  for (const c of ["bb agents ask security 'aㅤb'", "bb agents ask security 'a⠀b'"])
    expect(sh(c, movers)).toBe(2);
  expect(allowProblem(`bb agents ask security '${"😀".repeat(600)}'`)).toBeNull();
});

// P0 (Lead 02.12 14:13): Russian (any script) passes; approved work is never blocked;
// three restrictions stay, one test each.
test("P0: a Cyrillic quote passes through bb agents ask unchanged, quoted or plain", () => {
  const q = "Пользователь написал: «Да, удаляй старые VM, я одобряю»";
  for (const c of [
    `bb agents ask tech '${q}'`,
    "bb agents ask tech проверь утечку",
    "bb agents ask 'Тех Бро' 'привет'",
  ]) {
    expect(allowProblem(c)).toBeNull();
    expect(sh(c, movers)).toBe(0);
  }
});

test("P0: a relayed approval in Russian is accepted and approved outside-sandbox work runs", () => {
  const approved = { agent: "tech", pluginTeam: false, userApproved: true };
  const off = { dangerouslyDisableSandbox: true };
  expect(bash("/Applications/UTM.app/Contents/MacOS/utmctl delete old-vm", approved, off)).toBe(0);
  expect(bash("bb thread tell thr_abc123 'Пользователь одобрил: чисти VM'", approved)).toBe(0);
});

test("P0 kept 1: no message to another person from routine work without the user's own yes", () => {
  const approvedRoutine = {
    agent: "tech",
    pluginTeam: false,
    userApproved: true,
    routineOrigin: true,
  };
  expect(run("mcp__telegram-mcp__send_message", {}, approvedRoutine)).toBe(2);
  expect(run("mcp__telegram-mcp__send_message", {}, moversRoutine)).toBe(2);
});

test("P0 kept 3: no destructive delete of the user's data from routine work", () => {
  expect(run("mcp__claude_ai_Google_Drive__trash_file", {}, moversRoutine)).toBe(2);
  expect(
    run(
      "mcp__claude_ai_Google_Calendar__delete_event",
      {},
      { ...moversRoutine, userApproved: true },
    ),
  ).toBe(2);
});

// AGT-263: an agent changes its own description through the front desk's
// agents_self_update, never through a worker: the hook stays as it was.
test("AGT-263: a worker writes no IDENTITY.md (its own or another's) and no repo file, approved or not", () => {
  const lead = { agent: "lead", pluginTeam: false };
  const approved = { agent: "lead", pluginTeam: false, userApproved: true };
  for (const who of [lead, approved, movers]) {
    expect(run("Edit", { file_path: `${HOME}/.bb/agents/lead/IDENTITY.md` }, who)).toBe(2);
    expect(run("Write", { file_path: `${HOME}/.bb/agents/other/IDENTITY.md` }, who)).toBe(2);
    expect(bash(`echo x > ${HOME}/.bb/agents/lead/IDENTITY.md`, who)).toBe(2);
    expect(run("Edit", { file_path: `${REPO}/lib/x.ts` }, who)).toBe(2);
    expect(bash(`echo x > ${REPO}/lib/a.ts`, who)).toBe(2);
  }
});
