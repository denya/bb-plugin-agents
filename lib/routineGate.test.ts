// B-214 (AGT-193, P0): the routine gate's table, on real folders.
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { routineCardVerdict } from "./routineGate.ts";

const home = mkdtempSync(join(tmpdir(), "gate-home-"));
const ws = join(home, "ws");
const store = join(home, "storage");
const repo = join(home, "repo");
const agents = join(home, ".bb", "agents");
for (const d of [ws, store, join(repo, ".git"), agents]) mkdirSync(d, { recursive: true });
writeFileSync(join(repo, "x.ts"), "");
symlinkSync(repo, join(ws, "link"));
// A repository inside the workspace too.
mkdirSync(join(ws, "inner", ".git"), { recursive: true });
const g = { roots: [ws, store], deny: [agents], projectRoots: [], home };

const cmd = (command: string, cwd: string | null = ws) => ({
  origin: { kind: "provider" },
  payload: {
    kind: "approval",
    availableDecisions: ["allow_once", "deny"],
    subject: { kind: "command", command, cwd },
  },
});
const tool = (name: string, input: Record<string, unknown> = {}) => ({
  origin: { kind: "provider" },
  payload: { kind: "approval", subject: { kind: "tool_use", tool: name, input, presentation: {} } },
});
const allow = (c: unknown) => routineCardVerdict(c as never, ws, g).allow;

test("allowed: a draft in the workspace, a write in thread storage, git log in a repo, Notion, own bb lines", () => {
  expect(allow(tool("Write", { file_path: join(ws, "draft.md") }))).toBe(true);
  expect(allow(tool("Write", { file_path: join(store, "out", "report.md") }))).toBe(true);
  expect(allow(cmd(`mkdir -p ${join(store, "a")} && echo hi > ${join(store, "a", "b.txt")}`))).toBe(
    true,
  );
  expect(allow(cmd("git log --oneline -5", repo))).toBe(true);
  expect(allow(tool("mcp__claude_ai_Notion__notion-create-pages"))).toBe(true);
  expect(allow(cmd('bb agents progress "step 1 done"'))).toBe(true);
  expect(
    allow({
      payload: {
        kind: "approval",
        subject: { kind: "file_change", writeScope: join(ws, "notes") },
      },
    }),
  ).toBe(true);
});

test("denied: repo edits, git, wrappers, absolute binaries, bb plugin, releases, escapes, symlinks, the plugin store, garbage", () => {
  expect(allow(tool("Edit", { file_path: join(repo, "x.ts") }))).toBe(false);
  expect(allow(tool("Write", { file_path: join(ws, "inner", "a.ts") }))).toBe(false);
  expect(allow(cmd("git commit -am x", repo))).toBe(false);
  expect(allow(cmd("git commit -am x"))).toBe(false);
  expect(allow(cmd(`cd ${repo} && touch a`))).toBe(false);
  expect(allow(cmd("sh -c 'git commit'"))).toBe(false);
  expect(allow(cmd("env git commit"))).toBe(false);
  expect(allow(cmd("/usr/bin/git push"))).toBe(false);
  expect(allow(cmd("bb plugin reload agents"))).toBe(false);
  expect(allow(cmd("bun run release"))).toBe(false);
  expect(allow(cmd("python3 x.py"))).toBe(false);
  expect(allow(cmd(`cp a.md ${join(ws, "link", "y.ts")}`))).toBe(false);
  expect(allow(tool("Write", { file_path: join(ws, "link", "y.ts") }))).toBe(false);
  expect(allow(tool("Write", { file_path: join(agents, "s", "tasks.json") }))).toBe(false);
  expect(allow(tool("Write", { file_path: join(home, "elsewhere.md") }))).toBe(false);
  expect(
    allow({
      payload: {
        kind: "approval",
        subject: {
          kind: "permission_grant",
          permissions: { fileSystem: { read: [], write: ["/"] }, network: null },
          toolName: "Bash",
        },
      },
    }),
  ).toBe(false);
  expect(
    allow({
      payload: {
        kind: "approval",
        subject: {
          kind: "command",
          command: "touch a",
          cwd: ws,
          sessionGrant: { fileSystem: { read: [], write: [repo] }, network: null },
        },
      },
    }),
  ).toBe(false);
  expect(allow(tool("SomeUnknownTool"))).toBe(false);
  expect(allow({ payload: "garbage" })).toBe(false);
  expect(allow({ payload: { kind: "approval", subject: null } })).toBe(false);
  expect(allow(cmd("echo $(git push)"))).toBe(false);
});
