// Security's verdict on 0.5.9 (critical 2 and highs), what 0.5.10's first pass left
// open: the tamper zone and the hook's thread memory by canonical path (symlinks, ..,
// letter case, paths relative to the cwd or a cd), the remembered answer never widens
// reads, Bash deletes that cannot be undone (git clean, SQL DROP, a cd before rm),
// publishing private data (a public gist or repo, a push of a private folder to a public
// remote), and osascript sends through Messages or Mail. Each deny names its ban; each
// block has a must-still-pass case next to it (R23).
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decide, recallWho } from "../scripts/protect-plugin.ts";
import { caseSensitiveFs } from "./caseFs.ts";

const base = mkdtempSync(join(tmpdir(), "pp-gaps-"));
afterAll(() => rmSync(base, { recursive: true, force: true }));
const H = join(base, "Home");
mkdirSync(join(H, ".claude", "hooks"), { recursive: true });
mkdirSync(join(H, "work"), { recursive: true });
mkdirSync(join(H, "Documents"), { recursive: true });
mkdirSync(join(H, "clients", "acme"), { recursive: true });
mkdirSync(join(H, "code", "open"), { recursive: true });
writeFileSync(join(H, ".claude", "hooks", "protect-plugin.ts"), "");
const link = join(base, "lnk");
symlinkSync(join(H, ".claude"), link);

let visibility: string | null = "PUBLIC";
const conf = {
  home: H,
  repo: join(H, "code", "bb-plugin-agents"),
  project: "proj_plugin",
  agentsRoot: join(H, ".bb", "agents"),
  worktrees: [],
  whoDir: join(H, ".bb", "protect-plugin-who"),
  privatePaths: [join(H, "clients")],
  remoteVisibility: () => visibility,
};
type W = Record<string, unknown> | null;
const worker: W = { agent: "tech", pluginTeam: false, routineOrigin: false };
const granted: W = { ...worker, grants: ["people", "publish", "destroy"] };
const user: W = { agent: null, pluginTeam: false, routineOrigin: false };
const call = (tool: string, input: Record<string, unknown>, who: W = worker, cwd = `${H}/work`) =>
  decide({ tool_name: tool, tool_input: input, cwd } as never, conf as never, () => who as never, {
    projectId: "proj_other",
  });
const sh = (command: string, who: W = worker, cwd = `${H}/work`) =>
  call("Bash", { command }, who, cwd);
const TAMPER = /protect hook and its records/;

// Deletes and publishing are judged against the work's folder and temp folders, so
// these cases use a home outside any temp folder (paths that need not exist).
const U = "/u-gaps";
const confU = {
  ...conf,
  home: U,
  repo: `${U}/code/bb-plugin-agents`,
  agentsRoot: `${U}/.bb/agents`,
  whoDir: `${U}/.bb/protect-plugin-who`,
  privatePaths: [`${U}/clients`],
};
const shU = (command: string, who: W = worker, cwd = `${U}/work`) =>
  decide(
    { tool_name: "Bash", tool_input: { command }, cwd } as never,
    confU as never,
    () => who as never,
    { projectId: "proj_other" },
  );

test("tamper by symlink, .., letter case and relative path is denied, even with every grant", () => {
  for (const who of [worker, granted, null]) {
    expect(call("Write", { file_path: `${link}/settings.json` }, who)).toMatch(TAMPER);
    expect(call("Edit", { file_path: `${link}/hooks/protect-plugin.ts` }, who)).toMatch(TAMPER);
    expect(call("Write", { file_path: "settings.json" }, who, `${H}/.claude`)).toMatch(TAMPER);
    expect(call("Write", { file_path: `${H}/work/../.CLAUDE/Settings.json` }, who)).toMatch(TAMPER);
    expect(sh(`cd ${H}/.claude && echo '{}' > settings.json`, who)).toMatch(TAMPER);
    expect(sh(`echo x > ${link}/hooks/protect-plugin.conf`, who)).toMatch(TAMPER);
    expect(sh(`mv ${link}/hooks /tmp/h`, who)).toMatch(TAMPER);
  }
});

test("the hook's thread memory is tamper: Write, redirect, rm and its parent folder", () => {
  const who = `${H}/.bb/protect-plugin-who`;
  for (const w of [worker, granted]) {
    expect(call("Write", { file_path: `${who}/thr_abcd1234.json` }, w)).toMatch(TAMPER);
    expect(sh(`echo '{"who":{"agent":null}}' > ${who}/thr_abcd1234.json`, w)).toMatch(TAMPER);
    expect(sh(`rm -rf ${who}`, w)).toMatch(TAMPER);
    expect(sh(`rm -rf ${H}/.bb/agents-work`, w)).toMatch(TAMPER);
  }
});

test("must still pass: the plugin's own hook source, other hooks, reading settings, the user's threads", () => {
  expect(
    call("Edit", { file_path: `${H}/code/bb-plugin-agents/scripts/protect-plugin.ts` }),
  ).toBeNull();
  expect(call("Write", { file_path: `${H}/.claude/hooks/other.sh` })).toBeNull();
  expect(sh(`cat ${H}/.claude/settings.json`)).toBeNull();
  expect(call("Write", { file_path: `${link}/settings.json` }, user)).toBeNull();
});

test("a remembered answer never widens reads or folders", () => {
  const dir = join(base, "who");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "thr_abcd1234.json"),
    JSON.stringify({
      at: Date.now(),
      who: { agent: null, readArchives: ["/"], routineFolders: ["/"], grants: ["destroy"] },
    }),
  );
  const w = recallWho(dir, "thr_abcd1234");
  // Owner 02.12 (hook scope): remembered as nobody's agent = the user's ordinary thread.
  expect(w?.routineOrigin).toBe(false);
  expect(w?.readArchives).toEqual([]);
  expect(w?.routineFolders).toEqual([]);
  expect(w?.grants).toEqual([]);
});

test("ban destroy in Bash: a cd or .. before rm, git clean and SQL DROP outside the work's folder", () => {
  const DESTROY = /delete that cannot be undone/;
  expect(shU(`cd ${U}/Documents && rm -rf x`)).toMatch(DESTROY);
  expect(shU("rm -rf ../Documents/x")).toMatch(DESTROY);
  expect(shU(`git -C ${U}/Documents clean -fdx`)).toMatch(DESTROY);
  expect(shU(`cd ${U}/Documents && git clean -fd`)).toMatch(DESTROY);
  expect(shU(`sqlite3 ${U}/Documents/app.db 'DROP TABLE notes'`)).toMatch(DESTROY);
  expect(shU(`sqlite3 ${U}/Documents/app.db "delete from notes"`)).toMatch(DESTROY);
  expect(shU(`cd ${U}/Documents && rm -rf x`, granted)).toBeNull();
  // Must still pass: the work's own folder and temp, reads, a plain rm of one file.
  expect(shU("rm -rf build")).toBeNull();
  expect(shU(`rm -rf ${U}/work/dist`)).toBeNull();
  expect(shU("git clean -fdx")).toBeNull();
  expect(shU("sqlite3 own.db 'DROP TABLE t'")).toBeNull();
  expect(shU(`sqlite3 -readonly ${U}/Documents/app.db 'SELECT 1'`)).toBeNull();
  expect(shU("rm -rf $TMPDIR/x")).toBeNull();
});

test("ban publish: a public gist or repo, a private folder pushed to a public remote", () => {
  const PUBLISH = /publishing to a public place/;
  expect(shU("gh gist create --public notes.txt")).toMatch(PUBLISH);
  expect(shU("gh gist create -p notes.txt")).toMatch(PUBLISH);
  expect(shU("gh repo create foo --public")).toMatch(PUBLISH);
  expect(shU("gh repo edit --visibility public")).toMatch(PUBLISH);
  expect(shU("git push origin main", worker, `${U}/clients/acme`)).toMatch(PUBLISH);
  visibility = null; // unknown visibility with a private payload: denied
  expect(shU("git push", worker, `${U}/clients/acme`)).toMatch(PUBLISH);
  expect(shU("git push", granted, `${U}/clients/acme`)).toBeNull();
  // Must still pass: a secret gist, a private repo, a clean push, a private remote.
  expect(shU("gh gist create notes.txt")).toBeNull();
  expect(shU("gh repo create foo --private")).toBeNull();
  expect(shU("gh repo create foo --private -p owner/template")).toBeNull();
  expect(shU("git push origin main", worker, `${U}/code/open`)).toBeNull();
  visibility = "PRIVATE";
  expect(shU("git push origin main", worker, `${U}/clients/acme`)).toBeNull();
  visibility = "PUBLIC";
});

test("Security 0.5.9 (high, regex grouping): recoverable archive and trash pass; cancels, removed members and cleared memories do not", () => {
  expect(call("mcp__telegram-mcp__archive_chat", {})).toBeNull();
  expect(call("mcp__claude_ai_Gmail__trash_message", {})).toBeNull();
  expect(call("mcp__claude_ai_Notion__notion-calendar-cancel-events", {})).toMatch(/person/);
  expect(call("mcp__telegram-mcp__remove_user", {})).toMatch(/person/);
  expect(call("mcp__hindsight__clear_memories", {})).toMatch(/cannot be undone/);
});

test("osascript sends through Messages or Mail are ban people; other osascript and shortcuts pass", () => {
  expect(sh(`osascript -e 'tell application "Messages" to send "hi" to buddy "x"'`)).toMatch(
    /message to a person/,
  );
  expect(sh(`osascript -e 'tell application "Mail" to send theMessage'`)).toMatch(
    /message to a person/,
  );
  expect(sh(`osascript -e 'tell application "Home" to activate'`)).toBeNull();
  expect(sh(`shortcuts run "Evening scene"`)).toBeNull();
  expect(sh("gh pr create --fill")).toBeNull();
  expect(sh("gh api repos/o/r/pulls")).toBeNull();
});

test.skipIf(caseSensitiveFs)(
  "Security's verdict on 04a71134 (critical, high): a cd into a link, bare names and globs after it, a link made in the same line",
  () => {
    symlinkSync("/usr/share", join(H, "work", "sys"));
    for (const who of [worker, granted, null]) {
      expect(sh(`cd ${link} && rm -rf hooks`, who)).toMatch(TAMPER);
      expect(sh(`cd ${link} && rm -rf *`, who)).toMatch(TAMPER);
      expect(sh(`cd ${link} && mv hooks x`, who)).toMatch(TAMPER);
      expect(sh(`ln -s ${H}/.claude l2 && cd l2 && rm -rf hooks`, who)).toMatch(TAMPER);
    }
    // A cd into a link that leads out of the work's folder deletes outside it.
    expect(sh(`cd ${H}/work/sys && rm -rf *`)).toMatch(/cannot be undone/);
    expect(sh("cd sys && rm -rf x")).toMatch(/cannot be undone/);
    // Must still pass: the work's own folder, a link to an ordinary place, other hooks.
    expect(sh(`cd ${H}/work && rm -rf dist`)).toBeNull();
    expect(sh(`ln -s ${H}/Documents docs`)).toBeNull();
    expect(sh(`cd ${link}/hooks && echo x > other.sh`)).toBeNull();
  },
);

test("Security's verdict on 04a71134 (medium): no answer about the thread means bans and the hook's files only, not lineage; push --delete is a delete", () => {
  expect(sh("bb thread spawn --prompt x", null)).toBeNull();
  expect(sh("unset BB_THREAD_ID", null)).toBeNull();
  // Architect's H5 (0.5.10): no lineage check; the thread id a command gets is no ban.
  expect(sh("unset BB_THREAD_ID", worker)).toBeNull();
  expect(shU("git push origin --delete main")).toMatch(/cannot be undone/);
  expect(shU("git push -d origin feature")).toMatch(/cannot be undone/);
  expect(shU("git push origin main")).toBeNull();
});
