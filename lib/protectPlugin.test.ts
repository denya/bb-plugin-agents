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
    "mcp__claude_ai_Notion__notion-create-pages",
    "mcp__claude_ai_Notion__notion-update-page",
    "mcp__claude_ai_Slack__slack_add_reaction",
    "mcp__claude_ai_Slack__slack_create_canvas",
  ])
    expect(check(t, {}, moversRoutine)).toBe(
      PEOPLE.test(t) ? 2 : check(t, {}, direct(moversRoutine)),
    );
});

test("Security's delta review of 780181ae (low): a message to an agent's own session is not a person", () => {
  expect(check("mcp__claude_ai_Notion__notion-send-message-to-session", {}, moversRoutine)).toBe(0);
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
