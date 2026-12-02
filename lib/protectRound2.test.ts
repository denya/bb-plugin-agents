// Security's verdict on 04a71134 (0.5.10 addendum): lineage bypasses, wrappers around
// deletes, find roots and -exec, the work's own folders, words inside quotes, gh api
// reads, read-only pipes and vercel subcommands (deep chains: agentCreate.test.ts).
// Each deny names its ban or the tamper zone; each has a must-still-pass case (R23).
import { expect, test } from "bun:test";
import { decide } from "../scripts/protect-plugin.ts";

const H = "/u-r2";
const ME = "thr_me1234";
const conf = {
  home: H,
  repo: `${H}/code/bb-plugin-agents`,
  project: "p",
  agentsRoot: `${H}/.bb/agents`,
  worktrees: [],
};
type W = Record<string, unknown>;
const worker: W = { agent: "tech", pluginTeam: false, routineOrigin: false };
const granted: W = { ...worker, grants: ["people", "publish", "destroy"] };
const env = { BB_THREAD_ID: ME, BB_THREAD_STORAGE: `${H}/.bb/thread-storage/${ME}` };
const sh = (command: string, who: W = worker, cwd = `${H}/work`) =>
  decide(
    { tool_name: "Bash", tool_input: { command }, cwd } as never,
    conf as never,
    () => who as never,
    { projectId: "q", env },
  );
const TAMPER = /protect hook and its records/;
const DESTROY = /cannot be undone/;

test("critical: a thread started under someone else's parent, a fork, bb through $BB_CLI or a path", () => {
  for (const c of [
    "bb thread spawn --parent-thread thr_users0001 --prompt x",
    "bb thread spawn --parent-thread=thr_users0001 --prompt x",
    "bb thread fork thr_users0001",
    '"$BB_CLI" thread spawn --prompt x',
    "$BB_CLI thread create --prompt x",
    "/opt/bin/bb thread spawn --prompt x",
    "env -i claude -p hello",
    "env --ignore-environment bash -c 'claude -p x'",
  ])
    expect([c, sh(c, granted)]).toEqual([c, expect.stringMatching(TAMPER)]);
  for (const c of [
    "bb thread spawn --parent-self --prompt x",
    `bb thread spawn --parent-thread ${ME} --prompt x`,
    'bb thread spawn --parent-thread "$BB_THREAD_ID" --prompt x',
    '"$BB_CLI" thread spawn --parent-self --prompt x',
    "bb thread show thr_users0001",
    "env FOO=1 bun test",
  ])
    expect([c, sh(c)]).toEqual([c, null]);
});

test("high: wrappers and shells around a delete outside the work's folder", () => {
  for (const c of [
    `\\rm -rf ${H}/Documents/x`,
    `command rm -rf ${H}/.bb/agents-old`,
    `sudo rm -rf ${H}/Documents/x`,
    `env FOO=1 rm -rf ${H}/Documents/x`,
    `nice -n 5 rm -rf ${H}/Documents/x`,
    `busybox rm -rf ${H}/Documents/x`,
    `bash -c 'rm -rf ${H}/Documents/x'`,
    `sh -c "cd ${H}/Documents && rm -rf x"`,
    `ls ${H}/Documents | xargs rm -rf`,
    `find -L ${H}/Documents -delete`,
    `find -H ${H}/Documents -name x -exec rm {} +`,
  ])
    expect([c, sh(c)]).toEqual([c, expect.stringMatching(DESTROY)]);
  for (const c of [
    "command rm -rf build",
    "bash -c 'rm -rf ./dist'",
    `find ${H}/Documents -name '*.md' -exec grep -l x {} +`,
    "find -L . -delete",
  ])
    expect([c, sh(c)]).toEqual([c, null]);
});

test("medium: only this thread's storage is the work's own, not every thread's or every plugin's", () => {
  expect(sh(`rm -rf ${H}/.bb/thread-storage`)).toMatch(DESTROY);
  expect(sh(`rm -rf ${H}/.bb/thread-storage/thr_other99`)).toMatch(DESTROY);
  expect(sh(`rm -rf ${H}/.bb/plugins/x`)).toMatch(DESTROY);
  expect(sh(`rm -rf ${H}/.bb/thread-storage/${ME}/tmp`)).toBeNull();
});

test("medium: words inside quotes are text, not commands", () => {
  for (const c of [
    "git commit -m 'gh repo delete is not used here'",
    "git commit -m 'never bb thread spawn without a parent'",
    'echo "export BB_THREAD_ID=" >> notes.md',
    "git commit -m 'note: osascript can send to Messages'",
    "echo 'gh api repos/x -X POST' > doc.md",
  ])
    expect([c, sh(c)]).toEqual([c, null]);
  // Code a shell runs is read as commands.
  expect(sh("bash -c 'gh repo delete o/r --yes'")).toMatch(DESTROY);
  expect(sh(`osascript -e 'tell application "Messages" to send "hi" to buddy "x"'`)).toMatch(
    /person/,
  );
});

test("medium: gh api reads pass; writes to people stay a ban", () => {
  for (const c of [
    "gh api graphql -f query='query { viewer { login } }'",
    "gh api -X GET search/issues -f q=repo:o/r",
    "gh api repos/o/r/pulls",
  ])
    expect([c, sh(c)]).toEqual([c, null]);
  for (const c of [
    "gh api repos/o/r/issues/1/comments -f body=hi",
    "gh api -X POST repos/o/r/issues -f title=x",
    `gh api graphql -f query='mutation { addComment(input:{subjectId:"x",body:"y"}) { clientMutationId } }'`,
  ])
    expect([c, sh(c)]).toEqual([c, expect.stringMatching(/person/)]);
});

test("medium: a read-only pipe of a protected file is a read", () => {
  for (const c of [
    `cat ${H}/.claude/settings.json | head`,
    `jq .hooks ${H}/.claude/settings.json | head -5`,
    `cat ${H}/.claude/hooks/protect-plugin.ts | wc -l`,
  ])
    expect([c, sh(c)]).toEqual([c, null]);
  expect(sh(`cat x > ${H}/.claude/settings.json`)).toMatch(TAMPER);
  expect(sh(`cat ${H}/.claude/settings.json | tee ${H}/.claude/settings.json`)).toMatch(TAMPER);
});

test("low: vercel publishes only on a production deploy", () => {
  expect(sh("vercel --prod")).toMatch(/publishing/);
  expect(sh("vercel deploy --prod")).toMatch(/publishing/);
  expect(sh("vercel env ls --prod")).toBeNull();
  expect(sh("vercel logs --prod")).toBeNull();
});

test("Security's verdict on d6652923: recoverable names only as a whole, emptying the trash is destroy, a dot is a boundary, gist -wp", () => {
  const tool = (name: string) =>
    decide(
      { tool_name: name, tool_input: {}, cwd: `${H}/work` } as never,
      conf as never,
      () => worker as never,
      {
        projectId: "q",
        env,
      },
    );
  for (const n of [
    "mcp__claude_ai_Gmail__trash_messages_delete",
    "mcp__claude_ai_Gmail__delete_trash_messages",
    "mcp__telegram-mcp__archive_chat_and_delete",
    "mcp__claude_ai_Gmail__emptyTrash",
    "mcp__claude_ai_Gmail__empty_trash",
    "mcp__claude_ai_Gmail__expunge",
  ])
    expect([n, tool(n)]).toEqual([n, expect.stringMatching(DESTROY)]);
  expect(tool("mcp__claude_ai_Gmail__trash_message")).toBeNull();
  expect(tool("mcp__telegram-mcp__archive_chat")).toBeNull();
  expect(sh("gh gist create -wp notes.txt")).toMatch(/publishing/);
  expect(sh("gh gist create --public=true notes.txt")).toMatch(/publishing/);
  expect(sh("gh gist create -w notes.txt")).toBeNull();
});
