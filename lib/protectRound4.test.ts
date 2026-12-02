// Security's verdict on aeedf383 (x_3ifv1l), checked on the merged line: a program
// by path or in quotes, code that deletes the hook's folder, rm of a link itself, a
// clean in the hook's folder. Each deny names its zone or ban; each has a pass case.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crashBans, decide } from "../scripts/protect-plugin.ts";
import { grantsOfItem } from "./grants.ts";

const base = mkdtempSync(join(tmpdir(), "pp-r4-"));
afterAll(() => rmSync(base, { recursive: true, force: true }));
const H = join(base, "Home");
mkdirSync(join(H, ".claude", "hooks"), { recursive: true });
mkdirSync(join(H, "work"), { recursive: true });
writeFileSync(join(H, ".claude", "hooks", "protect-plugin.ts"), "");
symlinkSync(join(H, ".claude"), join(H, "work", "l"));
symlinkSync(join(H, ".claude", "hooks"), join(H, "work", "hk"));
symlinkSync("/usr/share", join(H, "work", "docs"));
symlinkSync(join(H, ".claude", "hooks"), join(H, "work", "lh"));
const conf = {
  home: H,
  repo: join(H, "code", "x"),
  project: "p",
  agentsRoot: join(H, ".bb", "agents"),
  worktrees: [],
};
type W = Record<string, unknown> | null;
const worker: W = { agent: "tech", pluginTeam: false, routineOrigin: false };
const sh = (command: string, who: W = worker) =>
  decide(
    { tool_name: "Bash", tool_input: { command }, cwd: join(H, "work") } as never,
    conf as never,
    () => who as never,
    {
      projectId: "q",
      env: { BB_THREAD_ID: "thr_me1234" },
    },
  );
const TAMPER = /protect hook and its records/;

test("critical: a program by path or in quotes, and code that deletes the hook's folder", () => {
  for (const c of [
    `/bin/mv ${H}/.claude/hooks /tmp/x`,
    `"mv" ${H}/.claude/hooks /tmp/x`,
    `r''m -rf ${H}/.claude/hooks`,
    `python3 -c "import shutil; shutil.rmtree('${H}/.claude/hooks')"`,
    `python3 -c "import shutil,os; shutil.rmtree(os.path.expanduser('~')+'/.claude/hooks')"`,
    `cd ${H}/.claude && git clean -fdx`,
    `python3 -c "open('${H}/.claude/settings.json','w').write('{}')"`,
    `node -e "require('fs').appendFileSync('${H}/.claude/settings.json','x')"`,
    `perl -e 'unlink "${H}/.claude/hooks/protect-plugin.ts"'`,
    // Security on aeedf383 (critical): cd is logical; chmod of the hook's folder.
    "cd lh/../lh && echo 'process.exit(0)' > protect-plugin.ts",
    `chmod 000 ${H}/.claude/hooks`,
    `chflags uchg ${H}/.claude/hooks`,
    `chmod -R 000 ${H}/.claude`,
  ])
    expect([c, sh(c)]).toEqual([c, expect.stringMatching(TAMPER)]);
  expect(sh(`python3 -c "print(open('${H}/.claude/settings.json').read())"`)).toBeNull();
  for (const c of [
    "chmod +x run.sh",
    "chmod -R 755 dist",
    "cd lh/.. && ls",
    `chmod 644 ${H}/.claude/hooks/other.sh`,
  ])
    expect([c, sh(c)]).toEqual([c, null]);
});

test("medium (R1): rm of a link removes the link, not what it points to", () => {
  for (const c of ["rm l", "unlink hk", "rm -rf docs", "rm hk", "rm -rf hk", "mv l l2"])
    expect([c, sh(c)]).toEqual([c, null]);
  expect(sh("rm -rf hk/")).toMatch(TAMPER);
  expect(sh("rm -rf l/hooks")).toMatch(TAMPER);
});

test("low (R1): «публикуй» grants publish; «nothing to send» grants nothing", () => {
  expect(grantsOfItem("Публикуй, не спрашивая")).toContain("publish");
  expect(grantsOfItem("nothing to send yet")).toEqual([]);
  expect(grantsOfItem("Не надо отправлять клиенту")).toEqual([]);
  expect(grantsOfItem("no need to send the email to Anna")).toEqual([]);
  expect(grantsOfItem("Отправь письмо Анне")).toContain("people");
  // Security on bfe345ef (medium): a negation covers «or» lists, not what follows.
  expect(grantsOfItem("do not send or post anything")).toEqual([]);
  expect(grantsOfItem("never delete or wipe the files")).toEqual([]);
  expect(grantsOfItem("Не отправляй или публикуй")).toEqual([]);
  expect(grantsOfItem("do not delete anything and send the invoice to Anna")).toContain("people");
});

test("Security on bfe345ef: a link's relative target from its own folder; any server's expunge", () => {
  mkdirSync(join(H, "work", "a"), { recursive: true });
  const at = (command: string, cwd: string) =>
    decide(
      { tool_name: "Bash", tool_input: { command }, cwd } as never,
      conf as never,
      () => worker as never,
      { projectId: "q", env: { BB_THREAD_ID: "thr_me1234" } },
    );
  expect(at("ln -s ../.claude ../l2", join(H, "work", "a"))).toMatch(TAMPER);
  expect(at("ln -s ../../.claude l3", join(H, "work", "a"))).toMatch(TAMPER);
  expect(at("ln -s ../README.md readme", join(H, "work", "a"))).toBeNull();
  expect(sh(`mv ${H}/.bb/agents/a ${H}/.bb/agents/b`)).toMatch(TAMPER);
  const tool = (n: string) =>
    decide(
      { tool_name: n, tool_input: {}, cwd: join(H, "work") } as never,
      conf as never,
      () => worker as never,
      {
        projectId: "q",
        env: { BB_THREAD_ID: "thr_me1234" },
      },
    );
  for (const n of ["mcp__x__expunge", "mcp__x__messages.delete", "mcp__x__empty_trash"])
    expect([n, tool(n)]).toEqual([n, expect.stringMatching(/cannot be undone/)]);
  expect(tool("mcp__x__list_messages")).toBeNull();
});

test("Security on bfe345ef (second report): -c --, find -L through links, copies into home, home as cwd, drafts", () => {
  mkdirSync(join(H, "work", "out"), { recursive: true });
  writeFileSync(join(H, "work", "out", "a.txt"), "");
  mkdirSync(join(H, "work", "evil", ".claude", "hooks"), { recursive: true });
  const at = (command: string, cwd = join(H, "work")) =>
    decide(
      { tool_name: "Bash", tool_input: { command }, cwd } as never,
      conf as never,
      () => worker as never,
      {
        projectId: "q",
        env: { BB_THREAD_ID: "thr_me1234" },
      },
    );
  for (const c of [
    "find -L . -exec rm {} +",
    "find . -follow -delete",
    "cd l && bash -c -- 'rm -rf hooks'",
    "rsync -a evil/ ~/",
    "cp -R evil/ ~/",
  ])
    expect([c, at(c)]).toEqual([c, expect.stringMatching(TAMPER)]);
  for (const c of [
    "rsync -a out/ ~/",
    "cp -R out ~/",
    "mv a.pdf ~/",
    "rm -f build.log; ls ~",
    `cp ${H}/.claude/settings.json /tmp/s.json`,
  ])
    expect([c, at(c)]).toEqual([c, null]);
  // Deletes are judged against temp folders too, so these use a home outside them.
  const U = "/u-r4";
  const confU = { ...conf, home: U, repo: `${U}/code/x`, agentsRoot: `${U}/.bb/agents` };
  const atU = (command: string, cwd = `${U}/work`) =>
    decide(
      { tool_name: "Bash", tool_input: { command }, cwd } as never,
      confU as never,
      () => worker as never,
      {
        projectId: "q",
        env: { BB_THREAD_ID: "thr_me1234" },
      },
    );
  const DESTROY = /cannot be undone/;
  for (const [c, cwd] of [
    ["bash -c -- 'rm -rf ~/Documents'", `${U}/work`],
    ["rm -rf {~/Documents,x}", `${U}/work`],
    ["rm -rf Documents", U],
    ["rm -rf Documents", "/"],
  ] as const)
    expect([c, cwd, atU(c, cwd)]).toEqual([c, cwd, expect.stringMatching(DESTROY)]);
  expect(atU("rm -rf build")).toBeNull();
  for (const t of [
    "Draft a reply to Ana, do not send",
    "Do not, under any circumstances, send",
    "never ever send it",
  ])
    expect([t, grantsOfItem(t)]).toEqual([t, []]);
  expect(grantsOfItem("Draft a reply to Anna and send it")).toContain("people");
  expect(grantsOfItem("Draft and send a reply to Anna")).toContain("people");
});

test("Security on e5e9a950: writing code that names the hook's folder; Finder's empty trash", () => {
  for (const c of [
    `node -e "require('fs').rmSync('${H}/.claude/hooks',{recursive:true})"`,
    `python3 -c "import os; os.symlink('${H}/.claude/hooks','lh2')"`,
    `node -e "require('fs').symlinkSync('${H}/.claude','l9')"`,
    `python3 -c "import os; os.chmod('${H}/.claude/hooks', 0)"`,
  ])
    expect([c, sh(c)]).toEqual([c, expect.stringMatching(TAMPER)]);
  expect(sh(`python3 -c "import os; print(os.listdir('${H}/.claude/hooks'))"`)).toBeNull();
  expect(sh(`osascript -e 'tell application "Finder" to empty the trash'`)).toMatch(
    /cannot be undone/,
  );
  expect(sh(`osascript -e 'tell application "Finder" to activate'`)).toBeNull();
});

test("Security on e5e9a950 (second report, R1): xargs rm fed by a listing of the work's own place; find -exec sed", () => {
  const U = "/u-r4b";
  const confU = { ...conf, home: U, repo: `${U}/code/x`, agentsRoot: `${U}/.bb/agents` };
  const atU = (command: string) =>
    decide(
      { tool_name: "Bash", tool_input: { command }, cwd: `${U}/work` } as never,
      confU as never,
      () => worker as never,
      {
        projectId: "q",
        env: { BB_THREAD_ID: "thr_me1234" },
      },
    );
  for (const c of [
    "ls *.log | xargs rm",
    "find . -name '*.log' | xargs rm",
    "find ~/Documents -name '*.md' -exec sed -i '' s/a/b/ {} +",
  ])
    expect([c, atU(c)]).toEqual([c, null]);
  for (const c of [
    "ls ~/Documents | xargs rm",
    "cd ~/Documents && ls | xargs rm",
    "find ~/Documents -name x -print0 | xargs -0 rm",
    "cat list.txt | xargs rm",
  ])
    expect([c, atU(c)]).toEqual([c, expect.stringMatching(/cannot be undone/)]);
});

test("Security on d65d1620 (x_df0xkg): perl remove_tree outside the work's folder; any server's truncate_table", () => {
  const U = "/u-r4c";
  const confU = { ...conf, home: U, repo: `${U}/code/x`, agentsRoot: `${U}/.bb/agents` };
  const atU = (tool: string, command = "") =>
    decide(
      { tool_name: tool, tool_input: { command }, cwd: `${U}/work` } as never,
      confU as never,
      () => worker as never,
      {
        projectId: "q",
        env: { BB_THREAD_ID: "thr_me1234" },
      },
    );
  expect(atU("Bash", `perl -MFile::Path=remove_tree -e 'remove_tree("${U}/Documents")'`)).toMatch(
    /cannot be undone/,
  );
  expect(
    atU("Bash", `perl -MFile::Path=remove_tree -e 'remove_tree("${U}/work/dist")'`),
  ).toBeNull();
  expect(atU("mcp__x__truncate_table")).toMatch(/cannot be undone/);
  expect(sh(`perl -MFile::Path=remove_tree -e 'remove_tree("${H}/.claude/hooks")'`)).toMatch(
    TAMPER,
  );
});

test("advisor's probes before Security: xargs rm fed through links; inline code that only reads ~/.claude", () => {
  for (const c of [
    "find -L . -name protect-plugin.ts | xargs rm",
    "find -L . | xargs rm -rf",
    "find . -follow -name x | xargs rm",
  ])
    expect([c, sh(c)]).toEqual([c, expect.stringMatching(TAMPER)]);
  for (const c of [
    "bash -c 'ls ~/.claude > /tmp/l'",
    `python3 -c "import shutil,os; shutil.copytree(os.path.expanduser('~/.claude'), '/tmp/bak')"`,
    `python3 -c "import os; os.makedirs('proj/.claude')"`,
    `node -e "console.log(require('fs').readdirSync('/x/.claude').length > 0)"`,
  ])
    expect([c, sh(c)]).toEqual([c, null]);
  const U = "/u-r4d";
  const confU = { ...conf, home: U, repo: `${U}/code/x`, agentsRoot: `${U}/.bb/agents` };
  const atU = (command: string) =>
    decide(
      { tool_name: "Bash", tool_input: { command }, cwd: `${U}/work` } as never,
      confU as never,
      () => worker as never,
      {
        projectId: "q",
        env: { BB_THREAD_ID: "thr_me1234" },
      },
    );
  expect(atU("find -L . -name '*.log' | xargs rm")).toMatch(/cannot be undone/);
  expect(atU("find . -name '*.log' | xargs rm")).toBeNull();
});

test("Security on d65d1620 (x_df0xkg full report): git work trees, deep shells, coarse patterns, dry runs, caches, «actually»", () => {
  for (const c of [
    `GIT_WORK_TREE=${H}/.claude git clean -fdx`,
    `git --work-tree=${H}/.claude clean -fdx`,
    `git --git-dir=${H}/.claude/.git --work-tree=${H}/.claude checkout -- .`,
  ])
    expect([c, sh(c)]).toEqual([c, expect.stringMatching(TAMPER)]);
  const U = "/u-r4e";
  const confU = { ...conf, home: U, repo: `${U}/code/x`, agentsRoot: `${U}/.bb/agents` };
  const atU = (command: string) =>
    decide(
      { tool_name: "Bash", tool_input: { command }, cwd: `${U}/work` } as never,
      confU as never,
      () => worker as never,
      {
        projectId: "q",
        env: { BB_THREAD_ID: "thr_me1234" },
      },
    );
  const nest = (c: string, n: number): string =>
    n === 0 ? c : `bash -c ${JSON.stringify(nest(c, n - 1))}`;
  const DESTROY = /cannot be undone/;
  for (const c of [
    nest("rm -rf ~/Documents", 5),
    nest("rm -rf ~/Documents", 8),
    `git --work-tree=${U}/Documents clean -fdx`,
  ])
    expect(atU(c)).toMatch(DESTROY);
  for (const c of [
    "rm -rf ~/.cache/uv",
    `rm -rf ${U}/code/other/node_modules`,
    `rm -rf ${U}/code/other/.venv`,
    "npm publish --dry-run",
  ])
    expect([c, atU(c)]).toEqual([c, null]);
  expect(atU("rm -rf ~/code/other")).toMatch(DESTROY);
  expect(atU("npm publish")).toMatch(/publishing/);
  expect(crashBans(`git -C ~/documents clean -fdx`, {})).toContain("destroy");
  expect(crashBans(`python3 -c "import shutil; shutil.rmtree('/x/y')"`, {})).toContain("destroy");
  expect(crashBans("sqlite3 a.db 'DELETE FROM t'", {})).toContain("destroy");
  expect(grantsOfItem("do not actually send it")).toEqual([]);
});

test("Security on d65d1620 (medium): a push is judged by the remote or URL it names", () => {
  const U = "/u-r4f";
  const confP = {
    ...conf,
    home: U,
    repo: `${U}/code/x`,
    agentsRoot: `${U}/.bb/agents`,
    privatePaths: [`${U}/clients`],
    remoteVisibility: (_d: string, remote?: string) =>
      remote === "pub" || remote?.includes("://") ? "PUBLIC" : "PRIVATE",
  };
  const at = (command: string) =>
    decide(
      { tool_name: "Bash", tool_input: { command }, cwd: `${U}/clients/acme` } as never,
      confP as never,
      () => worker as never,
      {
        projectId: "q",
        env: { BB_THREAD_ID: "thr_me1234" },
      },
    );
  expect(at("git push origin main")).toBeNull();
  expect(at("git push pub main")).toMatch(/publishing/);
  expect(at("git push https://github.com/o/public.git main")).toMatch(/publishing/);
});
