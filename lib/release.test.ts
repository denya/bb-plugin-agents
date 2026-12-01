// Release guard: the public repository must hold no owner data, and the
// marketplace listing fields must pass the crawler's rules (get-bb/marketplace
// scripts/crawl-lib.mjs, 2026-11-29). Stands in for `bb plugin publish --check`,
// which the installed BB CLI does not have.
//
// Owner data: scripts/privacy-guard.ts holds the generic patterns and reads the
// exact private values (logins, machine names, hosts) from a local denylist
// outside git; the same check runs in the pre-commit, commit-msg and pre-push
// hooks (.githooks, `bun run hooks`).

import { expect, test } from "bun:test";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { allowedSpans, publicFiles, scanText, scanTree } from "../scripts/privacy-guard.ts";

const root = join(import.meta.dir, "..");
const read = (p: string) => readFileSync(join(root, p), "utf8");

test("public files hold no owner data", () => {
  expect(scanTree(root)).toEqual([]);
});

test("the guard catches tailnet addresses, home paths and denylisted values", () => {
  const scan = (t: string, values: string[] = []) => scanText("f", t, values, []);
  // Built from parts so this file itself passes the tree scan.
  const ip = (...p: number[]) => p.join(".");
  expect(scan(`host ${ip(100, 72, 1, 2)} and ${ip(100, 127, 255, 254)}`)).toHaveLength(2);
  expect(scan("range 100.64.0.0/10, quad 100.100.100.100, public 100.128.0.1")).toEqual([]);
  expect(scan(`10.${ip(100, 64, 1)} and ${ip(100, 64, 1, 2000)}`)).toEqual([]);
  expect(scan(`cd /${"Users"}/someone/code`)).toHaveLength(1);
  expect(scan("cd /Users/x/code")).toEqual([]);
  expect(scan("ssh Example-Laptop.local", ["example-laptop"])).toEqual([
    "f: a private value (14 chars)",
  ]);
  expect(scan("the examples-laptop2 line", ["example-laptop"])).toEqual([]);
  expect(scan("mcp__example-laptop__read", ["example-laptop"])).toHaveLength(1);
  expect(
    scanText("package.json", "github.com/someone/repo", ["someone"], ["github.com/someone/repo"]),
  ).toEqual([]);
  expect(allowedSpans(root, "LICENSE").length).toBeGreaterThan(0);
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
