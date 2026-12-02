// Security's verdict on aeedf383 (x_3ifv1l), checked on the merged line: a program
// by path or in quotes, code that deletes the hook's folder, rm of a link itself, a
// clean in the hook's folder. Each deny names its zone or ban; each has a pass case.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decide } from "../scripts/protect-plugin.ts";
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
});
