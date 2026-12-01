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

// Security's re-check of AGT-193: MCP by exact allowlist; agent config never written.
test("MCP: Notion in full; Telegram, WhatsApp and Gmail only read and draft; everything else denied", () => {
  const yes = [
    "mcp__claude_ai_Notion__notion-create-pages",
    "mcp__claude_ai_Notion__notion-update-page",
    "mcp__telegram-mcp__get_history",
    "mcp__telegram-mcp__list_messages",
    "mcp__telegram-mcp-work__search_messages",
    "mcp__telegram-mcp__save_draft",
    "mcp__telegram-mcp__download_media",
    "mcp__whatsapp__list_messages",
    "mcp__whatsapp__download_media",
    "mcp__claude_ai_Gmail__search_threads",
    "mcp__claude_ai_Gmail__get_thread",
    "mcp__claude_ai_Gmail__create_draft",
    "mcp__claude_ai_Gmail__update_draft",
  ];
  const no = [
    "mcp__telegram-mcp__send_message",
    "mcp__telegram-mcp__reply_to_message",
    "mcp__telegram-mcp__forward_message",
    "mcp__telegram-mcp__edit_message",
    "mcp__telegram-mcp__delete_message",
    "mcp__telegram-mcp__mark_as_read",
    "mcp__telegram-mcp__press_inline_button",
    "mcp__telegram-mcp__clear_draft",
    "mcp__telegram-mcp__export_chat_invite",
    "mcp__telegram-mcp__add_contact",
    "mcp__telegram-mcp__create_group",
    "mcp__telegram-mcp__set_privacy_settings",
    "mcp__telegram-mcp__send_file",
    "mcp__whatsapp__send_message",
    "mcp__whatsapp__send_reply",
    "mcp__whatsapp__mark_read",
    "mcp__whatsapp__delete_message",
    "mcp__whatsapp__edit_message",
    "mcp__whatsapp__block_contact",
    "mcp__whatsapp__set_group_name",
    "mcp__claude_ai_Gmail__send_message",
    "mcp__claude_ai_Gmail__reply",
    "mcp__claude_ai_Gmail__forward",
    "mcp__claude_ai_Gmail__delete_draft",
    "mcp__claude_ai_Gmail__trash_thread",
    "mcp__claude_ai_Gmail__label_thread",
    "mcp__claude_ai_Slack__slack_send_message",
    "mcp__x-twitter__post_tweet",
    "mcp__fake_Notion__notion-create-pages",
    "mcp__claude_ai_Notionx__notion-create-pages",
    "mcp__telegram-mcp__get_history__send_message",
    "whatsapp__send_message",
  ];
  for (const t of yes) expect([t, allow(tool(t))]).toEqual([t, true]);
  for (const t of no) expect([t, allow(tool(t))]).toEqual([t, false]);
});

test("agent config is never routine work's own: .claude/, CLAUDE.md, AGENTS.md, .mcp.json in any segment", () => {
  for (const p of [
    join(ws, ".claude", "settings.json"),
    join(ws, ".claude", "hooks", "x.sh"),
    join(ws, "CLAUDE.md"),
    join(ws, "sub", "claude.md"),
    join(ws, "AGENTS.md"),
    join(ws, ".mcp.json"),
    join(store, "a", ".Claude", "x"),
  ]) {
    expect([p, allow(tool("Write", { file_path: p }))]).toEqual([p, false]);
    expect([p, allow(cmd(`touch ${p}`))]).toEqual([p, false]);
  }
  expect(allow(cmd("mkdir -p .claude/hooks"))).toBe(false);
  expect(
    allow({
      payload: {
        kind: "approval",
        subject: { kind: "file_change", writeScope: join(ws, ".claude") },
      },
    }),
  ).toBe(false);
  // Look-alikes stay allowed.
  expect(allow(tool("Write", { file_path: join(ws, "claude-notes.md") }))).toBe(true);
  expect(allow(tool("Write", { file_path: join(ws, "my.claude", "x.md") }))).toBe(true);
});
