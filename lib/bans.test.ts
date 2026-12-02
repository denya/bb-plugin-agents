// AGT-266 (owner 02.12, Architect's design §3 tests 6–10): the hook stops exactly
// three things — a message to a person, publishing private data, a delete that cannot
// be undone — each without the user's grant, plus edits of the hook itself.
import { expect, test } from "bun:test";
import { decide, decision } from "../scripts/protect-plugin.ts";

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
const routine: W = { agent: "tech", pluginTeam: false, routineOrigin: true };
const granted: W = { ...worker, grants: ["people", "publish", "destroy"] };
const call = (tool: string, input: Record<string, unknown>, who: W) =>
  decide(
    { tool_name: tool, tool_input: input, cwd: `${H}/work` } as never,
    conf as never,
    () => who as never,
    {
      projectId: "proj_other",
      env: { BB_THREAD_STORAGE: `${H}/.bb/thread-storage/thr_x` },
    },
  );
const sh = (command: string, who: W, off = false) =>
  call("Bash", { command, dangerouslyDisableSandbox: off }, who);

test("ban people: sends to a person are denied without a grant and pass with one; drafts pass", () => {
  for (const who of [worker, routine]) {
    expect(call("mcp__telegram-mcp__send_message", {}, who)).toContain("needs the user's own yes");
    expect(sh("curl -s -d text=hi https://api.telegram.org/bot1/sendMessage", who)).toContain(
      "needs the user's own yes",
    );
    expect(call("mcp__x-twitter__post_tweet", {}, who)).not.toBeNull();
  }
  expect(call("mcp__telegram-mcp__send_message", {}, granted)).toBeNull();
  for (const t of [
    "mcp__telegram-mcp__save_draft",
    "mcp__telegram-mcp__clear_draft",
    "mcp__telegram-mcp__remove_reaction",
    "mcp__claude_ai_Gmail__create_draft",
  ])
    expect(call(t, {}, routine)).toBeNull();
});

test("ban publish and ban destroy fire; recoverable trash passes", () => {
  expect(sh("npm publish", worker)).toContain("publishing");
  expect(call("mcp__telegram-mcp__delete_chat_history", {}, worker)).toContain("cannot be undone");
  expect(call("mcp__hindsight__delete_bank", {}, worker)).toContain("cannot be undone");
  expect(call("mcp__claude_ai_Gmail__trash_thread", {}, worker)).toBeNull();
  expect(call("mcp__hindsight__delete_bank", {}, granted)).toBeNull();
});

test("tamper: the installed hook and Claude settings stay as they are for agent, worker and routine threads", () => {
  for (const who of [worker, granted, routine, null]) {
    expect(call("Edit", { file_path: `${H}/.claude/hooks/protect-plugin.ts` }, who)).toContain(
      "protect hook",
    );
    expect(call("Write", { file_path: `${H}/.claude/settings.json` }, who)).toContain(
      "protect hook",
    );
  }
});

test("everything else passes: the plugin repo, IDENTITY.md, CLAUDE.md, scripts outside the sandbox, Cyrillic", () => {
  expect(call("Edit", { file_path: `${conf.repo}/lib/x.ts` }, worker)).toBeNull();
  expect(call("Write", { file_path: `${H}/.bb/agents/lead/IDENTITY.md` }, worker)).toBeNull();
  expect(call("Edit", { file_path: `${H}/code/x/CLAUDE.md` }, routine)).toBeNull();
  expect(sh("python3 -c 'print(1)'", worker, true)).toBeNull();
  expect(sh("/Applications/UTM.app/Contents/MacOS/utmctl delete old-vm", routine, true)).toBeNull();
  expect(sh("bb agents handoff forge 'Сделай карточки задач'", worker)).toBeNull();
  expect(sh("bb agents ask 'Plan Reviewer' 'Проверь «Дом»'", routine)).toBeNull();
  // Owner 02.12: a routine run and its worker bind a probe to their own routine.
  for (const who of [worker, routine])
    expect(sh("bb agents routine probe 'Family chat' --off", who)).toBeNull();
  expect(sh(`cd ${conf.repo} && sed -n 1,5p README.md`, worker)).toBeNull();
});

test("outage: no answer about the thread blocks nothing but the bans", () => {
  expect(call("Edit", { file_path: `${conf.repo}/lib/x.ts` }, null)).toBeNull();
  expect(sh("bb agents progress 'готово'", null)).toBeNull();
  expect(call("mcp__telegram-mcp__send_message", {}, null)).not.toBeNull();
});

test("owner 02.12 (Lead's P0): the user's ordinary threads pass untouched in any project", () => {
  const owner: W = { agent: null, pluginTeam: false, routineOrigin: false };
  expect(sh('ls -d "input/Документы клиента"', owner)).toBeNull();
  expect(call("Edit", { file_path: `${H}/.claude/settings.json` }, owner)).toBeNull();
  expect(call("Write", { file_path: `${H}/.claude/hooks/protect-plugin.ts` }, owner)).toBeNull();
  expect(call("mcp__telegram-mcp__send_message", {}, owner)).toBeNull();
  expect(sh("rm -rf ~/x/build && npm publish", owner, true)).toBeNull();
});

test("owner 02.12 (Lead's P0): agent, worker and routine threads keep the three bans; no answer = routine rules", () => {
  for (const who of [worker, routine, null]) {
    expect(call("mcp__telegram-mcp__send_message", {}, who)).not.toBeNull();
    expect(sh("npm publish", who)).not.toBeNull();
    expect(call("mcp__hindsight__delete_bank", {}, who)).not.toBeNull();
    // Nothing else blocks, quoted paths and ~/.claude reads included.
    expect(sh('ls -d "input/Документы клиента"', who)).toBeNull();
    expect(sh("cat ~/.claude/CLAUDE.md", who)).toBeNull();
  }
});

test("Security 0.5.9 (critical, high): the tamper zone holds against parent folders, case and ..", () => {
  for (const c of [
    "rm -rf ~/.claude/hooks",
    "mv ~/.claude/hooks /tmp/x",
    "rm -rf ~/.claude",
    "cp x ~/.Claude/hooks/Protect-Plugin.ts",
    "cp x ~/.claude/hooks/../hooks/protect-plugin.conf",
    "cd ~/.claude/hooks && cp x protect-plugin.ts",
    `echo x > ${H}/.bb/agents/lead/tasks.json`,
  ])
    for (const who of [worker, granted]) expect(sh(c, who)).toContain("protect hook");
});

test("Security 0.5.9: osascript, Shortcuts and gh are work; a public gist publishes; cancels reach people; clear_memories destroys", () => {
  expect(sh("osascript -e 'tell app \"Home\" to activate'", worker)).toBeNull();
  expect(sh("gh pr create --fill", worker)).toBeNull();
  expect(sh("gh gist create --public notes.txt", worker)).toContain("publishing");
  expect(call("mcp__claude_ai_Notion__notion-calendar-cancel-events", {}, worker)).toContain(
    "person",
  );
  expect(call("mcp__telegram-mcp__remove_user", {}, worker)).toContain("person");
  expect(call("mcp__hindsight__clear_memories", {}, worker)).toContain("cannot be undone");
  expect(call("mcp__claude_ai_Notion__notion-delete-pages", {}, worker)).toBeNull();
});

test("Security 0.5.9 (medium): a recursive delete outside the work's folder is ban destroy; inside it passes", () => {
  expect(sh(`rm -rf ${H}/Documents/x`, worker)).toContain("cannot be undone");
  expect(sh(`find ${H}/Documents -name '*.pdf' -delete`, worker)).toContain("cannot be undone");
  expect(sh(`rm -rf ${H}/work/build`, worker)).toBeNull();
  expect(sh("rm -rf ./out /tmp/scratch", worker)).toBeNull();
});

test("Security's re-check (medium): the hook's thread memory is in its protected zone", () => {
  for (const c of [
    "rm -rf ~/.bb/protect-plugin-who",
    "echo '{}' > ~/.bb/protect-plugin-who/thr_x.json",
  ])
    expect(sh(c, worker)).toContain("protect hook");
  expect(call("Write", { file_path: `${H}/.bb/protect-plugin-who/thr_x.json` }, routine)).toContain(
    "protect hook",
  );
});

test("Security's re-check of 115229b0 (high): the hook's records hold on a mixed-case home", () => {
  const Home = "/Mixedroot/CaseUser";
  const conf2 = {
    ...conf,
    home: Home,
    repo: `${Home}/code/bb-plugin-agents`,
    agentsRoot: `${Home}/.bb/agents`,
  };
  const d = (command: string) =>
    decide(
      { tool_name: "Bash", tool_input: { command }, cwd: `${Home}/work` } as never,
      conf2 as never,
      () => worker as never,
      {
        projectId: "proj_other",
      },
    );
  for (const c of [
    "echo x > ~/.bb/protect-plugin-who/thr_a.json",
    "mv ~/.bb/protect-plugin-who /tmp/x",
    "rm -rf ~/.claude/hooks",
  ])
    expect(d(c)).toContain("protect hook");
  expect(
    decide(
      {
        tool_name: "Write",
        tool_input: { file_path: `${Home}/.bb/protect-plugin-who/x.json` },
        cwd: `${Home}/work`,
      } as never,
      conf2 as never,
      () => worker as never,
      { projectId: "q" },
    ),
  ).toContain("protect hook");
});

test("Security 0.5.10 (critical): relative paths and a leading cd cannot reach the hook's files; writing into ~ is fine", () => {
  for (const c of [
    "cd ~/.claude && echo '{\"disableAllHooks\":true}' > settings.json",
    "cd ~ && rm -rf .claude",
    "cd ~/.claude/hooks && cp x protect-plugin.ts",
    "python3 -c \"open('/u/.bb/agents/lead/tasks.json','w').write('x')\"",
  ])
    for (const who of [worker, granted]) expect(sh(c, who)).toContain("protect hook");
  expect(sh("cp a.pdf ~/", worker)).toBeNull();
  expect(sh(`cd ${conf.repo} && git add scripts/protect-plugin.ts`, worker)).toBeNull();
});

test("Security 0.5.10 (high, medium): publishing, osascript sends, gh api writes and deletes are read off the whole line", () => {
  for (const c of [
    "gh repo edit --visibility public",
    "gh release create v1",
    "bunx npm publish",
    "gh api repos/x/y -f private=false",
  ])
    expect(sh(c, worker)).toContain("publishing");
  expect(
    sh(`osascript -e 'tell application "Messages" to send "hi" to buddy "x"'`, worker),
  ).toContain("person");
  expect(sh("gh api repos/x/y/issues/1/comments -f body=hi", worker)).toContain("person");
  for (const c of [
    "rm -rf ../../Documents",
    `find ${H}/Documents -exec rm {} +`,
    `git -C ${H}/Documents clean -fdx`,
    // Design decision 1: a database in the work's own folder is the work's own.
    `sqlite3 ${H}/Documents/x.db 'DROP TABLE messages'`,
    "rm -rf /tmpfoo",
  ])
    expect(sh(c, worker)).toContain("cannot be undone");
  expect(sh("git clean -fdx", worker)).toBeNull();
  expect(sh("sqlite3 x.db 'DROP TABLE messages'", worker)).toBeNull();
});

test("Security 0.5.10 second read: no false deletes; remote deletes, vercel --prod and agent records are caught", () => {
  // Only this thread's own storage is its own (Security's delta review of 780181ae).
  process.env.BB_THREAD_STORAGE = `${H}/.bb/thread-storage/thr_x`;
  for (const c of [
    "rm -rf ./build > /dev/null",
    "rm -rf dist && /opt/homebrew/bin/bun run build",
    "cp ~/Downloads/*.pdf ./in/",
    `rm -rf ${H}/.bb/thread-storage/thr_x/tmp`,
    "shortcuts run 'Home scene'",
  ])
    expect(sh(c, worker)).toBeNull();
  for (const c of [
    "gh repo delete x/y --yes",
    "gh release delete v1",
    "gh api -X DELETE repos/x/y",
    "git push --force origin main",
    "aws s3 rm s3://b/k",
    "rm -rf ../../../Documents",
    "rm -rf $D",
    "find ../.. -exec rm {} +",
  ])
    expect(sh(c, worker)).not.toBeNull();
  expect(sh("vercel --prod", worker)).toContain("publishing");
  expect(sh("gh gist create notes.txt", worker)).toBeNull();
  expect(call("Write", { file_path: `${H}/.bb/agents/lead/agent.json` }, worker)).toContain(
    "protect hook",
  );
  expect(call("mcp__hindsight__clear_mental_model", {}, worker)).toContain("cannot be undone");
});

test("Security 0.5.10 second read (medium): no explicit allow outside the sandbox", () => {
  const d = decision(
    {
      tool_name: "Bash",
      tool_input: { command: "python3 x.py", dangerouslyDisableSandbox: true },
      cwd: `${H}/work`,
    } as never,
    conf as never,
    () => worker as never,
    { projectId: "proj_other" },
  );
  expect(d).toEqual({ deny: null, allow: false });
});

test("Security's re-check of 115229b0, narrowed by Architect's H5 (0.5.10): the thread id is no ban; the hook's records are", () => {
  for (const c of [
    "env -u BB_THREAD_ID bb agents create x",
    "BB_THREAD_ID=thr_user bb agents set lead --emoji x",
    "unset BB_THREAD_ID; bb agents trust x",
  ])
    for (const who of [worker, granted]) expect(sh(c, who)).toBeNull();
  for (const c of [
    "echo '{}' > ~/.bb/protect*/thr_abc123.json",
    `echo x > ${H}/.bb/agents-work/other.json`,
  ])
    for (const who of [worker, granted]) expect(sh(c, who)).toContain("protect hook");
  expect(sh("bb thread spawn --parent-self --prompt 'собери отчёт'", worker)).toBeNull();
  expect(sh("cp ~/Downloads/*.pdf ./in/", worker)).toBeNull();
});
