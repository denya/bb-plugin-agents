import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { missingFromMain } from "./releaseBetaCheck.ts";

test("AGT-438: a beta-only change blocks the release; bumps and dropped ones do not", () => {
  const beta = [
    { sha: "527b625aa", pid: "p1", subject: "Running tray: one line per work (AGT-438)" },
    { sha: "e98e39ebb", pid: "p2", subject: "Build private beta.23 with the AGT-438 running tray" },
    { sha: "8e01cffcc", pid: "p3", subject: "Keep the reading position (AGT-436)" },
    { sha: "457fdbcdd", pid: "p4", subject: "Fit the front-desk model name at 360 px (AGT-437)" },
    { sha: "3ee915bee", pid: "p5", subject: "Prepare private Agents beta.17 for AGT-430" },
  ];
  const pids = new Set(["p4"]);
  const subjects = new Set(["Keep the reading position (AGT-436)"]);
  expect(missingFromMain(beta, pids, subjects).map((c) => c.sha)).toEqual(["527b625aa"]);
  expect(missingFromMain(beta, pids, subjects, ["527b625"])).toEqual([]);
});

// AGT-438: a new beta (or a release) that would drop a change of the installed
// build is refused; once the change is in, it passes.
test("AGT-438: beta-check --into refuses a build that leaves out an installed change", () => {
  const root = mkdtempSync(join(tmpdir(), "beta-check-"));
  const env: Record<string, string | undefined> = {
    ...process.env,
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.com",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.com",
  };
  // A gate run inside a git hook must not leak its repository into these.
  for (const k of Object.keys(env))
    if (k.startsWith("GIT_") && !k.includes("_NAME") && !k.includes("_EMAIL")) delete env[k];
  const run = (cwd: string, ...cmd: string[]) => Bun.spawnSync(cmd, { cwd, env });
  try {
    const main = join(root, "main");
    const installed = join(root, "installed");
    run(root, "git", "init", "-q", "-b", "main", main);
    writeFileSync(join(main, "a.ts"), "export const a = 1;\n");
    run(main, "git", "add", ".");
    run(main, "git", "commit", "-qm", "Start");
    run(root, "git", "clone", "-q", main, installed);
    writeFileSync(join(installed, "tray.ts"), "export const tray = true;\n");
    run(installed, "git", "add", ".");
    run(installed, "git", "commit", "-qm", "Running tray (AGT-438)");
    const check = () =>
      Bun.spawnSync(
        [
          "bun",
          new URL("../scripts/beta-check.ts", import.meta.url).pathname,
          installed,
          "--into",
          main,
        ],
        { env },
      );
    const refused = check();
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr.toString()).toContain("Running tray (AGT-438)");
    run(main, "git", "pull", "-q", installed, "HEAD");
    expect(check().exitCode).toBe(0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
