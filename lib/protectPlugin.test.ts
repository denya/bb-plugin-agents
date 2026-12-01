// 0.3.2: the protect-plugin PreToolUse hook (scripts/protect-plugin.sh → .ts), run as
// Claude Code runs it: JSON on stdin, exit 2 = deny, 0 = allow. Synthetic paths only.
import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mcpSend, segments } from "../scripts/protect-plugin.ts";

const SCRIPT = join(import.meta.dir, "..", "scripts", "protect-plugin.sh");
const dir = realpathSync(mkdtempSync(join(tmpdir(), "protect-")));
const HOME = join(dir, "home");
const CODE = join(dir, "code");
const REPO = join(CODE, "bb-plugin-agents");
const WORK = join(dir, "work");
const CONF = join(dir, "protect.conf");
mkdirSync(join(REPO, "lib"), { recursive: true });
mkdirSync(WORK, { recursive: true });
mkdirSync(join(HOME, ".bb", "agents", "lead"), { recursive: true });
writeFileSync(CONF, `PROTECT_REPO="${REPO}"\nPROTECT_PROJECT="proj_plugin"\n`);

type Who = { agent: string | null; pluginTeam: boolean; routineOrigin?: boolean } | null;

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
      PROTECT_CONF: CONF,
      BB_THREAD_ID: "thr_test",
      BB_PROJECT_ID: "proj_other",
      PROTECT_WHO: who ? `printf '%s' '${JSON.stringify(who)}'` : "false",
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

// Security's ten probes against P0 v2, one test each, on synthetic paths.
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
  expect(bash(`node -e "require('fs').rmSync('${CODE}/bb-' + 'plugin-agents')"`, movers)).toBe(
    2,
  );
  // A decoder that hides the path.
  expect(
    bash(`python3 -c "import base64,os; os.remove(base64.b64decode('L1VzZXJz'))"`, movers),
  ).toBe(2);
});
test("probe 4: find -delete", () => {
  expect(bash(`find ${REPO}/lib -name a.ts -delete`, movers)).toBe(2);
  expect(bash(`find ${REPO} -name a.ts -exec rm {} \\;`, movers)).toBe(2);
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
  expect(
    bash(`tar -C ${CODE} -xf /tmp/a.tar`, movers, { dangerouslyDisableSandbox: true }),
  ).toBe(2);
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
  expect(bash("gws gmail +triage", moversRoutine)).toBe(0);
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
    expect(run("mcp__claude_ai_Notion__notion-create-pages", {}, who)).toBe(0);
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
  expect(bash(`cat ${REPO}/README.md | head -5`, movers)).toBe(0);
  expect(bash(`git -C ${REPO} log --oneline -3 2>/dev/null`, movers)).toBe(0);
  expect(bash(`git -C ${REPO} branch -a`, movers)).toBe(0);
  expect(bash(`find ${REPO} -name '*.ts'`, movers)).toBe(0);
  expect(bash(`rg -n foo ${REPO}/lib > ${WORK}/hits.txt`, movers)).toBe(0);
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
