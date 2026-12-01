// B-214 (AGT-193, P0): the plugin decides every approval card a routine-lineage
// worker raises. Spec: architect-ensembles/p0-routine-code/spec.md (Architect,
// 01.12 17:46). Such workers run in accept-edits, so each step that is not a
// plain edit of the workspace raises a card; none of them reaches the user.
// Default deny. Allowed: reading; Notion and read or draft MCP tools (allowedMcpTool); writes and a few local
// file commands whose every path lies in the worker's own workspace or thread
// storage and in no repository. Denied: git, gh, other bb, package managers,
// interpreters and wrappers, sandbox escapes, anything not understood.

import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { readOnlyCommand, readOnlyTool } from "./readOnlyCommand.ts";

export interface GateRoots {
  /** The worker's workspace and its thread storage (canonical or not; canonicalised here). */
  roots: readonly string[];
  /** Paths that never count as the worker's own (the plugin's store, ~/.ssh …). */
  deny: readonly string[];
  /** BB project source roots: every one is a repository. */
  projectRoots?: readonly string[];
  /** The home folder (tests set it); the repository search stops there. */
  home?: string;
}

export type GateVerdict = { allow: true; why: string } | { allow: false; why: string };

const ok = (why: string): GateVerdict => ({ allow: true, why });
const no = (why: string): GateVerdict => ({ allow: false, why });

/**
 * Security's re-check of AGT-193: MCP tools by exact server and exact
 * tool name, never a wildcard. Notion in full; Telegram, WhatsApp and Gmail
 * only read and draft. Sends, replies, forwards, edits, deletes, read marks,
 * button presses and contact, group or settings changes are denied.
 */
const NOTION_SERVERS = new Set(["claude_ai_Notion", "notion", "plugin_design_notion"]);
const TELEGRAM_TOOLS = new Set([
  "get_chat",
  "get_chats",
  "get_history",
  "get_messages",
  "get_messages_after",
  "get_message_context",
  "get_full_chat",
  "get_full_user",
  "get_participants",
  "get_pinned_messages",
  "get_drafts",
  "get_me",
  "get_media_info",
  "get_message_link",
  "get_message_reactions",
  "get_user_status",
  "get_last_interaction",
  "get_direct_chat_by_contact",
  "get_contact_chats",
  "list_chats",
  "list_contacts",
  "list_messages",
  "list_topics",
  "list_folders",
  "search_messages",
  "search_contacts",
  "download_media",
  "save_draft",
]);
const WHATSAPP_TOOLS = new Set([
  "list_chats",
  "list_messages",
  "get_chat",
  "get_message_context",
  "get_group_info",
  "get_poll_results",
  "search_contacts",
  "download_media",
]);
const GMAIL_TOOLS = new Set([
  "search_threads",
  "get_thread",
  "get_message",
  "list_labels",
  "list_drafts",
  "get_draft",
  "download_gmail_attachment",
  "create_draft",
  "update_draft",
]);
const MCP_ALLOW: ReadonlyArray<[ReadonlySet<string>, ReadonlySet<string> | "all"]> = [
  [NOTION_SERVERS, "all"],
  [new Set(["telegram-mcp", "telegram-mcp-work"]), TELEGRAM_TOOLS],
  [new Set(["whatsapp"]), WHATSAPP_TOOLS],
  [new Set(["claude_ai_Gmail", "gmail"]), GMAIL_TOOLS],
];

/** An MCP tool a routine worker may call: exact server, exact tool name. */
export function allowedMcpTool(tool: string): boolean {
  const m = /^mcp__([A-Za-z0-9_-]+?)__([A-Za-z0-9_-]+)$/.exec(tool);
  if (!m) return false;
  const [, server, name] = m as unknown as [string, string, string];
  for (const [servers, tools] of MCP_ALLOW)
    if (servers.has(server)) return tools === "all" || tools.has(name);
  return false;
}

/**
 * Names that are executable configuration for agents (hooks, settings,
 * instructions, MCP servers): never written by routine work, in any segment.
 */
const AGENT_CONFIG = new Set([".claude", "claude.md", "agents.md", ".mcp.json"]);
const touchesAgentConfig = (p: string) =>
  p.split(/[/\\]/).some((seg) => AGENT_CONFIG.has(seg.toLowerCase()));

/** Local file programs a routine worker may run on its own paths. */
const FILE_TOOLS = new Set(["mkdir", "cp", "mv", "touch", "tee", "cat", "echo", "printf", "jq"]);

/** Tool names that write one file (Claude Code, Codex, ACP). */
const WRITE_TOOLS =
  /^(Write|Edit|MultiEdit|NotebookEdit|write_file|edit_file|create_file|str_replace_editor|apply_patch)$/;
/** Tool names that run a shell command. */
const SHELL_TOOLS = /^(Bash|Shell|exec|exec_command|run_command|terminal|run_terminal_cmd)$/;

/** The canonical form of a path whose tail may not exist yet. */
export function canonicalPath(p: string): string {
  let cur = resolve(p);
  const tail: string[] = [];
  for (;;) {
    try {
      return join(realpathSync(cur), ...tail.reverse());
    } catch {
      const up = dirname(cur);
      if (up === cur) return resolve(p);
      tail.push(cur.slice(up.length).replace(/^[/\\]/, ""));
      cur = up;
    }
  }
}

const under = (p: string, root: string) =>
  p === root || p.startsWith(root.endsWith(sep) ? root : root + sep);

/** A repository holds the path: a `.git` (folder or file) above it, up to home; or a BB project root. */
export function inRepository(p: string, g: Pick<GateRoots, "projectRoots" | "home">): boolean {
  const home = canonicalPath(g.home ?? homedir());
  for (const r of g.projectRoots ?? []) if (under(p, canonicalPath(r))) return true;
  let cur = p;
  for (;;) {
    if (existsSync(join(cur, ".git"))) return true;
    if (cur === home) return false;
    const up = dirname(cur);
    if (up === cur) return false;
    cur = up;
  }
}

/** Where a path lies: in the worker's own place (and no repository), or not. */
export function ownPath(path: string, cwd: string | null, g: GateRoots): boolean {
  if (!path) return false;
  const raw = path.startsWith("~/") ? join(g.home ?? homedir(), path.slice(2)) : path;
  if (!isAbsolute(raw) && !cwd) return false;
  const p = canonicalPath(isAbsolute(raw) ? raw : resolve(cwd as string, raw));
  if (touchesAgentConfig(raw) || touchesAgentConfig(p)) return false;
  for (const d of g.deny) if (under(p, canonicalPath(d))) return false;
  if (!g.roots.some((r) => under(p, canonicalPath(r)))) return false;
  return !inRepository(p, g);
}

/** Splits a command on && ; | outside quotes; null on substitution, redirection into odd places, or glob. */
function segments(command: string): string[][] | null {
  const out: string[][] = [];
  let words: string[] = [];
  let cur = "";
  let has = false;
  let quote: "'" | '"' | null = null;
  const push = () => {
    if (has || cur) words.push(cur);
    cur = "";
    has = false;
  };
  const end = () => {
    push();
    if (!words.length) return false;
    out.push(words);
    words = [];
    return true;
  };
  for (let i = 0; i < command.length; i++) {
    const ch = command[i] as string;
    if (quote) {
      if (ch === quote) quote = null;
      else if (quote === '"' && (ch === "$" || ch === "`" || ch === "\\")) return null;
      else cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      has = true;
      continue;
    }
    if (ch === " " || ch === "\t") {
      push();
      continue;
    }
    if (ch === "&" && command[i + 1] === "&") {
      if (!end()) return null;
      i++;
      continue;
    }
    if (ch === ";" || ch === "|") {
      if (command[i + 1] === "|") return null;
      if (!end()) return null;
      continue;
    }
    if (ch === ">") {
      // A redirection target is a path like any other: `> file` / `>> file`.
      push();
      if (command[i + 1] === ">") i++;
      words.push(">");
      continue;
    }
    if ("$`(){}<*?[\\\n\r".includes(ch)) return null;
    cur += ch;
  }
  if (quote) return null;
  if (!end()) return null;
  return out;
}

/** A shell command a routine worker may run: every segment a local file tool on its own paths. */
export function ownCommand(command: string, cwd: string | null, g: GateRoots): boolean {
  const segs = segments(command.trim());
  if (!segs?.length) return false;
  let at = cwd;
  for (const w of segs) {
    const [prog, ...args] = w as [string, ...string[]];
    if (prog === "cd") {
      if (args.length !== 1 || !ownPath(args[0] as string, at, g)) return false;
      at = resolve(at ?? "/", args[0] as string);
      continue;
    }
    if (prog === "bb") {
      const two = `${args[0] ?? ""} ${args[1] ?? ""}`;
      if (two === "agents progress" || two === "agents handoff" || two === "voice transcribe")
        continue;
      return false;
    }
    if (!FILE_TOOLS.has(prog)) return false;
    if (!at || !ownPath(at, null, g)) return false;
    // Every non-flag word that could be a path must be the worker's own.
    for (const a of args) {
      if (a === ">" || a.startsWith("-")) continue;
      if (prog === "echo" || prog === "printf") continue;
      if (prog === "jq" && !a.includes("/") && !a.includes(".")) continue;
      if (!ownPath(a, at, g)) return false;
    }
    // echo/printf write only through a redirection: its target must be own.
    const r = w.indexOf(">");
    if (r >= 0 && !ownPath(w[r + 1] ?? "", at, g)) return false;
  }
  return true;
}

interface Card {
  origin?: { kind?: string } | null;
  payload?: unknown;
}

/** The path a write tool names (Claude Code's input, a presentation detail, Codex's writeScope). */
function writeTarget(s: Record<string, unknown>): string | null {
  const input = (s.input ?? {}) as Record<string, unknown>;
  for (const k of ["file_path", "path", "notebook_path", "filePath"])
    if (typeof input[k] === "string") return input[k] as string;
  const pres = (s.presentation ?? {}) as { detail?: unknown; title?: unknown };
  if (typeof pres.detail === "string" && pres.detail.startsWith("/")) return pres.detail;
  return null;
}

/**
 * The verdict on one approval card of a routine-lineage worker. Pure apart
 * from reading the file system to canonicalise paths and find repositories.
 */
export function routineCardVerdict(card: Card, cwdHint: string | null, g: GateRoots): GateVerdict {
  const p = card.payload as
    | { kind?: string; subject?: Record<string, unknown> | null; availableDecisions?: string[] }
    | null
    | undefined;
  if (!p || p.kind !== "approval" || !p.subject || typeof p.subject !== "object")
    return no("not an approval card the gate understands");
  const s = p.subject;
  const kind = s.kind;
  const grants = s.sessionGrant as { fileSystem?: unknown; network?: unknown } | null | undefined;
  if (grants && (grants.fileSystem || grants.network))
    return no("asks for wider file or network access");
  switch (kind) {
    case "permission_grant":
      return no("a request to leave the sandbox or widen permissions");
    case "plan":
      return no("a plan approval");
    case "command": {
      const command = typeof s.command === "string" ? s.command : "";
      const cwd = typeof s.cwd === "string" ? s.cwd : cwdHint;
      if (!command) return no("a command card with no command");
      if (readOnlyCommand(command)) return ok("reads only");
      return ownCommand(command, cwd, g)
        ? ok("a local file step in its own place")
        : no(`not allowed for routine work: ${command.slice(0, 80)}`);
    }
    case "file_change": {
      const scope = typeof s.writeScope === "string" ? s.writeScope : null;
      if (!scope) return no("a file change with no scope");
      return ownPath(scope, cwdHint, g)
        ? ok("writes in its own place")
        : no(`writes outside its own place: ${scope}`);
    }
    case "tool_use": {
      const tool = typeof s.tool === "string" ? s.tool : "";
      if (!tool) return no("a tool card with no tool");
      if (readOnlyTool(tool, s)) return ok("reads only");
      if (WRITE_TOOLS.test(tool)) {
        const target = writeTarget(s);
        return target && ownPath(target, cwdHint, g)
          ? ok("writes in its own place")
          : no(`writes outside its own place: ${target ?? "unknown path"}`);
      }
      if (SHELL_TOOLS.test(tool)) {
        const input = (s.input ?? {}) as { command?: unknown; cwd?: unknown };
        const command = typeof input.command === "string" ? input.command : "";
        const cwd = typeof input.cwd === "string" ? input.cwd : cwdHint;
        if (!command) return no("a shell card with no command");
        if (readOnlyCommand(command)) return ok("reads only");
        return ownCommand(command, cwd, g)
          ? ok("a local file step in its own place")
          : no(`not allowed for routine work: ${command.slice(0, 80)}`);
      }
      if (allowedMcpTool(tool)) return ok("an allowed MCP tool (Notion, or a read or draft)");
      if (tool.startsWith("mcp__") || /^[a-z0-9_-]+__[a-z0-9_-]+/i.test(tool))
        return no(`an MCP tool routine work may not call: ${tool}`);
      return no(`an unknown tool for routine work: ${tool}`);
    }
    default:
      return no("not an approval card the gate understands");
  }
}
