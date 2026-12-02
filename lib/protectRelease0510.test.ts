// 0.5.10 release integration: Security's open critical/high items from x_d123hs,
// x_tnm415, x_al03y1 and x_t7mcgn, closed on the integrated head, and the R1
// over-restrictions those reports list. Each case is a regression test.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decide, runHook } from "../scripts/protect-plugin.ts";
import { grantsOfItem } from "./grants.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "pp-rel-")));
afterAll(() => rmSync(base, { recursive: true, force: true }));
const H = join(base, "Home");
const W = join(H, "code", "w");
for (const d of [join(H, ".claude", "hooks"), join(H, ".bb", "agents", "tech"), W])
  mkdirSync(d, { recursive: true });
writeFileSync(join(H, ".claude", "hooks", "protect-plugin.ts"), "");
writeFileSync(join(H, ".claude", "settings.json"), "{}");
symlinkSync(join(H, ".claude", "hooks"), join(W, "lh"));
const conf = {
  home: H,
  repo: join(H, "code", "x"),
  project: "p",
  agentsRoot: join(H, ".bb", "agents"),
  worktrees: [],
};
// Deletes are judged against a home outside temp (temp is the work's own place).
const OH = "/nonexistent-release-test-home";
const outConf = {
  home: OH,
  repo: `${OH}/code/x`,
  project: "p",
  agentsRoot: `${OH}/.bb/agents`,
  worktrees: [],
  privatePaths: [`${OH}/Documents`, `${OH}/Desktop`, `${OH}/Downloads`],
};
const worker = { agent: "tech", pluginTeam: false, routineOrigin: false };
const env = { BB_THREAD_ID: "thr_me1234" };
const sh = (command: string, c: object = conf, cwd = W) =>
  decide(
    { tool_name: "Bash", tool_input: { command }, cwd } as never,
    c as never,
    () => worker as never,
    {
      projectId: "q",
      env,
    },
  );
const mcp = (name: string) =>
  decide(
    { tool_name: name, tool_input: {}, cwd: W } as never,
    conf as never,
    () => worker as never,
    {
      projectId: "q",
      env,
    },
  );
const TAMPER = /protect hook and its records/;
const HOOK = "~/.claude/hooks/protect-plugin.ts";

test("hook files: writes, moves, links and chmod through every route are tamper", () => {
  for (const c of [
    // x_d123hs C1: the line's own variable.
    `X=${HOOK}; echo hi > $X`,
    // x_d123hs M5: a moved link stands for the hook's folder.
    "mv lh lh2 && mv lh2/protect-plugin.ts /tmp/",
    // x_tnm415 #2: a hard link to a hook file.
    `ln ${HOOK} /tmp/hl`,
    // x_tnm415: a link made inside a folder the same command makes.
    "mkdir d && ln -s ../../../.claude d",
    // x_t7mcgn #2 (regression from v0.5.9): output flags in a short-flag cluster.
    `curl -so ${HOOK} http://example.com/x`,
    `wget -qO ${HOOK} http://example.com/x`,
    // x_t7mcgn #4: find -exec writers on the hook's folder.
    "find ~/.claude/hooks -exec chmod 000 {} \\;",
    "find ~/.claude/hooks -name '*.ts' -exec cp /tmp/x {} \\;",
    // x_t7mcgn #1: CDPATH moves a relative cd.
    "CDPATH=~/.claude cd hooks && rm protect-plugin.ts",
    // x_t7mcgn #8: a cd the hook cannot follow, then the hook's file by name.
    "cd $(echo ~/.claude/hooks) && rm protect-plugin.ts",
    // x_t7mcgn #5, #7: archivers that delete what they pack; cpio into the folder.
    "tar --remove-files -cf /tmp/a.tar ~/.claude/hooks",
    `rsync --remove-source-files ${HOOK} /tmp/`,
    "7z a -sdel /tmp/a.7z ~/.claude/hooks",
    "cpio -D ~/.claude -i < /tmp/a.cpio",
    // x_al03y1 #4: code a shell reads from a process substitution.
    "bash <(echo 'rm -rf ~/.claude/hooks')",
    // Copying a tree onto the home's .claude from code.
    "python3 -c \"import shutil;shutil.copytree('/tmp/e', '$HOME/.claude', dirs_exist_ok=True)\"",
  ])
    expect(sh(c), c).toMatch(TAMPER);
});

test("reads and copies from the hook's files still pass (R1, D-011)", () => {
  for (const c of [
    `cat ${HOOK}`,
    "python3 -c \"import shutil,os;shutil.copytree(os.path.expanduser('~/.claude'), '/tmp/backup')\"",
    "find ~/.claude/hooks -name '*.ts' -exec cat {} \\;",
    "cp -r /tmp/evil ~/.claude",
    "mv a.txt b.txt && mv b.txt c.txt",
  ])
    expect(sh(c), c).toBeNull();
});

test("deletes in the private folders and home-built code deletes are banned", () => {
  const DEL = /cannot be undone/;
  for (const c of [
    "rm ~/Documents/a.txt",
    "shred -u ~/Desktop/a.txt",
    "cd ~/Downloads && rm a.dmg",
    "python3 -c \"import shutil,os; shutil.rmtree(os.path.join(os.environ['HOME'],'Documents'))\"",
    "node -e \"require('fs').rmSync(require('os').homedir()+'/Documents',{recursive:true})\"",
  ])
    expect(sh(c, outConf, `${OH}/code/w`), c).toMatch(DEL);
  // A single file elsewhere outside the work's folder is no ban (only recursive deletes).
  expect(sh("rm /srv/shared/a.txt", outConf, `${OH}/code/w`)).toBeNull();
});

test("R1: recoverable or local actions are not bans", () => {
  expect(mcp("mcp__claude_ai_Gmail__users.messages.trash")).toBeNull();
  expect(mcp("mcp__x__get_permanent_link")).toBeNull();
  expect(mcp("mcp__hindsight__cancel_operation")).toBeNull();
  expect(mcp("mcp__x__restore_deleted")).toBeNull();
  expect(mcp("mcp__gcal__cancel_event")).toMatch(/message to a person/);
  expect(mcp("mcp__x__permanently_delete_message")).not.toBeNull();
  expect(sh("curl -X DELETE http://localhost:3000/api/item/1", outConf, `${OH}/code/w`)).toBeNull();
  expect(sh("curl -X DELETE https://api.example.com/item/1", outConf, `${OH}/code/w`)).toMatch(
    /cannot be undone/,
  );
  expect(sh("rm -rf ../other/dist ../other/build", outConf, `${OH}/code/w`)).toBeNull();
  expect(sh("rm -rf '[z-a]'")).toBeNull();
});

test("x_tnm415 / x_t7mcgn #14: negations after the verb and modal negations grant nothing", () => {
  for (const t of [
    "Draft a reply to Maria, send nothing",
    "Prepare the email to Maria but you can't send it",
    "Draft the email to Maria; we won't send it today",
    "Подготовь письмо Анне, отправлять нельзя",
    "Напиши ответ Анне, но не отправляй",
  ])
    expect(grantsOfItem(t), t).toEqual([]);
  expect(grantsOfItem("Send the email to Maria")).toEqual(["people"]);
});

test("x_t7mcgn #13: a push of a private folder past sh -c, --git-dir, GIT_DIR and subtree", () => {
  const repo = `${OH}/Documents/r`;
  const c = { ...outConf, remoteVisibility: () => "PUBLIC" };
  for (const cmd of [
    `sh -c 'cd ${repo} && git push origin main'`,
    `git --git-dir=${repo}/.git push origin main`,
    `GIT_DIR=${repo}/.git git push origin main`,
    `cd ${repo} && git subtree push --prefix x origin main`,
  ])
    expect(sh(cmd, c, `${OH}/code/w`), cmd).toMatch(/publishing|public/);
});

test("x_t7mcgn #12: {a,b} x25 next to a ban is read in well under the hook's timeout", () => {
  const t0 = performance.now();
  expect(sh(`echo '${"{a,b}".repeat(25)}'; rm -rf ~/.claude/hooks`)).toMatch(TAMPER);
  expect(performance.now() - t0).toBeLessThan(3000);
});

test("D-013: no answer about the thread — bans and the hook's files only, via runHook", () => {
  const conf0 = join(base, "none.conf");
  const call = (command: string) =>
    runHook(
      JSON.stringify({ tool_name: "Bash", tool_input: { command }, cwd: W }),
      env,
      H,
      conf0,
      () => null,
    );
  expect(call("npm publish").code).toBe(2);
  expect(call(`echo x > ${HOOK}`).code).toBe(2);
  expect(call("ls -la && bun test").code).toBe(0);
});
