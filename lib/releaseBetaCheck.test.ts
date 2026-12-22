import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { missingFromMain } from "./releaseBetaCheck.ts";

// AGT-454 test 5 and AGT-438: content decides; a same subject with another
// patch is not in main; bumps and named drops do not block.
test("AGT-454: a beta-only change blocks; a matching subject does not count, bumps and drops do", () => {
  const beta = [
    { sha: "527b625aa", pid: "p1", subject: "Running tray: one line per work (AGT-438)" },
    { sha: "e98e39ebb", pid: "p2", subject: "Build private beta.23 with the AGT-438 running tray" },
    { sha: "8e01cffcc", pid: "p3", subject: "Keep the reading position (AGT-436)" },
    { sha: "457fdbcdd", pid: "p4", subject: "Fit the front-desk model name at 360 px (AGT-437)" },
    { sha: "3ee915bee", pid: "p5", subject: "Prepare private Agents beta.17 for AGT-430" },
  ];
  const pids = new Set(["p4"]);
  // p3 has a subject that main also has, but another patch: still missing.
  expect(missingFromMain(beta, pids).map((c) => c.sha)).toEqual(["527b625aa", "8e01cffcc"]);
  expect(missingFromMain(beta, pids, ["527b625", "8e01cff"])).toEqual([]);
});

// AGT-454 tests 1-4 and 6: scripts/beta.sh in synthetic repos, with a fake `bb`
// on PATH that names the installed build and records an install.
test("AGT-454: beta.sh installs only pushed main that holds everything installed", () => {
  // Under /var/folders each child Bun with git took ~2 s on macOS; /tmp ~0.2 s.
  const root = mkdtempSync(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "beta-sh-"));
  const script = new URL("../scripts/beta.sh", import.meta.url).pathname;
  const bin = join(root, "bin");
  const log = join(root, "bb.log");
  const installed = join(root, "installed");
  const origin = join(root, "origin.git");
  const main = join(root, "main");
  // Only what git, Bun and sh need: a test runner's own variables slow a child Bun.
  const env: Record<string, string | undefined> = {
    HOME: process.env.HOME,
    TMPDIR: process.env.TMPDIR,
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.com",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.com",
    PATH: `${bin}:${process.env.PATH}`,
    BETA_DIR: join(root, "betas"),
    BETA_BUILD: "true",
    BETA_WAIT: "true",
    BETA_RELOAD: "true",
    GIT_EDITOR: "true",
    BUN: process.execPath,
    FAKE_SOURCE: installed,
  };
  // A gate run inside a git hook must not leak its repository into these.
  for (const k of Object.keys(env))
    if (k.startsWith("GIT_") && !/_NAME$|_EMAIL$|^GIT_EDITOR$/.test(k)) delete env[k];
  const run = (cwd: string, ...cmd: string[]) => Bun.spawnSync(cmd, { cwd, env });
  const beta = (source = installed, more: Record<string, string> = {}) => {
    const r = Bun.spawnSync(["sh", script, "1"], {
      cwd: main,
      env: { ...env, FAKE_SOURCE: source, ...more },
    });
    return { code: r.exitCode, err: r.stderr.toString() };
  };
  const commit = (dir: string, file: string, text: string, msg: string) => {
    writeFileSync(join(dir, file), text);
    run(dir, "git", "add", ".");
    run(dir, "git", "commit", "-qm", msg);
  };
  try {
    mkdirSync(bin);
    writeFileSync(
      join(bin, "bb"),
      `#!/bin/sh
if [ "$1 $2" = "plugin list" ]; then
  [ "$3" = "--json" ] && [ -n "$FAKE_SOURCE" ] || exit 1
  printf '{"plugins":[{"id":"agents","source":"path:%s","statusDetail":"warning\\\\nsecond line"}]}\\n' "$FAKE_SOURCE"
else
  echo "$*" >> "${log}"
fi
`,
      { mode: 0o755 },
    );
    run(root, "git", "init", "-q", "--bare", "-b", "main", origin);
    run(root, "git", "clone", "-q", origin, main);
    run(main, "git", "checkout", "-q", "-b", "main");
    commit(main, "package.json", '{"version":"1.0.0"}\n', "Start");
    run(main, "git", "push", "-q", "origin", "main");
    run(root, "git", "clone", "-q", origin, installed);
    commit(installed, "tray.ts", "export const tray = true;\n", "Running tray (AGT-438)");

    // 1. Not on main.
    run(main, "git", "checkout", "-q", "-b", "side");
    expect(beta().err).toContain("not on main");
    run(main, "git", "checkout", "-q", "main");
    // 2. HEAD ahead of origin/main (not pushed).
    commit(main, "b.ts", "export const b = 1;\n", "Local only");
    expect(beta().err).toContain("HEAD is not origin/main");
    run(main, "git", "push", "-q", "origin", "main");
    // 3. The installed build has a change main lacks.
    const missing = beta();
    expect(missing.code).toBe(1);
    expect(missing.err).toContain("Running tray (AGT-438)");
    // 4. An installed path without git cannot be compared.
    const plain = join(root, "plain build");
    mkdirSync(plain);
    expect(beta(plain).err).toContain("no git history");
    // 5. A failed lookup must not silently skip the check.
    expect(beta("").err).toContain("cannot list installed plugins");
    expect(existsSync(log)).toBe(false);
    // 6. Main holds everything installed: the beta is built and installed.
    run(main, "git", "pull", "-q", "--no-rebase", installed, "HEAD");
    run(main, "git", "push", "-q", "origin", "main");
    // AGT-604 (D-168): work is running, so nothing is installed and the number stays free.
    const busy = beta(installed, { BETA_WAIT: "false" });
    expect(busy.code).toBe(1);
    expect(busy.err).toContain("agents are busy; nothing installed");
    expect(existsSync(log)).toBe(false);
    expect(existsSync(join(root, "betas", "agents-1.0.0-beta.1"))).toBe(false);
    expect(beta().code).toBe(0);
    expect(readFileSync(log, "utf8")).toContain(
      `plugin install ${join(root, "betas", "agents-1.0.0-beta.1")} --yes`,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);
