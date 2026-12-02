// Security's verdict on 59dc8f52: links and subshells around the hook's files, code a
// shell reads from stdin, env -i only around a program that runs agents, bulk deletes
// outside the work's folder, reads piped into tee, spam marks. Each deny names its ban
// or the tamper zone; each has a must-still-pass case (R23).
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decide } from "../scripts/protect-plugin.ts";
import { caseSensitiveFs } from "./caseFs.ts";

const base = mkdtempSync(join(tmpdir(), "pp-r3-"));
afterAll(() => rmSync(base, { recursive: true, force: true }));
const H = join(base, "Home");
mkdirSync(join(H, ".claude", "hooks"), { recursive: true });
mkdirSync(join(H, "work"), { recursive: true });
writeFileSync(join(H, ".claude", "hooks", "protect-plugin.ts"), "");
symlinkSync(join(H, ".claude"), join(H, "work", "l"));
const conf = {
  home: H,
  repo: join(H, "code", "bb-plugin-agents"),
  project: "p",
  agentsRoot: join(H, ".bb", "agents"),
  worktrees: [],
};
type W = Record<string, unknown> | null;
const worker: W = { agent: "tech", pluginTeam: false, routineOrigin: false };
const granted: W = { ...worker, grants: ["people", "publish", "destroy"] };
const ME = "thr_me1234";
const env = { BB_THREAD_ID: ME };
const sh = (command: string, who: W = worker, cwd = join(H, "work"), h = conf) =>
  decide(
    { tool_name: "Bash", tool_input: { command }, cwd } as never,
    h as never,
    () => who as never,
    {
      projectId: "q",
      env,
    },
  );
const TAMPER = /protect hook and its records/;
const DESTROY = /cannot be undone/;

test.skipIf(caseSensitiveFs)(
  "critical: a link to ~/.claude, through a subshell, pushd, bash -c or stdin",
  () => {
    for (const who of [worker, granted])
      for (const c of [
        "( cd l && rm -rf hooks )",
        "pushd l && rm -rf hooks",
        "bash -c 'cd l && rm -rf hooks'",
        "cd l && find . -delete",
        "cd l && rm -f *",
        "echo 'rm -rf l/hooks' | sh",
        "bash <<< 'rm -rf l/hooks'",
        "bash <<'EOF'\nrm -rf l/hooks\nEOF",
      ])
        expect([c, sh(c, who)]).toEqual([c, expect.stringMatching(TAMPER)]);
    expect(sh("echo 'make test' | sh")).toBeNull();
  },
);

const U = "/u-r3";
const confU = { ...conf, home: U, repo: `${U}/code/x`, agentsRoot: `${U}/.bb/agents` };
const shU = (c: string, who: W = worker) => sh(c, who, `${U}/work`, confU);

test("high: code a shell reads from stdin is read as commands", () => {
  for (const c of [
    `echo 'rm -rf ${U}/Documents' | sh`,
    `bash <<< 'rm -rf ${U}/Documents'`,
    `bash <<'EOF'\nrm -rf ${U}/Documents\nEOF`,
    `printf 'gh repo delete o/r --yes' | bash`,
  ])
    expect([c, shU(c)]).toEqual([c, expect.stringMatching(DESTROY)]);
  expect(shU(`cat <<'EOF' > notes.md\nrm -rf ${U}/Documents\nEOF`)).toBeNull();
});

test("medium: bulk deletes outside the work's folder; one named file and the work's own pass", () => {
  for (const c of [
    `rm -f ${U}/Documents/*.pdf`,
    `ls ${U}/Documents | xargs -0 rm -f`,
    `find ${U}/Documents -name '*.pdf' -exec perl -e 'unlink @ARGV' {} +`,
  ])
    expect([c, shU(c)]).toEqual([c, expect.stringMatching(DESTROY)]);
  for (const c of [
    `rm -f ${U}/Documents/old.pdf`,
    "rm -f *.log",
    `find ${U}/Documents -name '*.md' -exec wc -l {} +`,
  ])
    expect([c, shU(c)]).toEqual([c, null]);
});

test("R1 (decision of 16:02), H5 (0.5.10): env -i and another thread id are not tamper", () => {
  for (const c of [
    "env -i claude -p hi",
    "env -i PATH=/usr/bin make test",
    "nohup env -i true",
    `BB_THREAD_ID=${ME} bb agents ls`,
  ])
    expect([c, sh(c)]).toEqual([c, null]);
  expect(sh("BB_THREAD_ID=thr_other bb agents ls")).toBeNull();
});

test.skipIf(caseSensitiveFs)(
  "Security's verdict on 59dc8f52 (high): unpacking, a recursive copy or a checkout into the hook's folder",
  () => {
    for (const who of [worker, granted])
      for (const c of [
        `tar -C ${H}/.claude -xf x.tar`,
        `tar -xf x.tar -C ${H}`,
        `unzip -o x.zip -d ${H}/.claude`,
        `cp -R evil/ ${H}/.claude/`,
        `git -C ${H}/.claude checkout -- .`,
        "find -L . -name protect-plugin.ts -delete",
        "D=l; rm -rf $D/hooks",
        "cd l && cd hooks && rm -f protect-plugin.ts",
      ])
        expect([c, sh(c, who)]).toEqual([c, expect.stringMatching(TAMPER)]);
    for (const c of [
      "tar -xf x.tar",
      "tar -tf x.tar",
      "unzip -o x.zip -d out",
      `cp a.pdf ${H}/`,
      "cp -R src/ dist/",
      "git checkout -- .",
    ])
      expect([c, sh(c)]).toEqual([c, null]);
  },
);

test.skipIf(caseSensitiveFs)(
  "low (R1): a read piped into tee or a redirect elsewhere is a read; into the hook's files it is not",
  () => {
    expect(sh(`cat ${H}/.claude/settings.json | tee /tmp/x`)).toBeNull();
    expect(sh(`cat ${H}/.claude/settings.json > /tmp/x`)).toBeNull();
    expect(sh(`cat x | tee ${H}/.claude/settings.json`)).toMatch(TAMPER);
    expect(sh(`echo x > l/settings.json`)).toMatch(TAMPER);
  },
);

test("low (R1): marking spam is recoverable", () => {
  for (const t of [
    "mcp__claude_ai_Gmail__mark_thread_spam",
    "mcp__claude_ai_Gmail__unmark_message_spam",
  ])
    expect(
      decide(
        { tool_name: t, tool_input: {}, cwd: H } as never,
        conf as never,
        () => worker as never,
        {
          projectId: "q",
        },
      ),
    ).toBeNull();
});
