// Release guard (B-121): a build that goes live must be exactly a commit. Every
// build up to 0.2.30 shipped two edits that were never committed, because
// `bun run build` compiled whatever the working tree held. `bun run build` now
// refuses a dirty tree; `bun run build:dev` builds it anyway for local work.

import { execFileSync } from "node:child_process";

/** `git status --porcelain` lines of the checkout at `cwd`: changed, staged or untracked files. */
export function dirtyFiles(cwd: string): string[] {
  const out = execFileSync("git", ["status", "--porcelain"], { cwd, encoding: "utf8" });
  return out.split("\n").filter((l) => l.trim().length > 0);
}

/** Why a release build must not run here, or null when the tree is clean. */
export function releaseRefusal(dirty: readonly string[]): string | null {
  if (dirty.length === 0) return null;
  const shown = dirty.slice(0, 20).map((l) => `  ${l}`);
  if (dirty.length > shown.length) shown.push(`  … and ${dirty.length - shown.length} more`);
  return [
    `Refusing to build: the working tree has ${dirty.length} uncommitted change${dirty.length === 1 ? "" : "s"}.`,
    ...shown,
    "A live build must be exactly a commit. Commit the changes (or move them to a branch) and build again.",
    "For a local build of uncommitted work that does not go live, run `bun run build:dev`.",
  ].join("\n");
}
