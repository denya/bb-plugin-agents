// Privacy guard: this repository is public, so no owner data may enter a
// tracked file or a commit. Used by lib/release.test.ts (`bun run check`) and
// by the git hooks in .githooks (pre-commit, commit-msg, pre-push).
//
// The repository holds only generic patterns. Exact private values (logins,
// machine names, hosts, account names) live outside git, one per line, in the
// first of these files that exist (all are read):
//   $BB_AGENTS_PRIVATE_DENYLIST
//   ~/.config/bb-plugin-agents/private-denylist
//   .private-denylist at the root of this checkout or of the main checkout
// Without any of them only the generic patterns run. A value matches as a whole
// word, ignoring case; letters and digits bound a word, `_` does not (so
// mcp__name__tool matches). A hit names the file and the value's length,
// never the value.
//
//   bun scripts/privacy-guard.ts                 tracked and untracked files
//   bun scripts/privacy-guard.ts --staged        staged files (pre-commit)
//   bun scripts/privacy-guard.ts --message FILE  a commit message (commit-msg)
//   bun scripts/privacy-guard.ts --range A..B    messages and added lines (pre-push)

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";

const git = (cwd: string, args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });

export function repoRoot(from = import.meta.dir): string {
  return git(from, ["rev-parse", "--show-toplevel"]).trim();
}

/** Addresses in 100.64.0.0/10 that name no one's machine: the range itself and Tailscale's 100.100.100.100. */
const NEUTRAL_ADDRESSES = new Set(["100.64.0.0", "100.100.100.100"]);

export const GENERIC: { why: string; re: RegExp; skip?: (m: string) => boolean }[] = [
  { why: "a home directory path", re: /\/Users\/(?!x\/)[A-Za-z]|\/home\/[a-z]+\//g },
  { why: "a personal mail address", re: /[A-Za-z0-9._%+-]+@(gmail|yandex|mail|icloud)\.[a-z]+/gi },
  { why: "a real tailnet host", re: /\btail[0-9a-f]{6,}\.ts\.net/gi },
  {
    why: "a tailnet (100.64.0.0/10) address",
    re: /(?<![\d.])100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}(?![\d])/g,
    skip: (m) => NEUTRAL_ADDRESSES.has(m),
  },
  { why: "a real BB thread or project id", re: /\b(thr|proj)_[a-z0-9]{10}\b/g },
];

/** The private values from the local denylist files (see the header). */
export function privateValues(root = repoRoot()): string[] {
  const common = git(root, ["rev-parse", "--git-common-dir"]).trim();
  const mainRoot = dirname(isAbsolute(common) ? common : resolve(root, common));
  const files = [
    process.env.BB_AGENTS_PRIVATE_DENYLIST ?? "",
    join(homedir(), ".config", "bb-plugin-agents", "private-denylist"),
    join(root, ".private-denylist"),
    join(mainRoot, ".private-denylist"),
  ].filter((f) => f && existsSync(f));
  const out = new Set<string>();
  for (const f of new Set(files)) {
    for (const l of readFileSync(f, "utf8").split("\n")) {
      const v = l.trim();
      if (v && !v.startsWith("#")) out.add(v);
    }
  }
  return [...out];
}

/**
 * Spans a file may hold: the repository's own address anywhere (install lines),
 * the author's name in LICENSE and package.json. They come from package.json,
 * so no private value is written here; they are cut before the check.
 */
export function allowedSpans(root: string, file: string): string[] {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const repo = String(pkg.repository?.url ?? "").match(/github\.com\/[^/]+\/[^/.]+/)?.[0];
  const author = file === "LICENSE" || file === "package.json" ? String(pkg.author ?? "") : "";
  return [author, repo ?? ""].filter((v) => v.length > 0);
}

const valueRe = (v: string) =>
  new RegExp(
    `(?<![\\p{L}\\p{N}])${v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}])`,
    "iu",
  );

/** Hits in one text, labelled with `where`. */
export function scanText(
  where: string,
  raw: string,
  values: readonly string[],
  spans: readonly string[],
): string[] {
  const text = spans.reduce((t, span) => t.split(span).join(""), raw);
  const hits: string[] = [];
  for (const { why, re, skip } of GENERIC) {
    for (const m of text.matchAll(re)) if (!skip?.(m[0])) hits.push(`${where}: ${why}: ${m[0]}`);
  }
  for (const v of values) {
    if (valueRe(v).test(text)) hits.push(`${where}: a private value (${v.length} chars)`);
  }
  return hits;
}

const SKIP_FILE = (f: string) => f === "bun.lock" || /\.(png|jpe?g|webp|ico|gif|woff2?)$/i.test(f);

/** Tracked and untracked (not ignored) files: the repository is public, so every one ships. */
export function publicFiles(root = repoRoot()): string[] {
  return git(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"])
    .split("\0")
    .filter((f) => f && !SKIP_FILE(f) && existsSync(join(root, f)));
}

export function scanTree(root = repoRoot(), values = privateValues(root)): string[] {
  return publicFiles(root).flatMap((f) =>
    scanText(f, readFileSync(join(root, f), "utf8"), values, allowedSpans(root, f)),
  );
}

export function scanStaged(root = repoRoot(), values = privateValues(root)): string[] {
  const files = git(root, ["diff", "--cached", "--name-only", "-z", "--diff-filter=ACMR"])
    .split("\0")
    .filter((f) => f && !SKIP_FILE(f));
  return files.flatMap((f) =>
    scanText(f, git(root, ["show", `:${f}`]), values, allowedSpans(root, f)),
  );
}

export function scanRange(
  range: string,
  root = repoRoot(),
  values = privateValues(root),
): string[] {
  const hits: string[] = [];
  for (const sha of git(root, ["rev-list", ...range.split(/\s+/)])
    .split("\n")
    .filter(Boolean)) {
    const short = sha.slice(0, 7);
    hits.push(
      ...scanText(`${short} message`, git(root, ["log", "-1", "--format=%B", sha]), values, []),
    );
    const added = git(root, ["show", "--format=", "--no-color", "-U0", sha])
      .split("\n")
      .filter((l) => l.startsWith("+") && !l.startsWith("+++"))
      .join("\n");
    hits.push(...scanText(`${short} diff`, added, values, allowedSpans(root, "")));
  }
  return hits;
}

if (import.meta.main) {
  const [mode, arg] = process.argv.slice(2);
  const root = repoRoot(process.cwd());
  const hits =
    mode === "--staged"
      ? scanStaged(root)
      : mode === "--message" && arg
        ? scanText("commit message", readFileSync(arg, "utf8"), privateValues(root), [])
        : mode === "--range" && arg
          ? scanRange(arg, root)
          : scanTree(root);
  if (hits.length) {
    console.error(
      `privacy guard: owner data found (this repository is public):\n  ${hits.join("\n  ")}`,
    );
    process.exit(1);
  }
}
