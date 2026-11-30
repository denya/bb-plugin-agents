// B-121: `bun run build` (the build that goes live) refuses a dirty working tree.

import { expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dirtyFiles, releaseRefusal } from "./cleanTree.ts";

const script = join(import.meta.dir, "..", "scripts", "clean-tree.ts");

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), "agents-clean-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
  git("init", "-q");
  git("config", "user.email", "test@example.invalid");
  git("config", "user.name", "Test");
  writeFileSync(join(dir, "a.ts"), "export const a = 1;\n");
  git("add", "a.ts");
  git("commit", "-q", "-m", "init");
  return dir;
}

const guard = (cwd: string) => spawnSync(process.execPath, [script], { cwd, encoding: "utf8" });

test("a clean tree builds", () => {
  const dir = repo();
  expect(dirtyFiles(dir)).toEqual([]);
  expect(releaseRefusal(dirtyFiles(dir))).toBeNull();
  expect(guard(dir).status).toBe(0);
});

test("an uncommitted edit or a new file stops the build and is named", () => {
  const dir = repo();
  writeFileSync(join(dir, "a.ts"), "export const a = 2;\n");
  writeFileSync(join(dir, "b.ts"), "export const b = 1;\n");
  const r = guard(dir);
  expect(r.status).toBe(1);
  expect(r.stderr).toContain("2 uncommitted changes");
  expect(r.stderr).toContain(" M a.ts");
  expect(r.stderr).toContain("?? b.ts");
  expect(r.stderr).toContain("bun run build:dev");
});

test("a long list is cut with a count", () => {
  const lines = Array.from({ length: 25 }, (_, i) => ` M f${i}.ts`);
  const text = releaseRefusal(lines) as string;
  expect(text).toContain("f19.ts");
  expect(text).not.toContain("f20.ts");
  expect(text).toContain("and 5 more");
});
