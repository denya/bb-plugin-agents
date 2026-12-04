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
//   bun scripts/privacy-guard.ts --range A..B    messages, identities, added lines
//   bun scripts/privacy-guard.ts --history REF…  all a push would publish (pre-push):
//                                               commits, tags (tagger, message), ref names

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";

const git = (cwd: string, args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });

export function repoRoot(from = import.meta.dir): string {
  return git(from, ["rev-parse", "--show-toplevel"]).trim();
}

/** Synthetic edit ids used in tests and docs. */
const SYNTHETIC_Q = new Set(["q_0123456789", "q_abcdef0123", "q_fedcba9876"]);
/** Domains that belong to no one: RFC 2606 examples, test hosts, GitHub's and Anthropic's noreply. */
const NEUTRAL_EMAIL =
  /@(?:(?:[a-z0-9-]+\.)*example\.(?:com|org|net|invalid)|x\.com|x\.io|(?:[a-z0-9-]+\.)*x\.ts\.net|(?:[a-z0-9-]+\.)*example\.ts\.net|users\.noreply\.github\.com|anthropic\.com|s\.whatsapp\.net|g\.us|c\.us)$/i;

/** Addresses in 100.64.0.0/10 that name no one's machine: the range itself and Tailscale's 100.100.100.100. */
const NEUTRAL_ADDRESSES = new Set(["100.64.0.0", "100.100.100.100"]);

const ULID = /\b[0-7][0-9A-HJKMNP-TV-Z]{25}\b/g;
const ULID_REASON = "a real BB record id (ULID)";
const hashId = (id: string) => new Bun.CryptoHasher("sha256").update(id).digest("hex");
// Remove when history is rewritten (AGT-414). The old IDs were recorded only in fixture diffs.
const PUBLISHED_ULID_SHA256 = new Set([
  "b7eb2cdb34f409eed28d138fcb8e88963bf09aaef39db0f752830bababcb322e",
  "4c3a7be8c03263d93e798e3d39765783e73c876bedf8173f7c24d116516f4e67",
  "95c73590aa07f366f56740b896100d76cd1eb28a1ba56c2566ec322c9337794b",
  "c9e03b2b7251d084af591aa949c03ed9c9e7c1b43a9c3a7573cc0d9cd84a03e0",
  "6f5627dea7c094d020520d14cea1d0f5934c44d811121c40f381ddce7655f0fe",
  "4840d1ba23cd93b5b742a6bd5f63fd582df5975c4549a6a7bd385d6543976fa8",
  "8163f4a1e37aad50f6efbd3c2f9e84e869e6fee77ece986261f63d29375890fe",
]);

export const GENERIC: { why: string; re: RegExp; skip?: (m: string) => boolean }[] = [
  { why: "a home directory path", re: /\/Users\/(?!x\/)[A-Za-z]|\/home\/[a-z]+\//g },
  { why: "a local session or volume path", re: /\/private\/tmp\/claude|\/Volumes\/[A-Za-z]/g },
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
    why: "a real BB thread, project, environment or section id",
    re: /\b(thr|proj|env|sec|pint)_[a-z0-9]{10}\b/g,
    // Placeholders name nothing: x{10}, or an id with four zeros in a row.
    skip: (m) => /_x{10}$/.test(m) || /0000/.test(m),
  },
  {
    // Real task refs mix digits and letters both ways; test refs do not
    // (t_task01, t_zz4821, t_aaaaaa).
    why: "a real task ref",
    re: /\bt_(?=[a-z0-9]*[0-9][a-z])(?=[a-z0-9]*[a-z][0-9])[a-z0-9]{6}\b/g,
  },
  {
    why: "a real stored edit or question id",
    re: /\bq_[0-9a-f]{10}\b/g,
    skip: (m) => SYNTHETIC_Q.has(m),
  },
  { why: ULID_REASON, re: ULID, skip: (m) => /0000/.test(m) },
  { why: "a 1Password item reference", re: /\bop:\/\/[^\s"'`)]+/gi },
  {
    why: "an email address",
    re: /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g,
    skip: (m) => NEUTRAL_EMAIL.test(m),
  },
  {
    why: "a WhatsApp id with a real number",
    re: /\b\d{5,15}(?:-\d+)?@(?:s\.whatsapp\.net|g\.us|c\.us)\b/g,
    skip: (m) => /^(?:3460000000\d|34699999999)(?:-\d+)?@/.test(m),
  },
  {
    why: "a phone number",
    re: /(?<![\w.])\+\d[\d ]{9,15}\d(?![\w.])|(?<![\w.+-])34[67]\d{8}(?![\w.@-])/g,
    skip: (m) => /^\+?3460000000\d$|^\+?34699999999$/.test(m.replace(/ /g, "")),
  },
  {
    why: "a Telegram chat id",
    re: /(?<![\w-])-100\d{10}(?!\d)/g,
    skip: (m) => m === "-1001234567890",
  },
  {
    why: "a LAN address",
    re: /(?<![\d.])(?:10\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}(?![\d.])/g,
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
 * Spans a file may hold: the repository's own address and the plugin's website
 * domain (package.json homepage) anywhere, the author's name in LICENSE and
 * package.json. They come from package.json, so no private value is written
 * here; they are cut before the check.
 */
export function allowedSpans(root: string, file: string): string[] {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const repo = String(pkg.repository?.url ?? "").match(/github\.com\/[^/]+\/[^/.]+/)?.[0];
  const site = String(pkg.homepage ?? "").match(/^https:\/\/([^/?#:]+)/)?.[1] ?? "";
  const author = file === "LICENSE" || file === "package.json" ? String(pkg.author ?? "") : "";
  return [author, repo ?? "", site].filter((v) => v.length > 0);
}

/** A denylist line `exact:Value` matches with case; any other line ignores case. */
const valueRe = (line: string) => {
  const exact = line.startsWith("exact:");
  const v = exact ? line.slice(6) : line;
  return new RegExp(
    `(?<![\\p{L}\\p{N}])${v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}])`,
    exact ? "u" : "iu",
  );
};

/** Hits in one text, labelled with `where`. */
export function scanText(
  where: string,
  raw: string,
  values: readonly string[],
  spans: readonly string[],
  historicalUlids?: ReadonlySet<string>,
): string[] {
  const text = spans.reduce((t, span) => t.split(span).join(""), raw);
  const hits: string[] = [];
  for (const { why, re, skip } of GENERIC) {
    for (const m of text.matchAll(re)) {
      if (skip?.(m[0])) continue;
      if (why === ULID_REASON) {
        if (!historicalUlids?.has(hashId(m[0])))
          hits.push(`${where.replace(ULID, "[record id]")}: ${why}`);
      } else hits.push(`${where}: ${why}: ${m[0]}`);
    }
  }
  for (const v of values) {
    if (valueRe(v).test(text))
      hits.push(`${where}: a private value (${v.replace(/^exact:/, "").length} chars)`);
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
  /^(?:docs\/(?:internal\/|.*\d{4}-\d{2}-\d{2}[^/]*$|[^/]*(?:audit|ensemble|report|session|transcript|-plan)[^/]*$)|[^/]*(?:\d{4}-\d{2}-\d{2}[^/]*|audit|ensemble|transcript)[^/]*\.md$|\.dev\/)/i;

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

/** Only GitHub's noreply address may author, commit or tag. */
const NOREPLY = /<[^<>@\s]+@users\.noreply\.github\.com>$/;

/**
 * D-001 (owner, 02.12): the owner's own identity in commits is allowed and never
 * rewritten. Kept as a SHA-256 of the lower-cased address, so this public file
 * does not spell it. An address with no dot in its domain (`x@x`) reaches no one.
 */
const OWNER_IDENTITY_SHA256 = new Set([
  "21f32cee405d355c90b8a369e9707cc76f42e99c3188d4e3d28b770ddac31f88",
]);
export function identityAllowed(id: string): boolean {
  const t = id.trim();
  if (NOREPLY.test(t)) return true;
  const m = /<([^<>\s]+)@([^<>@\s]+)>$/.exec(t);
  if (!m) return false;
  const [, local, domain] = m as unknown as [string, string, string];
  if (!domain.includes(".")) return true;
  const sha = new Bun.CryptoHasher("sha256")
    .update(`${local}@${domain}`.toLowerCase())
    .digest("hex");
  return OWNER_IDENTITY_SHA256.has(sha);
}

/**
 * Commits in `revs` (git rev-list arguments): message, author and committer,
 * added lines (a merge against its first parent) and file names, in one git log.
 */
export function scanRange(
  range: string | string[],
  root = repoRoot(),
  values = privateValues(root),
  historicalUlids: ReadonlySet<string> = PUBLISHED_ULID_SHA256,
): string[] {
  const revs = Array.isArray(range) ? range : range.split(/\s+/).filter(Boolean);
  if (!revs.length) return [];
  const out = git(root, [
    "log",
    "--no-color",
    "-U0",
    "--diff-merges=first-parent",
    "--format=%x00%x01C%H%x00%an <%ae>%x00%cn <%ce>%x00%B%x00",
    ...revs,
  ]);
  const hits: string[] = [];
  for (const block of out.split("\0\x01C").slice(1)) {
    const [sha = "", author = "", committer = "", body = "", diff = ""] = block.split("\0");
    const short = sha.slice(0, 7);
    for (const [who, id] of [
      ["author", author],
      ["committer", committer],
    ] as const)
      if (!identityAllowed(id)) hits.push(`${short} ${who}: not a noreply address`);
    hits.push(...scanText(`${short} message`, body, values, []));
    const lines = diff.split("\n");
    // Added lines per file, so the author's name stays allowed in LICENSE and package.json only.
    const byFile = new Map<string, string[]>();
    let file = "";
    for (const l of lines) {
      if (l.startsWith("+++ ")) file = l.replace(/^\+\+\+ (?:b\/)?/, "");
      else if (l.startsWith("+")) byFile.set(file, [...(byFile.get(file) ?? []), l]);
    }
    for (const [f, added] of byFile)
      hits.push(
        ...scanText(
          `${short} diff ${f}`,
          added.join("\n"),
          values,
          allowedSpans(root, f),
          historicalUlids,
        ),
      );
    for (const l of lines)
      if (l.startsWith("+++ b/") || l.startsWith("--- a/"))
        hits.push(...scanName(`${short} ${l.slice(6)}`, values));
  }
  return hits;
}

/**
 * Everything a push would publish (pre-push --history): every commit reachable
 * from `refs` (see scanRange), every annotated tag's tagger and message, and
 * the ref names themselves.
 */
export function scanHistory(
  refs: readonly string[],
  root = repoRoot(),
  values = privateValues(root),
): string[] {
  const exists = (r: string) => {
    try {
      git(root, ["rev-parse", "--verify", "-q", `${r}^{}`]);
      return true;
    } catch {
      return r.includes("..");
    }
  };
  // rev-list options (--not, --remotes=…) pass through to the commit scan only.
  // --name=<ref>: a name the push writes on the remote, checked as text only.
  const nameOnly = refs.filter((r) => r.startsWith("--name=")).map((r) => r.slice(7));
  const opts = refs.filter((r) => r.startsWith("--") && !r.startsWith("--name="));
  const names = refs.filter((r) => !r.startsWith("--"));
  const hits = scanRange([...names.filter(exists), ...opts], root, values);
  for (const ref of nameOnly) {
    hits.push(...scanText(`remote ref ${ref}`, ref, values, []));
    if (/(?:^|[/_-])thr_[a-z0-9]{10}\b/.test(ref))
      hits.push(`remote ref ${ref}: a BB thread id in a ref name`);
  }
  for (const ref of names) {
    hits.push(...scanText(`ref ${ref}`, ref, values, []));
    if (/(?:^|[/_-])thr_[a-z0-9]{10}\b/.test(ref))
      hits.push(`ref ${ref}: a BB thread id in a ref name`);
    if (ref.includes("..") || !exists(ref) || git(root, ["cat-file", "-t", ref]).trim() !== "tag")
      continue;
    const tag = git(root, ["cat-file", "tag", ref]);
    const tagger = /^tagger (.+?) \d+ [+-]\d{4}$/m.exec(tag)?.[1] ?? "";
    if (tagger && !identityAllowed(tagger)) hits.push(`tag ${ref} tagger: not a noreply address`);
    hits.push(
      ...scanText(`tag ${ref} message`, tag.split("\n\n").slice(1).join("\n\n"), values, []),
    );
  }
  return hits;
}

if (import.meta.main) {
  const [mode, arg] = process.argv.slice(2);
  const root = repoRoot(process.cwd());
  const hook =
    mode === "--staged" || mode === "--message" || mode === "--range" || mode === "--history";
  if (mode && !hook) {
    console.error(`privacy guard: unknown mode ${mode}`);
    process.exit(2);
  }
  if ((mode === "--message" || mode === "--range" || mode === "--history") && !arg) {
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
          : mode === "--history"
            ? scanHistory(process.argv.slice(3), root)
            : scanTree(root);
  if (hits.length) {
    console.error(
      `privacy guard: owner data found (this repository is public):\n  ${hits.join("\n  ")}`,
    );
    process.exit(1);
  }
}
