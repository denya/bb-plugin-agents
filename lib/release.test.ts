// Release guard: the public repository must hold no owner data, and the
// marketplace listing fields must pass the crawler's rules (get-bb/marketplace
// scripts/crawl-lib.mjs, 2026-11-29). Stands in for `bb plugin publish --check`,
// which the installed BB CLI does not have.
//
// Owner data: scripts/privacy-guard.ts holds the generic patterns and reads the
// exact private values (logins, machine names, hosts) from a local denylist
// outside git; the same check runs in the pre-commit, commit-msg and pre-push
// hooks (.githooks, `bun run hooks`).

import { afterAll, beforeAll, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  allowedSpans,
  identityAllowed,
  publicFiles,
  REPORT_FILE,
  repoRoot,
  scanHistory,
  scanRange,
  scanStaged,
  scanText,
  scanTree,
} from "../scripts/privacy-guard.ts";

const root = join(import.meta.dir, "..");
const read = (p: string) => readFileSync(join(root, p), "utf8");

let fixtureHome: string;
let repo: string;
const gitEnv = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))),
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", env: gitEnv });

beforeAll(() => {
  fixtureHome = mkdtempSync(join(tmpdir(), "guard-test-"));
  repo = join(fixtureHome, "checkout");
  git(fixtureHome, "init", "-q", repo);
  repo = repoRoot(repo);
  writeFileSync(join(repo, "package.json"), "{}");
  writeFileSync(join(repo, ".gitignore"), "private.tmp\n");
  writeFileSync(join(repo, "README.md"), "# Safe fixture\n");
  writeFileSync(join(repo, "private.tmp"), "example-laptop");
  git(repo, "add", "package.json", ".gitignore", "README.md");
});
afterAll(() => rmSync(fixtureHome, { recursive: true, force: true }));

test("the tree guard scans tracked and unignored files, including file names", () => {
  const denylist = join(fixtureHome, "fixture-denylist");
  writeFileSync(denylist, "\n# fixture entry\nexample-laptop\n");
  const previous = {
    HOME: process.env.HOME,
    BB_AGENTS_PRIVATE_DENYLIST: process.env.BB_AGENTS_PRIVATE_DENYLIST,
  };
  const name = "example-laptop.md";
  const path = join(repo, name);
  try {
    process.env.HOME = fixtureHome;
    process.env.BB_AGENTS_PRIVATE_DENYLIST = denylist;
    expect(scanTree(repo)).toEqual([]);
    writeFileSync(path, "example-laptop");
    expect(scanTree(repo)).toEqual([
      `${name} (file name): a private value (14 chars)`,
      `${name}: a private value (14 chars)`,
    ]);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(path, { force: true });
  }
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

test("the guard fails closed without a denylist and refuses invalid modes", () => {
  const guard = join(root, "scripts", "privacy-guard.ts");
  // Launch Bun from the source directory to avoid slow launches from the system temp directory.
  const run = (denylist: string, ...args: string[]) =>
    spawnSync(process.execPath, [guard, ...args], {
      cwd: root,
      env: {
        ...gitEnv,
        GIT_DIR: join(repo, ".git"),
        GIT_WORK_TREE: repo,
        HOME: fixtureHome,
        BB_AGENTS_PRIVATE_DENYLIST: denylist,
      },
      encoding: "utf8",
    });
  const empty = join(fixtureHome, "empty");
  writeFileSync(empty, "");
  const absent = run("", "--staged");
  const missing = run(join(fixtureHome, "missing"), "--staged");
  expect(absent.status).toBe(1);
  expect(absent.stderr).toContain("no local denylist");
  expect(missing.status).toBe(1);
  expect(missing.stderr).toContain("names a missing file");
  expect(run(empty, "--staged").status).toBe(0);
  expect(run(empty, "--nope").status).toBe(2);
  expect(run(empty, "--range").status).toBe(2);
  // Five Bun launches: under the gate's 9 parallel workers they took over the
  // default 5 s (v0.9.12 pre-push), so the kill left status null.
}, 30_000);

test("report file names are refused and public reference documents are allowed", () => {
  // Reports under docs/ (reviews, audits, ensembles, dated notes) are refused by name.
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
});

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

test("history mode rejects private identities, messages, file contents and ref names", () => {
  const dir = join(fixtureHome, "history");
  git(fixtureHome, "init", "-q", dir);
  writeFileSync(join(dir, "package.json"), "{}");
  writeFileSync(join(dir, "fixture.txt"), "example-laptop");
  git(dir, "add", ".");
  const run = (mail: string, ...args: string[]) =>
    git(dir, "-c", "user.name=A", "-c", `user.email=${mail}`, ...args);
  const mail = ["someone", "example.net"].join("@");
  run(mail, "commit", "-qm", "example-laptop commit message");
  run(mail, "tag", "-a", "v1", "-m", "example-laptop tag message");

  const ref = ["bb/x-thr", "ab12cd34ef"].join("_");
  const values = ["example-laptop"];
  const hits = scanHistory(["HEAD", "refs/tags/v1", ref, `--name=${ref}`], dir, values);
  const commit = git(dir, "rev-parse", "--short=7", "HEAD").trim();
  expect(hits).toEqual(
    expect.arrayContaining([
      `${commit} author: not a noreply address`,
      `${commit} committer: not a noreply address`,
      "tag refs/tags/v1 tagger: not a noreply address",
      `${commit} message: a private value (14 chars)`,
      `${commit} diff fixture.txt: a private value (14 chars)`,
      "tag refs/tags/v1 message: a private value (14 chars)",
      `ref ${ref}: a BB thread id in a ref name`,
      `remote ref ${ref}: a BB thread id in a ref name`,
    ]),
  );

  const ok = ["572768+u", "users.noreply.github.com"].join("@");
  run(ok, "commit", "-q", "--allow-empty", "-m", "Cmd two (a message that starts with C)");
  expect(scanHistory(["HEAD~1..HEAD"], dir, values)).toEqual([]);
});

test("BB record IDs are redacted and the published history exemption applies only to added lines", () => {
  const id = `01M9${"A".repeat(22)}`;
  const placeholder = "01TEST000000000000000000A1";
  expect(scanText("text", id, [], [])).toEqual(["text: a real BB record id (ULID)"]);
  expect(scanText("text", placeholder, [], [])).toEqual([]);
  expect(scanText("text", `01ab${"f".repeat(22)}`, [], [])).toEqual([]);

  const dir = join(fixtureHome, "record-history");
  git(fixtureHome, "init", "-q", dir);
  writeFileSync(join(dir, "package.json"), "{}");
  writeFileSync(join(dir, "fixture.txt"), id);
  git(dir, "add", ".");
  expect(scanTree(dir, [])).toEqual(["fixture.txt: a real BB record id (ULID)"]);
  expect(scanStaged(dir, [])).toEqual(["fixture.txt: a real BB record id (ULID)"]);
  const commit = (...args: string[]) =>
    git(
      dir,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@users.noreply.github.com",
      "commit",
      "-q",
      ...args,
    );
  commit("-m", "Stored fixture");
  const historical = new Set([new Bun.CryptoHasher("sha256").update(id).digest("hex")]);
  expect(scanRange("HEAD", dir, [])).toHaveLength(1);
  expect(scanRange("HEAD", dir, [], historical)).toEqual([]);
  commit("--allow-empty", "-m", id);
  expect(scanRange("HEAD", dir, [], historical)).toHaveLength(1);
});

test("prompts, skills, code and docs use they, not he/his/him, for the user", () => {
  // A source archive has no index. Use the fixture Git metadata to honor its ignore files.
  const files = existsSync(join(root, ".git"))
    ? publicFiles(root)
    : git(
        root,
        "--git-dir",
        join(repo, ".git"),
        "--work-tree",
        root,
        "ls-files",
        "-z",
        "--cached",
        "--others",
        "--exclude-standard",
      ).split("\0");
  const promptFiles = files.filter(
    (f) => /\.(ts|tsx|md)$/.test(f) && f !== "lib/release.test.ts" && existsSync(join(root, f)),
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

test("D-001: the owner's identity (by hash) and dotless placeholders pass; other addresses do not", () => {
  expect(identityAllowed(`A <${["572768+u", "users.noreply.github.com"].join("@")}>`)).toBe(true);
  expect(identityAllowed("w <x@x>")).toBe(true);
  expect(identityAllowed(`A <${["someone", "example.net"].join("@")}>`)).toBe(false);
  expect(identityAllowed(`A <${["someone", "gmail.com"].join("@")}>`)).toBe(false);
  expect(identityAllowed("A")).toBe(false);
});

// AGT-461 (Security, medium): the private denylist secret never reaches a step that
// runs installed packages, never enters GITHUB_ENV, and external Actions are pinned.
test("AGT-461: privacy.yml keeps the denylist secret to its own step before any install", () => {
  const yml = readFileSync(
    join(import.meta.dir, "..", ".github", "workflows", "privacy.yml"),
    "utf8",
  );
  const steps = yml.split(/\n {6}- /).slice(1);
  const uses = [...yml.matchAll(/uses:\s*(\S+)/g)].map((m) => m[1] as string);
  expect(uses.length).toBeGreaterThan(0);
  for (const u of uses) expect(u).toMatch(/^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/);
  expect(yml).not.toContain("GITHUB_ENV");
  const secret = steps.findIndex((s) => s.includes("secrets.PRIVATE_DENYLIST"));
  const install = steps.findIndex((s) => /bun install|npm install/.test(s));
  expect(secret).toBeGreaterThan(-1);
  expect(steps.filter((s) => /(?<!BB_AGENTS_)PRIVATE_DENYLIST/.test(s)).length).toBe(1);
  expect(secret).toBeLessThan(install);
  expect(steps[secret]).toMatch(/trap 'rm -f "\$list"' EXIT/);
  expect(steps[secret]).not.toMatch(/install|bun run|ci-local/);
});

// AGT-446 (Security, low): cross-spawn below 7.1.2 (via the plugin SDK) carries three
// advisories; the override keeps the lockfile on the fixed version.
test("AGT-446: the lockfile resolves cross-spawn to 7.1.2 or later", () => {
  const lock = readFileSync(join(import.meta.dir, "..", "bun.lock"), "utf8");
  const got = [...lock.matchAll(/"cross-spawn@(\d+)\.(\d+)\.(\d+)"/g)].map((m) =>
    m.slice(1, 4).map(Number),
  );
  expect(got.length).toBeGreaterThan(0);
  for (const [a = 0, b = 0, c = 0] of got)
    expect(a * 1e6 + b * 1e3 + c).toBeGreaterThanOrEqual(7_001_002);
});
