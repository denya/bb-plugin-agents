// AGT-458 (D-084): the gate's security step and the audit attestation that guards
// the public repository. Real gitleaks and git; `bun` (for `bun audit`) and `gh`
// are stubs on PATH.
import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const repoRoot = new URL("..", import.meta.url).pathname;
const gitleaks = spawnSync("sh", ["-c", "command -v gitleaks"], { encoding: "utf8" }).stdout.trim();

function sandbox(auditExit = 0, ghBody = "exit 0") {
  const dir = mkdtempSync(join(tmpdir(), "gate-"));
  const bin = join(dir, "bin");
  const repo = join(dir, "repo");
  mkdirSync(bin);
  mkdirSync(join(repo, "scripts"), { recursive: true });
  for (const f of [
    ".gitleaks.toml",
    ".gitleaks-version",
    ".audit-waivers",
    "scripts/security-scan.sh",
    "scripts/audit-status.sh",
  ])
    copyFileSync(join(repoRoot, f), join(repo, f));
  const log = join(dir, "bun-args");
  writeFileSync(
    join(bin, "bun"),
    `#!/bin/sh\nprintf '%s\\n' "$@" > "${log}"\necho "No vulnerabilities found"\nexit ${auditExit}\n`,
    { mode: 0o755 },
  );
  writeFileSync(join(bin, "gh"), `#!/bin/sh\n${ghBody}\n`, { mode: 0o755 });
  const env = {
    PATH: `${bin}:${dirname(gitleaks)}:/usr/bin:/bin`,
    HOME: dir,
    TMPDIR: dir,
    GIT_CONFIG_NOSYSTEM: "1",
  };
  const git = (...a: string[]) =>
    spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@x", ...a], {
      cwd: repo,
      env,
      encoding: "utf8",
    });
  git("init", "-q", "-b", "main");
  git("remote", "add", "origin", "https://github.com/someone/bb-plugin-agents-dev.git");
  git("remote", "add", "public", "https://github.com/someone/agents-public.git");
  const commit = (file: string, body: string) => {
    writeFileSync(join(repo, file), body);
    git("add", "-A");
    git("commit", "-qm", "AGT-123: change");
    return git("rev-parse", "HEAD").stdout.trim();
  };
  const sh = (script: string, ...a: string[]) =>
    spawnSync("sh", [script, ...a], { cwd: repo, env, encoding: "utf8" });
  return { dir, repo, env, commit, sh, auditArgs: () => readFileSync(log, "utf8") };
}

test("the security step passes a clean history with fixtures and waives only listed advisories", () => {
  const s = sandbox();
  // The repository's list is empty since AGT-446; a fixture waiver shows the plumbing.
  appendFileSync(join(s.repo, ".audit-waivers"), "GHSA-aaaa-bbbb-cccc AGT-123 fixture\n");
  s.commit("a.ts", 'const k = { clientKey: "ck_a1b2c3d4e5f6a7b8" }; // AGT-123\n');
  const r = s.sh("scripts/security-scan.sh");
  expect(r.stderr).toBe("");
  expect(r.status).toBe(0);
  const args = s.auditArgs().split("\n");
  expect(args).toContain("--audit-level=high");
  expect(args.filter((a) => a.startsWith("--ignore="))).toEqual(["--ignore=GHSA-aaaa-bbbb-cccc"]);
});

test("the security step fails on a committed secret, a failed audit or a missing gitleaks", () => {
  const leak = sandbox();
  leak.commit("cfg.ts", `export const aws = "AKIA${"Z4X7QK2M6PLW3RTB"}";\n`);
  const r = leak.sh("scripts/security-scan.sh");
  expect(r.status).not.toBe(0);
  expect(r.stderr).toContain("gitleaks found a secret");

  const audit = sandbox(1);
  audit.commit("a.ts", "export {};\n");
  const a = audit.sh("scripts/security-scan.sh");
  expect(a.status).not.toBe(0);
  expect(a.stderr).toContain("bun audit failed");

  const none = sandbox();
  none.commit("a.ts", "export {};\n");
  const n = spawnSync("sh", ["scripts/security-scan.sh"], {
    cwd: none.repo,
    env: { ...none.env, PATH: `${join(none.dir, "bin")}:/usr/bin:/bin` },
    encoding: "utf8",
  });
  expect(n.status).not.toBe(0);
  expect(n.stderr).toContain("gitleaks is not on PATH");
});

test("audit-status accepts only security-audit=success on that commit", () => {
  const ok = sandbox(0, "echo success");
  const sha = ok.commit("a.ts", "export {};\n");
  expect(ok.sh("scripts/audit-status.sh", sha).status).toBe(0);
  const none = sandbox(0, "echo");
  const sha2 = none.commit("a.ts", "export {};\n");
  const r = none.sh("scripts/audit-status.sh", sha2);
  expect(r.status).toBe(1);
  expect(r.stderr).toContain("no security-audit=success");
  const down = sandbox(0, "exit 1");
  const sha3 = down.commit("a.ts", "export {};\n");
  expect(down.sh("scripts/audit-status.sh", sha3).status).toBe(1);
});

test("pre-push refuses an unaudited push or a deletion to the public repo, not to the private origin", () => {
  const s = sandbox(0, "echo");
  const sha = s.commit("a.ts", "export {};\n");
  mkdirSync(join(s.repo, ".githooks"));
  copyFileSync(join(repoRoot, ".githooks/pre-push"), join(s.repo, ".githooks/pre-push"));
  const push = (url: string, line: string) =>
    spawnSync("sh", [".githooks/pre-push", "x", url], {
      cwd: s.repo,
      env: s.env,
      input: `${line}\n`,
      encoding: "utf8",
    });
  const pub = "https://github.com/someone/agents-public.git";
  const unaudited = push(pub, `refs/heads/main ${sha} refs/heads/main ${"0".repeat(40)}`);
  expect(unaudited.status).toBe(1);
  expect(unaudited.stderr).toContain("is not audited");
  const del = push(
    "https://github.com/other/bb-plugin-agents/",
    `(delete) ${"0".repeat(40)} refs/tags/v1 ${sha}`,
  );
  expect(del.status).toBe(1);
  expect(del.stderr).toContain("deleting refs/tags/v1 is refused");
  // A deletion on the private origin reaches no check at all.
  const priv = push(
    "https://github.com/someone/bb-plugin-agents-dev.git",
    `(delete) ${"0".repeat(40)} refs/heads/old ${sha}`,
  );
  expect(priv.status).toBe(0);
});

test("release.sh checks the attestation before it tags, and publishes only to public", () => {
  const s = readFileSync(join(repoRoot, "scripts/release.sh"), "utf8");
  const attest = s.indexOf("audit-status.sh");
  expect(attest).toBeGreaterThan(0);
  expect(attest).toBeLessThan(s.indexOf('git tag "$tag" "$sha"'));
  expect(s).toContain('git push -q public "$sha:refs/heads/main" "refs/tags/$tag"');
  expect(s).toContain("gh release create");
  expect(s).not.toMatch(/git push[^\n]*origin[^\n]*refs\/tags[^\n]*\n[^\n]*ls-remote origin/);
});
