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
// Without any of them the hooks refuse (fail closed) and `bun run check` warns
// and runs the generic patterns only; an empty file means «no private values».
// File names are checked as well as contents. A value matches as a whole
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
  {
    // Tailscale's IPv6 range (fd7a:115c:a1e0::/48): every address in it is a tailnet device.
    why: "a tailnet (fd7a:115c:a1e0::/48) address",
    re: /(?<![0-9a-f:])fd7a:115c:a1e0(?::[0-9a-f]{0,4}){1,5}(?![0-9a-f:])/gi,
    // The range's own prefix names no device.
    skip: (m) => /^fd7a:115c:a1e0::?$/i.test(m),
  },
  {
    why: "a real BB thread or project id",
    re: /\b(thr|proj|env)_[a-z0-9]{10}\b/g,
    // The placeholder used in docs and in scrubbed history names nothing.
    skip: (m) => /_x{10}$/.test(m),
  },
];

/**
 * The local denylist files that exist (see the header). A named
 * $BB_AGENTS_PRIVATE_DENYLIST that does not exist throws: a typo must not turn
 * the check off. An existing empty file is a deliberate «no private values».
 */
export function denylistFiles(root = repoRoot()): string[] {
  const named = process.env.BB_AGENTS_PRIVATE_DENYLIST ?? "";
  if (named && !existsSync(named))
    throw new Error(`privacy guard: BB_AGENTS_PRIVATE_DENYLIST names a missing file`);
  const common = git(root, ["rev-parse", "--git-common-dir"]).trim();
  const mainRoot = dirname(isAbsolute(common) ? common : resolve(root, common));
  return [
    ...new Set(
      [
        named,
        join(homedir(), ".config", "bb-plugin-agents", "private-denylist"),
        join(root, ".private-denylist"),
        join(mainRoot, ".private-denylist"),
      ].filter((f) => f && existsSync(f)),
    ),
  ];
}

/** The private values from the local denylist files. */
export function privateValues(root = repoRoot()): string[] {
  const out = new Set<string>();
  for (const f of denylistFiles(root)) {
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

/**
 * Reviews, audits, ensemble reports, session logs and plans belong in .dev/
 * (local, never in git): they name the owner's agents, threads and machines
 *. A dated file or one named like a report under docs/ is a hit.
 */
export const REPORT_FILE =
  /^docs\/(?:internal\/|.*\d{4}-\d{2}-\d{2}[^/]*$|[^/]*(?:audit|ensemble|report|session|transcript|-plan)[^/]*$)/i;

/** A file's own name and path are public too. */
const scanName = (f: string, values: readonly string[]) => [
  ...scanText(`${f} (file name)`, f, values, []),
  ...(REPORT_FILE.test(f)
    ? [`${f}: a review, audit or report; keep it in .dev/, outside git`]
    : []),
];

export function scanTree(root = repoRoot(), values = privateValues(root)): string[] {
  const all = git(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"])
    .split("\0")
    .filter(Boolean);
  return [
    ...all.flatMap((f) => scanName(f, values)),
    ...publicFiles(root).flatMap((f) =>
      scanText(f, readFileSync(join(root, f), "utf8"), values, allowedSpans(root, f)),
    ),
  ];
}

export function scanStaged(root = repoRoot(), values = privateValues(root)): string[] {
  const names = git(root, ["diff", "--cached", "--name-only", "-z", "--diff-filter=ACMR"])
    .split("\0")
    .filter(Boolean);
  return [
    ...names.flatMap((f) => scanName(f, values)),
    ...names
      .filter((f) => !SKIP_FILE(f))
      .flatMap((f) => scanText(f, git(root, ["show", `:${f}`]), values, allowedSpans(root, f))),
  ];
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
    const names = git(root, ["show", "--format=", "--name-only", "-z", sha]).split("\0");
    for (const f of names.filter(Boolean)) hits.push(...scanName(`${short} ${f}`, values));
  }
  return hits;
}

if (import.meta.main) {
  const [mode, arg] = process.argv.slice(2);
  const root = repoRoot(process.cwd());
  const hook = mode === "--staged" || mode === "--message" || mode === "--range";
  if (mode && !hook) {
    console.error(`privacy guard: unknown mode ${mode}`);
    process.exit(2);
  }
  if ((mode === "--message" || mode === "--range") && !arg) {
    console.error(`privacy guard: ${mode} needs an argument`);
    process.exit(2);
  }
  let files: string[];
  try {
    files = denylistFiles(root);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
  // Fail closed in the hooks: no denylist means the owner's values are not
  // checked. A contributor without private values points
  // BB_AGENTS_PRIVATE_DENYLIST at an empty file. `bun run check` only warns.
  if (!files.length) {
    const how =
      "no local denylist (~/.config/bb-plugin-agents/private-denylist, .private-denylist or $BB_AGENTS_PRIVATE_DENYLIST; an empty file means none)";
    if (hook) {
      console.error(`privacy guard: ${how}; refusing.`);
      process.exit(1);
    }
    console.warn(`privacy guard: ${how}; generic patterns only.`);
  }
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
