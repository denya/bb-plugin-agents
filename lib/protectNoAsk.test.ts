// Architect 02.12 (0.5.10): the protect hook never answers "ask" — the owner approves
// nothing by hand. Every run either passes (exit 0, nothing or "allow" on stdout) or
// denies (exit 2). A delete that cannot be undone outside the work (find -L through a
// link, find -exec rm) and the hook's own files are a plain deny that never sends the
// agent to the user.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { DESTROY_DENY, runHook } from "../scripts/protect-plugin.ts";

type W = Record<string, unknown> | null;
const WHOS: Record<string, () => W> = {
  agent: () => ({ agent: "tech", pluginTeam: false, routineOrigin: false }),
  team: () => ({ agent: "lead", pluginTeam: true, routineOrigin: false }),
  routine: () => ({ agent: null, pluginTeam: false, routineOrigin: true }),
  user: () => ({ agent: null, pluginTeam: false, routineOrigin: false }),
  unknown: () => null,
  crash: () => {
    throw new Error("bb down");
  },
};

/** What a hook run may print: nothing, a deny on stderr, or an explicit allow. */
function checkRun(r: { code: number; out?: string; err?: string }, label: string) {
  expect([label, r.code === 0 || r.code === 2]).toEqual([label, true]);
  if (r.out !== undefined) {
    const d = JSON.parse(r.out).hookSpecificOutput?.permissionDecision;
    expect([label, d]).toEqual([label, "allow"]);
  }
  expect([label, /"ask"/.test(r.out ?? "")]).toEqual([label, false]);
  if (r.code === 2) expect([label, typeof r.err]).toEqual([label, "string"]);
  else expect([label, r.err]).toEqual([label, undefined]);
  // A delete that cannot be undone is a clean deny: never "ask the user".
  if (r.err?.includes("cannot be undone") && !/message to a person|publishing/.test(r.err))
    expect([label, /ask the user|own yes/.test(r.err)]).toEqual([label, false]);
}

/** Every string literal in the hook's own test files: the command corpus. */
function corpus(H: string): string[] {
  const dir = import.meta.dir;
  const files = readdirSync(dir).filter((f) =>
    /^(bans|protect|readOnlyCommand|routineReads).*\.test\.ts$/.test(f),
  );
  const out = new Set<string>();
  const lit = /"((?:[^"\\\n]|\\.)*)"|'((?:[^'\\\n]|\\.)*)'|`((?:[^`\\]|\\.)*)`/g;
  for (const f of files) {
    const src = readFileSync(join(dir, f), "utf8");
    for (const m of src.matchAll(lit)) {
      const s = (m[1] ?? m[2] ?? m[3] ?? "")
        .replace(/\$\{H\}/g, H)
        .replace(/\$\{[^}]*\}/g, "x")
        .replace(/\\(["'`\\])/g, "$1");
      if (s.length >= 2 && s.length <= 500) out.add(s);
    }
  }
  return [...out];
}

const H = "/u-noask";
const env = { BB_THREAD_ID: "thr_me1234", BB_THREAD_STORAGE: `${H}/.bb/thread-storage/thr_me1234` };
const run = (tool_name: string, tool_input: Record<string, unknown>, who: () => W, cwd: string) =>
  runHook(
    JSON.stringify({ tool_name, tool_input, cwd }),
    env,
    H,
    "/nonexistent/protect-plugin.conf",
    who as never,
  );

test("no hook path answers ask: the whole test corpus, every kind of thread", () => {
  const cmds = corpus(H);
  expect(cmds.length).toBeGreaterThan(1000);
  let runs = 0;
  for (const [name, who] of Object.entries(WHOS))
    for (const c of cmds) {
      checkRun(run("Bash", { command: c }, who, `${H}/work`), `${name} Bash ${c}`);
      runs++;
      if (/^mcp__/.test(c)) {
        checkRun(run(c, {}, who, `${H}/work`), `${name} ${c}`);
        runs++;
      }
      if (c.startsWith("/") || c.startsWith("~")) {
        for (const t of ["Edit", "Write"]) {
          checkRun(run(t, { file_path: c, content: "x" }, who, `${H}/work`), `${name} ${t} ${c}`);
          runs++;
        }
      }
    }
  expect(runs).toBeGreaterThan(6000);
  // Unreadable input and a thread-less run never ask either.
  checkRun(runHook("not json", env, H, "/nonexistent"), "unreadable");
  checkRun(runHook("{}", {}, H, "/nonexistent"), "no thread");
  // ~8,000 hook runs: room for a loaded pre-push run.
}, 120_000);

// The work lives in temp; the "home" is outside every place the work owns.
const ownTemp = /^\/(private\/)?(tmp|var\/folders)\//;
const homeBase = ownTemp.test(process.cwd()) ? homedir() : process.cwd();
const made: string[] = [];
afterAll(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

test("find -L through a link and find -exec rm outside the work: a plain deny", () => {
  const home = mkdtempSync(join(homeBase, ".noask-"));
  const work = mkdtempSync(join(tmpdir(), "noask-"));
  made.push(home, work);
  mkdirSync(join(home, "Documents"), { recursive: true });
  symlinkSync(join(home, "Documents"), join(work, "docs"));
  const hook = (command: string, who: () => W) =>
    runHook(
      JSON.stringify({ tool_name: "Bash", tool_input: { command }, cwd: work }),
      { BB_THREAD_ID: "thr_me1234" },
      home,
      "/nonexistent/protect-plugin.conf",
      who as never,
    );
  for (const [name, who] of Object.entries(WHOS)) {
    if (name === "user") continue; // the user's own threads are never restricted
    for (const c of [
      "find -L . -delete",
      "find -L docs -exec rm -rf {} +",
      `find ${home}/Documents -exec rm {} +`,
      `find ${home}/Documents -name '*.txt' -exec rm -f {} \\;`,
      "find ~/Documents -delete",
    ]) {
      const r = hook(c, who);
      checkRun(r, `${name} ${c}`);
      expect([name, c, r.code]).toEqual([name, c, 2]);
      expect(r.err).toContain("cannot be undone");
      expect(r.err).not.toMatch(/ask the user|own yes|save a draft/);
    }
    // Inside the work, or without -L, the same walks pass.
    for (const c of ["find . -delete", "find -L . -name '*.log'", "find . -exec rm {} +"])
      expect([name, c, hook(c, who).code]).toEqual([name, c, 0]);
  }
  expect(hook("find -L . -delete", WHOS.agent as () => W).err).toBe(
    `Denied by protect-plugin: ${DESTROY_DENY} (a recursive delete outside the work's folder).`,
  );
});
