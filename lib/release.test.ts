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
import {
  allowedSpans,
  denylistFiles,
  publicFiles,
  scanText,
  scanTree,
} from "../scripts/privacy-guard.ts";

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
  expect(
    scan(`10.${ip(100, 64, 1)} and ${ip(100, 64, 1, 2000)}`).filter((h) => h.includes("tailnet")),
  ).toEqual([]);
  expect(scan(`cd /${"Users"}/someone/code`)).toHaveLength(1);
  expect(scan("cd /Users/x/code")).toEqual([]);
  expect(scan(`log at /${"private"}/tmp/claude-501/x`)).toHaveLength(1);
  expect(scan(`disk /${"Volumes"}/Backup/x`)).toHaveLength(1);
  expect(scan("ssh Example-Laptop.local", ["example-laptop"])).toEqual([
    "f: a private value (14 chars)",
  ]);
  expect(scan("the examples-laptop2 line", ["example-laptop"])).toEqual([]);
  expect(scan("mcp__example-laptop__read", ["example-laptop"])).toHaveLength(1);
  expect(
    scanText("package.json", "github.com/someone/repo", ["someone"], ["github.com/someone/repo"]),
  ).toEqual([]);
  expect(allowedSpans(root, "LICENSE").length).toBeGreaterThan(0);
  // The plugin's website domain (package.json homepage) may appear in any file.
  const site = new URL(JSON.parse(read("package.json")).homepage).host;
  expect(allowedSpans(root, "README.md")).toContain(site);
  // Tailscale IPv6: a device address is caught, the range prefix is not.
  const v6 = ["fd7a", "115c", "a1e0"].join(":");
  expect(scan(`dns ${v6}:ab12:4843:cd96:6258:b240`)).toHaveLength(1);
  expect(scan(`range ${v6}::/48`)).toEqual([]);
  expect(scan(`thread ${"thr"}_xxxxxxxxxx`)).toEqual([]);
  expect(scan(`thread ${"thr"}_ab12cd34ef`)).toHaveLength(1);
});

test("the guard fails closed in the hooks without a denylist, and checks file names", async () => {
  const { spawnSync } = await import("node:child_process");
  const { mkdtemp, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const home = await mkdtemp(join(tmpdir(), "guard-home-"));
  const guard = join(root, "scripts", "privacy-guard.ts");
  const run = (env: Record<string, string>, ...args: string[]) =>
    spawnSync("bun", [guard, ...args], {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, HOME: home, BB_AGENTS_PRIVATE_DENYLIST: "", ...env },
    });
  // No denylist anywhere (a worktree of this repo may still have a .private-denylist in
  // the main checkout: only assert when none is found).
  const prev = process.env.HOME;
  process.env.HOME = home;
  const none = denylistFiles(root).length === 0;
  process.env.HOME = prev;
  if (none) expect(run({}, "--staged").status).toBe(1);
  // A named list that does not exist: refused in every mode.
  expect(run({ BB_AGENTS_PRIVATE_DENYLIST: join(home, "missing") }, "--staged").status).toBe(1);
  // An empty list is a deliberate «no private values».
  await writeFile(join(home, "empty"), "");
  expect(run({ BB_AGENTS_PRIVATE_DENYLIST: join(home, "empty") }, "--staged").status).toBe(0);
  // A bad mode or a mode without its argument is an error, not a tree scan.
  expect(run({ BB_AGENTS_PRIVATE_DENYLIST: join(home, "empty") }, "--nope").status).toBe(2);
  expect(run({ BB_AGENTS_PRIVATE_DENYLIST: join(home, "empty") }, "--range").status).toBe(2);
  // Reports under docs/ (reviews, audits, ensembles, dated notes) are refused by name.
  const { REPORT_FILE } = await import("../scripts/privacy-guard.ts");
  for (const f of [
    "docs/review-2026-01-15.md",
    "docs/token-audit-2026-01-15.md",
    "docs/internal/notes.md",
    "docs/ensemble-run.md",
    "docs/marketplace-plan.md",
  ])
    expect(REPORT_FILE.test(f)).toBe(true);
  for (const f of ["docs/REVIEW-PRINCIPLES.md", "docs/REFERENCE.md", "docs/PRINCIPLES.md"])
    expect(REPORT_FILE.test(f)).toBe(false);
  // File names: a private value in a path is a hit.
  expect(
    scanText(
      "docs/example-laptop.md (file name)",
      "docs/example-laptop.md",
      ["example-laptop"],
      [],
    ),
  ).toHaveLength(1);
  // Several guard runs in child processes: slow under a loaded full run.
}, 60_000);

test("the guard catches ids, emails, phones, JIDs, chat ids, LAN addresses and op:// refs", () => {
  // Built from parts so this file itself passes the tree scan.
  const j = (...p: string[]) => p.join("");
  const scan = (t: string) => scanText("f", t, [], []);
  expect(scan(j("sec", "_mq4ab7wn2k"))).toHaveLength(1);
  expect(scan(j("sec", "_alpha00001"))).toEqual([]);
  expect(scan(j("q", "_9a8b7c6d5e"))).toHaveLength(1);
  expect(scan("q_0123456789")).toEqual([]);
  expect(scan(j("t_", "k2l1gd"))).toHaveLength(1);
  expect(scan("t_task01 t_zz4821 t_aaaaaa t_live09")).toEqual([]);
  expect(scan(j("someone", "@", "gmail", ".com"))).toHaveLength(2); // personal mail + email
  expect(scan(j("ana", "@", "firm.es"))).toHaveLength(1);
  expect(scan("buyer@example.org a@x.com 572768+u@users.noreply.github.com")).toEqual([]);
  expect(scan(j("+34", " 612 345 678"))).toHaveLength(1);
  expect(scan(j("34", "612345678", "@s.whatsapp.net"))).toHaveLength(1);
  expect(scan("34600000001@s.whatsapp.net 34699999999@s.whatsapp.net")).toEqual([]);
  expect(scan(j("-100", "2233445566"))).toHaveLength(1);
  expect(scan("-1001234567890")).toEqual([]);
  expect(scan(j("192.", "168.1.20"))).toHaveLength(1);
  expect(scan(j("10.", "42.0.7"))).toHaveLength(1);
  expect(scan(j("op:", "//Vault/item/password"))).toHaveLength(1);
  // exact: matches with case only.
  expect(scanText("f", "the Acme Vault login", ["exact:Acme Vault"], [])).toHaveLength(1);
  expect(scanText("f", "open the acme vault", ["exact:Acme Vault"], [])).toEqual([]);
});

test("history mode refuses a non-noreply identity and reads tags and ref names", async () => {
  const { scanHistory } = await import("../scripts/privacy-guard.ts");
  const { mkdtemp } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { execFileSync } = await import("node:child_process");
  const dir = await mkdtemp(join(tmpdir(), "guard-hist-"));
  const g = (...a: string[]) => execFileSync("git", a, { cwd: dir, encoding: "utf8" });
  g("init", "-q");
  const { writeFileSync } = await import("node:fs");
  writeFileSync(join(dir, "package.json"), "{}");
  g("add", ".");
  const mail = ["someone", "example.net"].join("@");
  g("-c", "user.name=A", "-c", `user.email=${mail}`, "commit", "-qm", "one");
  g("-c", "user.name=A", "-c", `user.email=${mail}`, "tag", "-a", "v1", "-m", "tag msg");
  const hits = scanHistory(["HEAD", "refs/tags/v1"], dir, []);
  expect(hits.some((h) => h.includes("author: not a noreply"))).toBe(true);
  expect(hits.some((h) => h.includes("tagger: not a noreply"))).toBe(true);
  const ok = ["572768+u", "users.noreply.github.com"].join("@");
  g(
    "-c",
    "user.name=A",
    "-c",
    `user.email=${ok}`,
    "commit",
    "-q",
    "--allow-empty",
    "-m",
    "Cmd two (a message that starts with C)",
  );
  expect(scanHistory(["HEAD~1..HEAD"], dir, [])).toEqual([]);
  expect(scanHistory([["bb/x-thr", "ab12cd34ef"].join("_")], dir, []).length).toBeGreaterThan(0);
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

test("D-001: the owner's identity (by hash) and dotless placeholders pass; other addresses do not", async () => {
  const { identityAllowed } = await import("../scripts/privacy-guard.ts");
  expect(identityAllowed(`A <${["572768+u", "users.noreply.github.com"].join("@")}>`)).toBe(true);
  expect(identityAllowed("w <x@x>")).toBe(true);
  expect(identityAllowed(`A <${["someone", "example.net"].join("@")}>`)).toBe(false);
  expect(identityAllowed(`A <${["someone", "gmail.com"].join("@")}>`)).toBe(false);
  expect(identityAllowed("A")).toBe(false);
});
