// B-121: `bun run build` (the build that goes live) refuses a dirty working tree.

import { afterAll, beforeAll, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dirtyFiles, releaseRefusal } from "./cleanTree.ts";

const root = join(import.meta.dir, "..");
const script = join(root, "scripts", "clean-tree.ts");
const gitEnv = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))),
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "agents-clean-"));
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: dir, env: gitEnv, stdio: "ignore" });
  git("init", "-q");
  writeFileSync(join(dir, "a.ts"), "export const a = 1;\n");
  git("add", "a.ts");
  git(
    "-c",
    "user.email=test@example.invalid",
    "-c",
    "user.name=Test",
    "commit",
    "-q",
    "-m",
    "init",
  );
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

// Launch Bun from the source directory to avoid slow launches from the system temp directory.
const guard = () =>
  spawnSync(process.execPath, [script], {
    cwd: root,
    encoding: "utf8",
    env: { ...gitEnv, GIT_DIR: join(dir, ".git"), GIT_WORK_TREE: dir },
  });

test("a clean tree builds, then edits and new files stop it and are named", () => {
  expect(dirtyFiles(dir)).toEqual([]);
  expect(guard().status).toBe(0);
  writeFileSync(join(dir, "a.ts"), "export const a = 2;\n");
  writeFileSync(join(dir, "b.ts"), "export const b = 1;\n");
  const r = guard();
  expect(r.status).toBe(1);
  expect(r.stderr).toContain("2 uncommitted changes");
  expect(r.stderr).toContain(" M a.ts");
  expect(r.stderr).toContain("?? b.ts");
  expect(r.stderr).toContain("bun run build:dev");
  // Two Bun launches; on a loaded host under the gate's parallel workers they
  // passed the default 5 s (v0.9.12 pre-push).
}, 30_000);

test("a long list is cut with a count", () => {
  const lines = Array.from({ length: 25 }, (_, i) => ` M f${i}.ts`);
  const text = releaseRefusal(lines) as string;
  expect(text).toContain("f19.ts");
  expect(text).not.toContain("f20.ts");
  expect(text).toContain("and 5 more");
});
