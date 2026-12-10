// AGT-438: a fix that lived only in a private beta was lost when the release was
// cut from main (0.9.13 brought the old running bar back). Before a release,
// every change of the installed beta must be in main.
//   bun scripts/beta-check.ts [<beta clone>] [--into <checkout>]
// Without a clone it checks the one the installed `agents` plugin runs from
// (bb plugin list); without --into it checks against the current checkout
// (main). scripts/beta.sh and scripts/release.sh run it against main, so a new
// beta never drops what is installed now. Version-bump commits ("Build/Prepare private beta…")
// are skipped; scripts/beta-reworked.txt and AGENTS_BETA_DROPPED="<sha> …"
// name changes that reached main in another form or were dropped on purpose.
// Exits 1 and lists what main lacks; 0 when nothing is missing or there is no
// beta clone to check.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

import { type Commit, missingFromMain } from "../lib/releaseBetaCheck.ts";

function git(dir: string, args: string[], input?: string): string {
  const r = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8", input, maxBuffer: 1 << 28 });
  if (r.status !== 0) throw new Error(`git ${args[0]} in ${dir}: ${r.stderr.trim()}`);
  return r.stdout;
}

function commits(dir: string, since: string): Commit[] {
  // AGT-471: patch-id hashes a binary file's `index` line, and each clone abbreviates
  // object ids to its own length; full ids make the same commit match in every clone.
  const log = git(dir, [
    "log",
    "--no-merges",
    `--since=${since}`,
    "-p",
    "--full-index",
    "--no-ext-diff",
    "--no-textconv",
    "--format=commit %H",
  ]);
  const pids = new Map<string, string>();
  for (const line of git(dir, ["patch-id", "--stable"], log).split("\n")) {
    const [pid, sha] = line.split(" ");
    if (pid && sha) pids.set(sha, pid);
  }
  return git(dir, ["log", "--no-merges", `--since=${since}`, "--format=%H%x09%s"])
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      const [sha = "", subject = ""] = l.split("\t");
      return { sha, subject, pid: pids.get(sha) ?? "" };
    });
}

function installedSource(): string | null {
  const r = spawnSync("bb", ["plugin", "list"], { encoding: "utf8" });
  const m = /^agents@\S+[^\n]*\n\s+source: path:(\S+)/m.exec(r.stdout ?? "");
  return m?.[1] ?? null;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const at = args.indexOf("--into");
  const into = at >= 0 ? args[at + 1] : undefined;
  if (at >= 0 && !into) throw new Error("--into needs a checkout");
  if (at >= 0) args.splice(at, 2);
  const target = into ?? process.cwd();
  const name = into ?? "main";
  const dir = args[0] ?? installedSource();
  if (!dir) {
    // Installed from git or a registry: nothing beyond what is published.
    console.log("beta-check: agents is not installed from a path; nothing to check");
    process.exit(0);
  }
  // AGT-454: a path without git cannot be compared, so it is refused, not passed.
  if (spawnSync("git", ["-C", dir, "rev-parse", "--git-dir"]).status !== 0) {
    console.error(
      `beta-check: the installed build at ${dir} has no git history, so it cannot be compared with ${into ?? "main"}. Nothing installed or tagged.`,
    );
    process.exit(1);
  }
  const main = commits(target, "90 days ago");
  const missing = missingFromMain(
    commits(dir, "30 days ago"),
    new Set(main.map((c) => c.pid)),
    [
      ...(process.env.AGENTS_BETA_DROPPED ?? "").split(/\s+/),
      ...readFileSync(new URL("./beta-reworked.txt", import.meta.url), "utf8")
        .split("\n")
        .filter((l) => !l.startsWith("#"))
        .map((l) => l.split(" ")[0] ?? ""),
    ].filter(Boolean),
  );
  // A change merged under another commit (squashed, rebased with edits) is in
  // main when its diff reverses cleanly on main's tree.
  const inTree = (sha: string) =>
    spawnSync("git", ["apply", "--check", "-R"], {
      cwd: target,
      input: git(dir, ["show", "--format=", sha]),
    }).status === 0;
  const lacking = missing.filter((c) => !inTree(c.sha));
  missing.length = 0;
  missing.push(...lacking);
  if (missing.length === 0) {
    console.log(`beta-check: every change of ${dir} is in ${name}`);
    process.exit(0);
  }
  console.error(`beta-check: ${missing.length} change(s) of ${dir} are not in ${name}:`);
  for (const c of missing) console.error(`  ${c.sha.slice(0, 9)} ${c.subject}`);
  console.error(
    "Merge them into main and build again, or name the ones dropped on purpose in AGENTS_BETA_DROPPED.",
  );
  process.exit(1);
}
