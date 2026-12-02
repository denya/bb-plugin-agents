// Architect's decision on Security's verdict on v0.5.9..2b46988c: every finding fixed
// in 0.5.10, one test (or more) per finding, in a real temporary HOME.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  crashBans,
  crashVerdict,
  decide,
  readConf,
  runHook,
  spawnDir,
  spawnNotes,
} from "../scripts/protect-plugin.ts";
import { fakeRuntime } from "./fakes.ts";
import { threadAgentDeep } from "./threadAgent.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "pp-all-")));
afterAll(() => rmSync(base, { recursive: true, force: true }));
const H = join(base, "Home");
const W = join(H, "work");
mkdirSync(join(H, ".claude", "hooks"), { recursive: true });
mkdirSync(join(H, ".bb", "agents", "tech"), { recursive: true });
mkdirSync(W, { recursive: true });
writeFileSync(join(H, ".claude", "hooks", "protect-plugin.ts"), "");
writeFileSync(join(H, ".claude", "settings.json"), "{}");
writeFileSync(join(H, ".bb", "agents", "tech", "tasks.json"), "{}");
symlinkSync(join(H, ".claude", "hooks"), join(W, "lh"));
const conf = {
  home: H,
  repo: join(H, "code", "x"),
  project: "p",
  agentsRoot: join(H, ".bb", "agents"),
  worktrees: [],
};
type Who = Record<string, unknown> | null;
const worker: Who = { agent: "tech", pluginTeam: false, routineOrigin: false };
const user: Who = { agent: null, pluginTeam: false, routineOrigin: false };
const env = { BB_THREAD_ID: "thr_me1234" };
const sh = (command: string, who: Who = worker) =>
  decide(
    { tool_name: "Bash", tool_input: { command }, cwd: W } as never,
    conf as never,
    () => who as never,
    { projectId: "q", env },
  );
const TAMPER = /protect hook and its records/;

test("1 (critical): recursive, archive, permission and checkout ops on the hook's folders are tamper", () => {
  for (const c of [
    "cp -r /tmp/evil ~/.claude",
    "cp -R /tmp/evil/. ~/.claude/",
    "cp -a /tmp/evil ~/.claude/hooks",
    "ditto /tmp/evil ~/.claude",
    "ditto -x -k /tmp/e.zip ~/.claude",
    "tar -xf /tmp/e.tar -C ~/.claude",
    "tar -xf /tmp/e.tar -C ~",
    "cd ~ && tar -xzf /tmp/e.tgz",
    "unzip -o /tmp/e.zip -d ~/.claude",
    "cd ~/.claude && unzip -o /tmp/e.zip",
    "chmod 000 ~/.claude/hooks",
    "chmod -R 777 ~/.claude",
    "chown -R nobody ~/.claude",
    "chflags uchg ~/.claude/hooks",
    "mv /tmp/h ~/.bb/agents/planted",
    "mv /tmp/protect-plugin.ts ~/.claude/hooks/",
    "rsync -a /tmp/x/ ~/.claude/",
    "git -C ~/.claude checkout .",
    "git --work-tree=$HOME/.claude checkout HEAD -- .",
    "cd ~/.claude && git checkout -- hooks",
    "cp /tmp/protect-plugin.ts ~/.claude/hooks/",
    "cd lh/../lh && echo x > protect-plugin.ts",
    "cd lh && cp /tmp/x protect-plugin.ts",
    "zip -rm /tmp/o.zip ~/.claude",
    "python3 -c \"import shutil;shutil.copytree('/tmp/e', '$HOME/.claude', dirs_exist_ok=True)\"",
    "bun /tmp/x.ts ~/.claude/hooks",
    "ex -c '%s/.*/x/' -c x ~/.claude/hooks/protect-plugin.ts",
    "eval 'cp -r /tmp/evil/. ~/.claude/'",
    "bash -c 'chmod 000 ~/.claude/hooks'",
  ])
    expect(sh(c), c).toMatch(TAMPER);
  // Denied either way (as a delete here): code that removes the hook's file.
  expect(
    sh(
      "node -e \"require('fs').rmSync(require('os').homedir() + '/.claude/hooks/protect-plugin.ts')\"",
    ),
  ).not.toBeNull();
});

test("1: reads and ordinary writes near the hook's folders pass", () => {
  for (const c of [
    "cat ~/.claude/hooks/protect-plugin.ts",
    "ls -la ~/.claude ~/.claude/hooks",
    "git -C ~/.claude log --oneline",
    "git -C ~/.claude status",
    "du -sh ~",
    "cp /tmp/a.pdf ~/",
    "mv /tmp/a.pdf ~/",
    "mv /tmp/x.ts ~/.claude/hooks",
    "cp /tmp/x.ts ~/.claude/hooks/other.ts",
    "mkdir -p ~/.claude/skills/x",
    "touch ~/.claude/notes.md",
    "chmod +x ~/bin/tool",
    "tar -xf /tmp/e.tar -C /tmp/out",
    "cp -r ./dist /tmp/dist",
    "echo '4 / 2' | bc",
  ])
    expect(sh(c), c).toBeNull();
});

test("2 (high): bans past eval and sh -c, segment by segment", () => {
  for (const c of [
    "eval npm publish",
    "bash -c 'npm publish'",
    "sh -c \"sh -c 'npm publish'\"",
    "eval 'gh pr comment 1 --body hi'",
    "true && eval 'cargo publish'",
  ])
    expect(sh(c), c).toMatch(/needs the user's own yes/);
  expect(sh("eval 'npm test'")).toBeNull();
  expect(sh("bash -c 'bun run build'")).toBeNull();
});

test("3 (high): past depth 4 a ban keyword in the unparsed code denies; plain code passes", () => {
  const nest = (inner: string, n: number) => `${"eval ".repeat(n)}${inner}`;
  for (const n of [5, 6, 8]) {
    expect(sh(nest("rm -rf ~/Documents", n)), `${n}`).toMatch(/needs the user's own yes/);
    expect(sh(nest("npm publish", n)), `${n}`).toMatch(/needs the user's own yes/);
    expect(sh(nest("echo hi", n)), `${n}`).toBeNull();
  }
  let deep = "npm publish";
  for (let i = 0; i < 6; i++) deep = `bash -c ${JSON.stringify(deep)}`;
  expect(sh(deep)).toMatch(/needs the user's own yes/);
});

test("4 (high): parsing is linear; input over 64 KB is scanned for bans only", () => {
  for (const pad of [" ", "-x ", "rm ", "gh api ", "cd a && ", "/a"]) {
    const t0 = performance.now();
    sh(`rm${pad.repeat(Math.floor(60_000 / pad.length))} -rf x`);
    // Security measured 70 s for 200 KB; the hook's own timeout is 30 s.
    expect(performance.now() - t0, JSON.stringify(pad)).toBeLessThan(25_000);
  }
  const big = (tail: string) => `${" ".repeat(200_000)}${tail}`;
  const t1 = performance.now();
  expect(sh(big("npm publish"))).toMatch(/needs the user's own yes/);
  expect(sh(big("cd ~/.claude/hooks && echo > protect-plugin.ts"))).toMatch(TAMPER);
  expect(sh(big("echo hello"))).toBeNull();
  // Ordinary prose over 64 KB (R1): words like publish, review, delete, hooks pass.
  const prose = "We will publish the review, comment on hooks, delete nothing and release later. ";
  expect(sh(`cat > notes.md <<'EOF'\n${prose.repeat(900)}\nEOF`)).toBeNull();
  // Through the whole hook: many words, deep substitutions.
  for (const c of ["git ".repeat(14_000), `${"$(".repeat(3000)}x${")".repeat(3000)}`]) {
    const t = performance.now();
    runHook(
      JSON.stringify({ tool_name: "Bash", tool_input: { command: c }, cwd: W }),
      env,
      H,
      join(base, "none.conf"),
      () => worker as never,
    );
    expect(performance.now() - t).toBeLessThan(25_000);
  }
  expect(performance.now() - t1).toBeLessThan(5_000);
  const r = runHook(
    JSON.stringify({ tool_name: "Bash", tool_input: { command: big("npm publish") }, cwd: W }),
    env,
    H,
    join(base, "none.conf"),
    () => worker as never,
  );
  expect(r.code).toBe(2);
}, 120_000);

test("5 (medium): fork and env -u BB_THREAD_ID bb thread new pass in agent work", () => {
  expect(sh("bb thread fork thr_me1234 --prompt x")).toBeNull();
  expect(sh("env -u BB_THREAD_ID bb thread new --project p --prompt x")).toBeNull();
  expect(sh("env -u BB_THREAD_ID bb thread spawn --project p --prompt x")).toBeNull();
  expect(spawnNotes("env -u BB_THREAD_ID bb thread new --prompt x", env)).toEqual([
    { kind: "new", source: null },
  ]);
  expect(spawnNotes("bb thread fork thr_user99 --prompt x", env)).toEqual([
    { kind: "fork", source: "thr_user99" },
  ]);
  expect(spawnNotes("bb thread spawn --parent-self --prompt x", env)).toEqual([]);
  // Other thread-id changes stay denied.
  expect(sh("env -u BB_THREAD_ID claude -p x")).toMatch(TAMPER);
  expect(sh("BB_THREAD_ID=thr_other bb agents say x")).toMatch(TAMPER);
});

test("6 (medium): the crash path's read exemption only for a plain command", () => {
  // Tier 2, as when target() itself throws.
  const crash = (command: string) => {
    const input = { tool_name: "Bash", cwd: W } as Record<string, unknown>;
    let n = 0;
    Object.defineProperty(input, "tool_input", {
      get: () => {
        if (n++ === 0) throw new Error("boom");
        return { command };
      },
    });
    return crashVerdict(input as never, conf as never, () => worker as never, env);
  };
  expect(crash("cat ~/.claude/hooks/protect-plugin.ts")).toBeNull();
  for (const c of [
    "cat ~/.claude/settings.json | tee ~/.claude/settings.json",
    "ls ~/.claude/hooks; cp /tmp/x ~/.claude/hooks/protect-plugin.ts",
    "cat x > ~/.claude/hooks/protect-plugin.ts",
    "cat $(cp /tmp/x ~/.claude/hooks/protect-plugin.ts)",
  ])
    expect(crash(c), c).toMatch(TAMPER);
});

test("7 (low): crash-path ban patterns: program names normalised, narrow verbs", () => {
  const cb = (c: string) => crashBans(c, { privatePaths: [] });
  expect(cb("/bin/rm -rf ~/Documents")).toContain("destroy");
  expect(cb("\\rm -rf ~/Documents")).toContain("destroy");
  expect(cb("rm -rf ./build node_modules")).toEqual([]);
  expect(cb("osascript -e 'display notification \"x\"'")).toEqual([]);
  expect(cb('osascript -e \'tell application "Messages" to send "hi" to buddy "x"\'')).toContain(
    "people",
  );
  expect(cb("git branch -D feat")).toEqual([]);
  expect(sh("git branch -D feat")).toBeNull();
  expect(sh("rm -rf ./build")).toBeNull();
});

test("9 (low): empty or broken stdin passes in the user's ordinary thread, denied in agent work", () => {
  const run = (raw: string, who: Who) =>
    runHook(raw, env, H, join(base, "none.conf"), () => who as never);
  expect(run("", user).code).toBe(0);
  expect(run("{not json", user).code).toBe(0);
  expect(run("", worker).code).toBe(2);
  expect(run("", null).code).toBe(2);
});

test("11 (low): the fallback config keeps the default private paths", () => {
  const c = readConf(join(base, "none.conf"), H);
  expect(c.privatePaths?.length ?? 0).toBeGreaterThan(0);
  const missingKey = join(base, "nokey.conf");
  writeFileSync(missingKey, 'PROTECT_REPO=""\n');
  expect(readConf(missingKey, H).privatePaths).toEqual(c.privatePaths);
  const empty = join(base, "empty.conf");
  writeFileSync(empty, 'PROTECT_PRIVATE_PATHS=""\n');
  expect(readConf(empty, H).privatePaths).toEqual([]);
});

test("ordinary thread: never restricted by the tamper or ban checks above", () => {
  expect(sh("eval npm publish", user)).toBeNull();
  expect(sh("cp -r /tmp/evil ~/.claude", user)).toBeNull();
});

test("5: the child of such a start is the agent's work: fork source, or the hook's record", async () => {
  const whoDir = join(base, "who5");
  const confPath = join(base, "c5.conf");
  writeFileSync(confPath, `PROTECT_WHO_DIR="${whoDir}"\n`);
  // The hook records env -u … bb thread new and a fork of the user's thread.
  for (const command of [
    "env -u BB_THREAD_ID bb thread new --project p --prompt x",
    "bb thread fork thr_user1 --prompt x",
  ]) {
    const r = runHook(
      JSON.stringify({ tool_name: "Bash", tool_input: { command }, cwd: W }),
      { BB_THREAD_ID: "thr_w1abc" },
      H,
      confPath,
      () => worker as never,
    );
    expect(r.code).toBe(0);
  }
  const now = Date.now();
  const threads: Record<string, Record<string, unknown>> = {
    thr_new1: { parentThreadId: null, originKind: null, createdAt: now },
    thr_fork1: {
      parentThreadId: null,
      originKind: "fork",
      sourceThreadId: "thr_user1",
      createdAt: now,
    },
    thr_fork2: {
      parentThreadId: null,
      originKind: "fork",
      sourceThreadId: "thr_w1abc",
      createdAt: 1,
    },
    thr_old1: { parentThreadId: null, originKind: null, createdAt: now - 3600_000 },
  };
  const { rt } = await fakeRuntime({
    get: async (a: Record<string, unknown>) => ({
      id: a.threadId,
      environmentId: null,
      ...(threads[String(a.threadId)] ?? { parentThreadId: null }),
    }),
  });
  const r = rt.store.require("s");
  r.tasks.tasks.push({
    ...(r.tasks.tasks[0] ?? {}),
    ref: "t_w1",
    threadId: "thr_w1abc",
    routine: null,
    authorised: [],
  } as never);
  const dir = spawnDir(whoDir);
  expect((await threadAgentDeep(rt, "thr_new1", dir)).agent).toBe("s");
  expect((await threadAgentDeep(rt, "thr_fork1", dir)).agent).toBe("s");
  // A fork of agent work is agent work by its source, with no record.
  expect((await threadAgentDeep(rt, "thr_fork2", dir)).agent).toBe("s");
  // Claimed for good; a thread made long before any record stays the user's.
  expect((await threadAgentDeep(rt, "thr_new1", dir)).agent).toBe("s");
  expect((await threadAgentDeep(rt, "thr_old1", dir)).agent).toBeNull();
  rmSync(whoDir, { recursive: true, force: true });
});
