// Release guard: the public repository must hold no owner data, and the
// marketplace listing fields must pass the crawler's rules (get-bb/marketplace
// scripts/crawl-lib.mjs, 2026-11-29). Stands in for `bb plugin publish --check`,
// which the installed BB CLI does not have.
//
// Exact private values (names, hosts) are never written here: put them, one per
// line, in `.private-denylist` at the repository root (gitignored). Without
// that file only the generic patterns below run.

import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const read = (p: string) => readFileSync(join(root, p), "utf8");

/** Tracked text files: the repository is public, so every one of them ships. */
function publicFiles(): string[] {
  // Untracked files too (not ignored ones): a new test with a home path fails
  // here before it is ever committed (v0.2.81 shipped one, 01.12).
  const out = execFileSync(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    {
      cwd: root,
      encoding: "utf8",
    },
  );
  return out
    .split("\0")
    .filter(Boolean)
    .filter((f) => f !== "bun.lock" && !/\.(png|jpe?g|webp|ico)$/i.test(f))
    .filter((f) => existsSync(join(root, f)));
}

/**
 * The author's name may appear in LICENSE and package.json, the repository's
 * own address anywhere (install lines). They come from package.json, so no private
 * value is written here; they are cut from a file before it is checked.
 */
function allowedSpans(file: string): string[] {
  const pkg = JSON.parse(read("package.json"));
  const repo = String(pkg.repository?.url ?? "").match(/github\.com\/[^/]+\/[^/.]+/)?.[0];
  // The author's name only where it belongs: the license and the package author.
  const author = file === "LICENSE" || file === "package.json" ? String(pkg.author ?? "") : "";
  return [author, repo ?? ""].filter((v) => v.length > 0);
}

const GENERIC: { why: string; re: RegExp }[] = [
  { why: "a home directory path", re: /\/Users\/(?!x\/)[A-Za-z]|\/home\/[a-z]+\//g },
  { why: "a personal mail address", re: /[A-Za-z0-9._%+-]+@(gmail|yandex|mail|icloud)\.[a-z]+/gi },
  { why: "a real tailnet host", re: /\btail[0-9a-f]{6,}\.ts\.net/gi },
  { why: "a real BB thread or project id", re: /\b(thr|proj)_[a-z0-9]{10}\b/g },
];

test("public files hold no owner data", () => {
  const privateValues = existsSync(join(root, ".private-denylist"))
    ? read(".private-denylist")
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith("#"))
    : [];
  const hits: string[] = [];
  for (const f of publicFiles()) {
    const text = allowedSpans(f).reduce((t, span) => t.split(span).join(""), read(f));
    for (const { why, re } of GENERIC) {
      for (const m of text.matchAll(re)) hits.push(`${f}: ${why}: ${m[0]}`);
    }
    for (const v of privateValues) {
      // Whole word, case-sensitive.
      const esc = v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      if (new RegExp(`(?<![\\p{L}\\p{N}_])${esc}(?![\\p{L}\\p{N}_])`, "u").test(text))
        hits.push(`${f}: a private value (${v.length} chars)`);
    }
  }
  expect(hits).toEqual([]);
});

test("prompts, skills, code and docs use they, not he/his/him, for the user", () => {
  const promptFiles = publicFiles().filter(
    (f) => /\.(ts|tsx|md)$/.test(f) && f !== "lib/release.test.ts",
  );
  const hits: string[] = [];
  for (const f of promptFiles) {
    // A quoted "he" (an example of a vague word) is allowed.
    const text = read(f).replace(/"he"/g, "");
    for (const m of text.matchAll(/\b(he|his|him|himself)\b/gi)) hits.push(`${f}: ${m[0]}`);
  }
  expect(hits).toEqual([]);
});

const CATEGORIES = new Set([
  "themes-and-appearance",
  "thread-management",
  "thread-content",
  "memory-and-context",
  "security",
  "agents-and-providers",
  "token-usage-and-limits",
  "notifications",
  "code-and-reviews",
  "file-viewers-and-editors",
  "cloud-and-remote",
  "command-line",
  "utilities",
  "plugin-development",
  "tasks-and-workflows",
]);

/** PNG width from the IHDR chunk, or null for another format. */
function pngWidth(buf: Buffer): number | null {
  if (buf.length < 24 || buf.readUInt32BE(0) !== 0x89504e47) return null;
  return buf.readUInt32BE(16);
}

test("listing fields pass the marketplace crawler's rules", () => {
  const pkg = JSON.parse(read("package.json"));
  expect(pkg.name.replace(/^@[^/]+\//, "").replace(/^bb-plugin-/, "")).toBe("agents");
  expect(typeof pkg.bb?.name).toBe("string");
  const description: string = pkg.bb?.description ?? "";
  expect(description.trim().length).toBeGreaterThan(0);
  const hook = description.split(/(?<=\.)\s/)[0] ?? "";
  expect(hook.length).toBeLessThanOrEqual(140);

  const market = pkg.bbMarketplace ?? {};
  for (const k of Object.keys(market)) {
    expect(["category", "secondaryCategories", "screenshots"]).toContain(k);
  }
  expect(CATEGORIES.has(market.category)).toBe(true);
  const secondary: string[] = market.secondaryCategories ?? [];
  expect(secondary.length).toBeLessThanOrEqual(3);
  for (const c of secondary) {
    expect(CATEGORIES.has(c)).toBe(true);
    expect(c).not.toBe(market.category);
  }

  const tags = (pkg.keywords ?? []).filter(
    (k: string) => !["bb-plugin", "bb", "bb-plugins"].includes(k),
  );
  expect(tags.length).toBeLessThanOrEqual(10);
  for (const t of tags) expect(t).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);

  const shots: string[] = market.screenshots ?? [];
  expect(shots.length).toBeLessThanOrEqual(6);
  for (const s of shots) {
    expect(s).toMatch(/^(\.\/)?[A-Za-z0-9._/-]+\.(png|jpe?g|webp)$/);
    const p = join(root, s);
    expect(existsSync(p)).toBe(true);
    expect(statSync(p).size).toBeLessThanOrEqual(2 * 1024 * 1024);
    const w = pngWidth(readFileSync(p));
    if (w !== null) expect(w).toBeGreaterThanOrEqual(1200);
  }
});

test("PLUGIN_OVERVIEW.md follows the overview rules", () => {
  const text = read("PLUGIN_OVERVIEW.md");
  expect([...text].length).toBeLessThanOrEqual(4000);
  expect(text.startsWith("# ")).toBe(false);
  expect(text).not.toMatch(/<[a-zA-Z/][^>]*>/); // raw HTML
  expect(text).not.toMatch(/!\[/); // images
  expect(text).not.toMatch(/^\s*\|.*\|\s*$/m); // tables
  expect(text).not.toMatch(/^\s*[-*] \[[ xX]\]/m); // task lists
  for (const m of text.matchAll(/\]\(([^)]+)\)/g)) expect(m[1]).toMatch(/^https:\/\//);
});
