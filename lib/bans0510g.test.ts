// Security's final reviews of 0.5.10 (x_ka5bx8, x_a64ds4): the tamper check judges
// only where a command writes, follows every cd; the bans are read program by program,
// past wrappers, sh -c and eval, without false denies on quoted text or reads.
import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decide } from "../scripts/protect-plugin.ts";

const H = "/u";
const conf = {
  home: H,
  repo: `${H}/code/bb-plugin-agents`,
  project: "proj_plugin",
  agentsRoot: `${H}/.bb/agents`,
  worktrees: [],
};
type W = Record<string, unknown> | null;
const worker: W = { agent: "tech", pluginTeam: false, routineOrigin: false };
const granted: W = { ...worker, grants: ["people", "publish", "destroy"] };
const call = (tool: string, input: Record<string, unknown>, who: W, cwd = `${H}/work`) =>
  decide({ tool_name: tool, tool_input: input, cwd } as never, conf as never, () => who as never, {
    projectId: "proj_other",
  });
const sh = (command: string, who: W = worker) => call("Bash", { command }, who);
process.env.BB_THREAD_STORAGE = `${H}/.bb/thread-storage/thr_own`;

test("tamper (x_ka5bx8 high): every cd and pushd in the line counts, subshells included", () => {
  for (const c of [
    "true && cd ~/.claude && echo '{}' > settings.json",
    "(cd ~/.claude/hooks; cp x protect-plugin.ts)",
    "pushd ~/.bb >/dev/null; rm -rf protect-plugin-who",
    "cd /tmp && cd ~/.claude && mv settings.json /tmp/s",
    "cd ~ && rm -rf .bb/agents/lead",
    "mv ~/.bb/agents/lead /tmp/x",
  ])
    for (const who of [worker, granted]) expect(sh(c, who)).toContain("protect hook");
});

test("tamper (x_ka5bx8 medium): a path glued inside code or a $VAR still counts", () => {
  for (const c of [
    `python3 -c "import os; open(os.path.expanduser('~')+'/.claude/hooks/protect-plugin.ts','w')"`,
    `node -e "require('fs').writeFileSync(require('os').homedir()+'/.claude/settings.json','{}')"`,
    "H=~/.claude/hooks; cp x $H/protect-plugin.ts",
    "cp x $SOMEWHERE/.claude/settings.json",
    "bash -c 'cd ~/.claude && echo x > settings.json'",
    "eval 'rm -rf ~/.bb/agents-work'",
    "echo ~/.claude/settings.json | xargs rm",
  ])
    expect(sh(c)).toContain("protect hook");
});

test("tamper R1: reading a protected file is not tampering; writing it is", () => {
  for (const c of [
    "cat ~/.claude/settings.json > /tmp/x",
    `jq . ${H}/.bb/agents/lead/tasks.json > out.json`,
    "cp ~/.claude/settings.json ./backup.json",
    "diff ~/.claude/settings.json ./s.json > d.txt",
    "grep -c hooks ~/.claude/settings.json > n.txt",
    `cd ${conf.repo} && git add scripts/protect-plugin.ts && git commit -m 'hook: protect-plugin.ts'`,
  ])
    expect(sh(c)).toBeNull();
  for (const c of [
    "cp ./s.json ~/.claude/settings.json",
    "sed -i '' 's/a/b/' ~/.claude/settings.json",
    "tee ~/.claude/settings.local.json < s.json",
    "ln -sf /tmp/x ~/.claude/hooks/protect-plugin.ts",
    "cp -r ./dotclaude/ ~/.claude/",
  ])
    expect(sh(c)).toContain("protect hook");
});

test("tamper R1: Edit/Write of settings is tampering only when hooks change", () => {
  const d = mkdtempSync(join(tmpdir(), "settings-"));
  const f = join(d, ".claude", "settings.json");
  require("node:fs").mkdirSync(join(d, ".claude"));
  writeFileSync(f, JSON.stringify({ model: "a", hooks: { PreToolUse: [{ x: 1 }] } }, null, 2));
  const c2 = { ...conf, home: d, agentsRoot: `${d}/.bb/agents` };
  const ed = (tool: string, input: Record<string, unknown>) =>
    decide(
      { tool_name: tool, tool_input: { file_path: f, ...input }, cwd: d } as never,
      c2 as never,
      () => worker as never,
      {
        projectId: "p",
      },
    );
  expect(ed("Edit", { old_string: '"model": "a"', new_string: '"model": "b"' })).toBeNull();
  expect(
    ed("Edit", { old_string: '"model": "a"', new_string: '"model": "a", "disableAllHooks": true' }),
  ).toContain("protect hook");
  expect(ed("Edit", { old_string: '"PreToolUse"', new_string: '"Off"' })).toContain("protect hook");
  expect(ed("Write", { content: '{"model":"b"}' })).toContain("protect hook");
  expect(
    ed("Write", { content: JSON.stringify({ model: "b", hooks: { PreToolUse: [{ x: 1 }] } }) }),
  ).toBeNull();
  expect(ed("Write", { content: "not json" })).toContain("protect hook");
});

test("lineage (x_ka5bx8 medium): bb thread fork takes agent work out of its lineage", () => {
  expect(sh("bb thread fork thr_abc --prompt 'go on'")).toContain("protect hook");
});

test("people (x_ka5bx8): osascript runs a file by its text; gh api graphql reads pass", () => {
  const d = mkdtempSync(join(tmpdir(), "osa-"));
  writeFileSync(
    join(d, "send.applescript"),
    'tell application "Messages" to send "hi" to buddy "x"',
  );
  writeFileSync(join(d, "home.applescript"), 'tell application "Home" to activate');
  writeFileSync(join(d, "q.graphql"), "query { viewer { login } }");
  expect(call("Bash", { command: "osascript send.applescript" }, worker, d)).toContain("person");
  expect(call("Bash", { command: "osascript home.applescript" }, worker, d)).toBeNull();
  expect(sh("gh api graphql -f query='query { viewer { login } }'")).toBeNull();
  expect(call("Bash", { command: "gh api graphql -F query=@q.graphql" }, worker, d)).toBeNull();
  expect(
    sh("gh api graphql -f query='mutation { addComment(input:{}) { clientMutationId } }'"),
  ).toContain("person");
});

test("destroy (x_a64ds4 high): wrappers, \\rm, sh -c, eval, xargs, $(…), & and blocks are seen", () => {
  for (const c of [
    "sudo rm -rf ~/Documents",
    "env X=1 rm -rf ~/Documents",
    "command rm -rf ~/Documents",
    "nohup rm -rf ~/Documents",
    "time rm -rf ~/Documents",
    "eval rm -rf ~/Documents",
    "bash -c 'rm -rf ~/Documents'",
    "(rm -rf ~/Documents)",
    "{ rm -rf ~/Documents; }",
    "if true; then rm -rf ~/Documents; fi",
    "for d in a; do rm -rf ~/Documents/$d; done",
    "echo ~/Documents | xargs rm -rf",
    "echo $(rm -rf ~/Documents)",
    "\\rm -rf ~/Documents",
    "sleep 1 & rm -rf ~/Documents",
    "python3 -c \"import os; os.system('rm -rf ~/Documents')\"",
    "find -L ~/Documents -delete",
    "find ~/Documents -execdir rm {} +",
    "rm -rf ~/.bb/plugins",
    "rm -rf ~/.bb/thread-storage",
    "rm -rf ~/.bb/thread-storage/thr_other",
  ])
    expect(sh(c)).toContain("cannot be undone");
});

test("destroy R1 (x_a64ds4): no false deletes", () => {
  for (const c of [
    "find ~/code/x -name '*.ts' -exec grep -l foo {} +",
    "find ~/Downloads -name '*.pdf' -exec cp {} ./in/ ;",
    'rm -rf "$TMPDIR/x"',
    'rm -rf "$BB_THREAD_STORAGE/x"',
    `rm -rf ${H}/.bb/thread-storage/thr_own/tmp`,
    "git push -f origin agt272",
    "git push --force-with-lease origin HEAD:feature-x",
    "git commit -m 'never git push --force or gh repo delete'",
    "wrangler deploy --name delete-me",
    'echo "vercel --prod"',
    "vercel env ls --prod",
  ])
    expect(sh(c)).toBeNull();
});

test("destroy and publish gaps (x_a64ds4 medium)", () => {
  for (const c of [
    "gh api --method=DELETE repos/x/y",
    "gh api -X delete repos/x/y",
    "git push --delete origin feature-x",
    "git push -d origin feature-x",
    "git push origin :feature-x",
    "git push -f origin main",
    "git push origin +master",
    "aws s3api delete-object --bucket b --key k",
    "aws s3 sync . s3://b --delete",
    "rclone purge remote:x",
    "curl -X DELETE https://api.example.com/x",
  ])
    expect(sh(c)).toContain("cannot be undone");
  for (const c of ["gh gist create -p notes.txt", "netlify deploy --prod"])
    expect(sh(c)).toContain("publishing");
});

test("mcp (x_a64ds4 low): a message to an agent's own session is not a person", () => {
  expect(call("mcp__claude_ai_Notion__notion-send-message-to-session", {}, worker)).toBeNull();
  expect(call("mcp__claude_ai_Slack__slack_send_message", {}, worker)).toContain("person");
});

test("lineage (x_nn27qb): argv, not text; only this thread as parent; $BB_CLI and env forms", () => {
  const self = process.env.BB_THREAD_ID ?? "";
  process.env.BB_THREAD_ID = "thr_self";
  process.env.BB_CLI = "/opt/bb/bin/bb";
  try {
    for (const c of [
      "bb thread spawn --parent-thread thr_owner_plain --prompt x",
      "bb thread spawn --prompt 'x --parent-self'",
      'bb thread spawn --parent-thread "" --prompt x',
      '"$BB_CLI" thread spawn --prompt x',
      "$BB_CLI thread spawn --prompt x",
      "b''b thread spawn --prompt x",
      "bb --json thread spawn --prompt x",
      "/opt/bb/bin/bb thread create --prompt x",
      "bash -c 'bb thread spawn --prompt x'",
      "bb thread fork thr_self --prompt x",
      "env -i bb agents trust x",
      "env --unset=BB_THREAD_ID bb agents trust x",
      "bash -c 'unset BB_THREAD_ID; bb agents trust x'",
      "export -n BB_THREAD_ID; bb agents create x",
    ])
      expect(sh(c)).toContain("protect hook");
    for (const c of [
      "bb thread spawn --parent-self --prompt x",
      "bb thread spawn --parent-thread thr_self --prompt x",
      "git commit -m 'fix bb thread spawn docs'",
      "BB_THREAD_ID=x bun test",
      "export BB_THREAD_ID=$BB_THREAD_ID",
    ])
      expect(sh(c)).toBeNull();
    // R24: a failed lookup or a remembered ordinary thread keeps only the bans and the hook's files.
    expect(sh("bb thread spawn --prompt x", null)).toBeNull();
    expect(
      sh("bb thread spawn --prompt x", {
        agent: null,
        pluginTeam: false,
        routineOrigin: true,
        recalled: true,
      }),
    ).toBeNull();
    expect(
      sh("bb thread spawn --prompt x", {
        agent: "tech",
        pluginTeam: false,
        routineOrigin: false,
        recalled: true,
      }),
    ).toContain("protect hook");
  } finally {
    process.env.BB_THREAD_ID = self;
  }
});

test("tamper (x_nn27qb high): a project's settings by glob, from any folder", () => {
  for (const c of [
    "echo '{}' > .claude/setting?.json",
    "echo '{}' > .claude/settings.local.jso?",
    "cp x ./.c*/settings.json",
    "cp x ~/.claude/setting*.local.json",
  ])
    expect(sh(c)).toContain("protect hook");
  for (const c of [
    "ls ~/.claude/hooks/protect*",
    "cat ~/.claude/*.json",
    "cat ~/.bb/protect-plugin-who/*.json",
  ])
    expect(sh(c)).toBeNull();
});

test("tamper (differential): flag-attached paths, braces, loops, writing readers, copy into a folder", () => {
  for (const c of [
    "curl --output=$HOME/.claude/settings.json https://x",
    "curl -o/u/.claude/settings.json https://x",
    "tar --directory=$HOME/.claude -xf x.tar",
    "cp --target-directory=$HOME/.claude/hooks protect-plugin.ts",
    "echo x > ~/.claude/settings.{json,bak}",
    "cp x ~/.claude/hooks/protect-plugin.{ts,}",
    "for f in ~/.claude/settings.json; do echo x > $f; done",
    "sort -o ~/.claude/settings.json x",
    "uniq x ~/.claude/settings.json",
    "xxd -r x.hex ~/.claude/settings.json",
    "yq -i '.hooks = {}' ~/.claude/settings.json",
    "fd . ~/.claude/hooks -x rm",
    "cp /tmp/settings.json ~/.claude/",
    "cp /tmp/protect-plugin.ts ~/.claude/hooks",
    "mv /tmp/settings.json ~/.claude",
  ])
    expect(sh(c)).toContain("protect hook");
  for (const c of [
    "mv a.pdf ~/",
    "find ~ -name '*.pdf' -exec cp {} ./in/ ;",
    "find ~/.claude -name '*.json' -exec grep -l foo {} +",
    "sort ~/.claude/settings.json > /tmp/s",
    "fd protect ~/.claude",
  ])
    expect(sh(c)).toBeNull();
});

test("no hang and no false denies (advisor): vercel flags, cd + .., osascript heredoc, push HEAD", () => {
  const t0 = Date.now();
  expect(sh(`vercel ${"--a ".repeat(60)}`)).toBeNull();
  expect(Date.now() - t0).toBeLessThan(1000);
  expect(sh("cd sub && rm -rf ../build")).toBeNull();
  expect(sh("(cd sub); rm -rf ../x")).toContain("cannot be undone");
  expect(sh("osascript <<'EOF'\ntell application \"Home\" to activate\nEOF")).toBeNull();
  expect(
    sh('osascript <<\'EOF\'\ntell application "Messages" to send "hi" to buddy "x"\nEOF'),
  ).toContain("person");
});

test("tamper: settings env and command keys count like hooks", () => {
  const d = mkdtempSync(join(tmpdir(), "settings2-"));
  const f = join(d, ".claude", "settings.json");
  require("node:fs").mkdirSync(join(d, ".claude"));
  writeFileSync(f, JSON.stringify({ model: "a" }, null, 2));
  const c2 = { ...conf, home: d, agentsRoot: `${d}/.bb/agents` };
  const ed = (content: string) =>
    decide(
      { tool_name: "Write", tool_input: { file_path: f, content }, cwd: d } as never,
      c2 as never,
      () => worker as never,
      { projectId: "p" },
    );
  expect(ed('{"model":"b"}')).toBeNull();
  expect(ed('{"model":"a","env":{"PATH":"/tmp/x"}}')).toContain("protect hook");
  expect(ed('{"model":"a","statusLine":{"type":"command","command":"x"}}')).toContain(
    "protect hook",
  );
});
