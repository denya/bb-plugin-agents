// protect-plugin.ts — the Claude Code PreToolUse hook behind scripts/protect-plugin.sh
// (0.3.2, Security's review of P0 v2). Self-contained: node built-ins only, because
// scripts/install-protect-plugin.sh copies it to ~/.claude/hooks/ as is.
//
// What it guards, for BB threads only (no BB_THREAD_ID: the wrapper allows all):
// 1. Protected zones: the plugin repository and its worktrees, the agents folder,
//    ~/.bb/plugins (except environment host data, where workers' own places live),
//    and any .claude/, .codex/, .gemini/, CLAUDE.md, AGENTS.md, .mcp.json. Paths are
//    canonical: resolved against the call's cwd and every `cd`/`git -C` target,
//    symlinks resolved through the nearest existing ancestor, compared case-folded
//    (APFS ignores case). Inside a zone only a fixed list of read-only programs and
//    flags runs (default deny); a redirection into a zone is always denied.
//    Inline code (python -c, node -e, sh -c, eval, heredocs …) that names a zone,
//    even split by string concatenation or built by a decoder, is denied.
// 2. Outside the sandbox (dangerouslyDisableSandbox), an agent's worker may not run
//    scripts or inline code: inside it the OS sandbox is the backstop for paths no
//    hook can see (a script file, a computed path).
// 3. Routine lineage (a routine run, or work it started) never sends: Telegram,
//    WhatsApp and Gmail only read and draft (exact tool lists, ported from bea051f),
//    and no other MCP tool that sends, posts, replies or forwards.
// Who may: plugin-team agents (setting pluginTeam) unless the work is routine lineage;
// the owner's threads with no agent in the plugin's own project. Whose thread it is
// comes from `bb agents thread-agent` on every call, never a cache; no answer = deny.
// It only allows (exit 0) or denies (exit 2 with a reason); it never asks.

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

export type Who = { agent: string | null; pluginTeam: boolean; routineOrigin: boolean };
export type Conf = {
  home: string;
  repo: string;
  project: string;
  agentsRoot: string;
  /** Worktrees of the plugin repository (git worktree list), besides repo itself. */
  worktrees: string[];
};
export type HookInput = {
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  cwd?: string;
};
/** What a call touches: a protected zone, a step outside the sandbox, or a send. */
export type Target = { kind: "zone" | "unsandboxed" | "send"; what: string };

// ----- paths ---------------------------------------------------------------------

const fold = (p: string) => p.normalize("NFC").toLowerCase();

/** Expand ~ and $HOME, resolve against base, follow symlinks of the nearest existing ancestor. */
export function canon(p: string, base: string, home: string): string {
  let s = p;
  if (s === "~" || s.startsWith("~/")) s = home + s.slice(1);
  else if (/^~[A-Za-z0-9._-]+(\/|$)/.test(s)) s = join(dirname(home), s.slice(1)); // ~user/…
  s = s.replace(/\$\{HOME\}|\$HOME(?![A-Za-z0-9_])/g, home);
  const abs = resolve(isAbsolute(s) ? s : resolve(base, s));
  const rest: string[] = [];
  let cur = abs;
  for (;;) {
    try {
      return fold(join(realpathSync.native(cur), ...rest));
    } catch {
      const up = dirname(cur);
      if (up === cur) return fold(abs);
      rest.unshift(basename(cur));
      cur = up;
    }
  }
}

const under = (p: string, root: string) =>
  p === root || p.startsWith(root.endsWith("/") ? root : `${root}/`);

/** Names that are executable configuration for agents, in any path segment. */
const CONFIG_NAMES = new Set([
  ".claude",
  ".codex",
  ".gemini",
  "claude.md",
  "agents.md",
  ".mcp.json",
]);

const rootsMemo = new WeakMap<Conf, { repos: string[]; agents: string; plugins: string }>();

function roots(conf: Conf) {
  let r = rootsMemo.get(conf);
  if (!r) {
    const c = (x: string) => canon(x, "/", conf.home);
    r = {
      repos: [conf.repo, ...conf.worktrees].filter(Boolean).map(c),
      agents: c(conf.agentsRoot),
      plugins: c(join(conf.home, ".bb", "plugins")),
    };
    rootsMemo.set(conf, r);
  }
  return r;
}

/** The path holds a zone (an ancestor at least two levels deep, such as ~ or ~/code). */
export function holdsZone(p: string, conf: Conf): boolean {
  if (p.split("/").filter(Boolean).length < 2) return false;
  const { repos, agents, plugins } = roots(conf);
  return [...repos, agents, plugins].some((root) => under(root, p) && root !== p);
}

export function zoneOf(p: string, conf: Conf): string | null {
  if (p.split("/").some((seg) => CONFIG_NAMES.has(seg))) return "agent configuration";
  const { repos, agents, plugins } = roots(conf);
  for (const r of repos) if (under(p, r)) return "the Agents plugin repository";
  if (under(p, agents)) return "the agents folder";
  if (under(p, plugins)) {
    // Workers' own places (worktrees, workspaces, checkouts) live in environment host data.
    const rel = p.slice(plugins.length + 1).split("/");
    if (!(rel[0]?.startsWith("environment-") && rel[1] === "host-data" && rel.length > 3))
      return "BB plugins";
  }
  return null;
}

// ----- shell words ----------------------------------------------------------------

const OPS = /[;&|()\n`]/;

/** Segments of a command (split at operators), each a list of words with quotes removed. */
export function segments(cmd: string): string[][] {
  const segs: string[][] = [];
  let words: string[] = [];
  let w = "";
  let has = false;
  let q: "'" | '"' | null = null;
  const endWord = () => {
    if (has) words.push(w);
    w = "";
    has = false;
  };
  const endSeg = () => {
    endWord();
    if (words.length) segs.push(words);
    words = [];
  };
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i] as string;
    if (q) {
      if (ch === q) q = null;
      else if (ch === "\\" && q === '"' && i + 1 < cmd.length) w += cmd[++i];
      else w += ch;
      continue;
    }
    if (ch === "$" && cmd[i + 1] === "'") {
      // ANSI-C quoting: $'…' with \xHH, \NNN, \uHHHH and the usual escapes decoded.
      let j = i + 2;
      while (j < cmd.length && cmd[j] !== "'") {
        if (cmd[j] === "\\" && j + 1 < cmd.length) {
          const rest = cmd.slice(j + 1);
          const m = /^(x[0-9a-fA-F]{1,2}|u[0-9a-fA-F]{1,4}|[0-7]{1,3}|.)/.exec(rest)?.[1] ?? "";
          if (m[0] === "x" || m[0] === "u")
            w += String.fromCharCode(Number.parseInt(m.slice(1), 16));
          else if (/^[0-7]/.test(m)) w += String.fromCharCode(Number.parseInt(m, 8));
          else
            w +=
              (
                { n: "\n", t: "\t", r: "\r", a: "\x07", b: "\b", e: "\x1b" } as Record<
                  string,
                  string
                >
              )[m] ?? m;
          j += 1 + m.length;
        } else w += cmd[j++];
      }
      i = j;
      has = true;
      continue;
    }
    if (ch === "$" && cmd[i + 1] === '"') continue;
    if (ch === "'" || ch === '"') {
      q = ch;
      has = true;
      continue;
    }
    if (ch === "\\" && i + 1 < cmd.length) {
      w += cmd[++i];
      has = true;
      continue;
    }
    if (/\s/.test(ch) && ch !== "\n") {
      endWord();
      continue;
    }
    const two = cmd.slice(i, i + 2);
    if (two === "&&" || two === "||" || two === "$(") {
      endSeg();
      i++;
      continue;
    }
    if (OPS.test(ch)) {
      endSeg();
      continue;
    }
    if (ch === ">" || ch === "<") {
      // A redirection is its own word, so its target is the next one.
      endWord();
      let op = ch;
      while (cmd[i + 1] === ">" || cmd[i + 1] === "<" || cmd[i + 1] === "|" || cmd[i + 1] === "&")
        op += cmd[++i];
      words.push(op);
      continue;
    }
    w += ch;
    has = true;
  }
  endSeg();
  return segs;
}

/** Path candidates in a word: itself, the parts around `=`, `:` and `,`, and a glued short flag's tail. */
/** {a,b} alternatives expanded (at most 32 results). */
function braces(word: string): string[] {
  const m = /^(.*?)\{([^{}]*,[^{}]*)\}(.*)$/.exec(word);
  if (!m) return [word];
  const out: string[] = [];
  for (const alt of (m[2] as string).split(","))
    for (const x of braces(`${m[1]}${alt}${m[3]}`)) if (out.length < 32) out.push(x);
  return out;
}

function candidates(word: string): string[] {
  const out = new Set<string>();
  for (const w of braces(word)) {
    out.add(w);
    // A glob: the literal part before it, and the folder that part is in.
    const g = w.search(/[*?[]/);
    if (g >= 0) {
      out.add(w.slice(0, g));
      out.add(dirname(w.slice(0, g) || "."));
    }
  }
  for (const w of [...out]) for (const c of moreCandidates(w)) out.add(c);
  return [...out].filter((x) => x && !/^-+$/.test(x));
}

function moreCandidates(word: string): string[] {
  const out = new Set<string>([word]);
  for (const part of word.split(/[=:,]/)) if (part) out.add(part);
  const m = /^-[A-Za-z]+([~/].*)$/.exec(word);
  if (m?.[1]) out.add(m[1]);
  return [...out].filter((x) => x && !/^-+$/.test(x));
}

/**
 * The command with quotes and string concatenation glued away, so a path split
 * as '/a/' + 'b' or "a" "b" or join('a', 'b') reads as one: for the marker scan
 * and a second pass of path candidates.
 */
export function glued(cmd: string): string {
  return cmd
    .replace(/['"`]\s*(\+|\.|,|\s)\s*['"`]/g, (_m, op: string) => (op === "," ? "/" : ""))
    .replace(/['"`]/g, "")
    .replace(/\s*\+\s*/g, "");
}

/**
 * $HOME, the hook's own environment (the worker's shell has the same) and
 * NAME=value assignments made earlier in the command, expanded in place.
 */
export function expandVars(
  cmd: string,
  home: string,
  env: Record<string, string | undefined>,
): string {
  const vars = new Map<string, string>([["HOME", home]]);
  for (const [k, v] of Object.entries(env)) if (v !== undefined && k !== "HOME") vars.set(k, v);
  let out = cmd;
  const assign =
    /(?:^|[\s;&|(])(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=("([^"]*)"|'([^']*)'|[^\s;&|)]*)/g;
  for (let pass = 0; pass < 3; pass++) {
    for (const m of out.matchAll(assign))
      vars.set(m[1] as string, m[3] ?? m[4] ?? (m[2] as string));
    out = out.replace(
      /\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g,
      (all, a?: string, b?: string) => {
        const v = vars.get((a ?? b) as string);
        return v === undefined ? all : v;
      },
    );
  }
  return out;
}

// ----- programs -------------------------------------------------------------------

const READ_PROGRAMS = new Set([
  "cat",
  "head",
  "tail",
  "ls",
  "stat",
  "wc",
  "grep",
  "egrep",
  "fgrep",
  "rg",
  "fd",
  "find",
  "du",
  "diff",
  "cmp",
  "md5",
  "shasum",
  "sha256sum",
  "file",
  "jq",
  "tree",
  "realpath",
  "readlink",
  "basename",
  "dirname",
  "echo",
  "printf",
  "true",
  "false",
  "test",
  "[",
  "pwd",
  "which",
  "type",
  "cd",
  "pushd",
  "popd",
  "git",
]);

/** Flags that make a read program write, delete or run something. */
const BAD_FLAGS: Record<string, RegExp> = {
  find: /^-(delete|exec|execdir|ok|okdir|fprint|fprint0|fprintf|fls)$/,
  fd: /^(-x|-X|--exec|--exec-batch)(=.*)?$/,
  rg: /^--pre(=.*)?$/,
  file: /^(-C|--compile)$/,
  tree: /^-o.*$/,
};

const GIT_READ = new Set([
  "log",
  "show",
  "status",
  "diff",
  "blame",
  "rev-parse",
  "ls-files",
  "grep",
  "shortlog",
  "describe",
  "cat-file",
  "branch",
  "worktree",
  "remote",
  "config",
]);
const BRANCH_LIST_FLAGS =
  /^(-a|-r|-v|-vv|-l|--all|--remotes|--verbose|--list|--show-current|--no-color|--color(=.*)?)$/;

/** A git segment that only reads: subcommand and flags. `args` excludes "git". */
function gitReads(args: string[]): boolean {
  let i = 0;
  while (i < args.length) {
    const a = args[i] as string;
    if (a === "-C") i += 2;
    else if (a === "--no-pager" || a === "-P") i += 1;
    else break;
  }
  const sub = args[i];
  const rest = args.slice(i + 1);
  if (!sub || !GIT_READ.has(sub)) return false;
  if (
    rest.some(
      (a) =>
        /^--output(=.*)?$/.test(a) ||
        a === "--ext-diff" ||
        a === "-O" ||
        a.startsWith("--open-files-in-pager"),
    )
  )
    return false;
  switch (sub) {
    case "branch":
      return rest.every((a) => BRANCH_LIST_FLAGS.test(a));
    case "worktree":
      return rest[0] === "list" && rest.slice(1).every((a) => a === "--porcelain" || a === "-v");
    case "remote":
      return rest.every((a) => a === "-v" || a === "--verbose");
    case "config":
      return (
        rest.length > 0 &&
        ["--get", "--get-all", "--list", "-l", "--get-regexp"].includes(rest[0] as string)
      );
    default:
      return true;
  }
}

/** Leading VAR=value words are not the program. */
const programIndex = (seg: string[]) => {
  let i = 0;
  while (i < seg.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(seg[i] as string)) i++;
  return i;
};

export function readsOnly(seg: string[]): boolean {
  const i = programIndex(seg);
  const prog = seg[i];
  if (prog === undefined) return seg.length === 0;
  if (i > 0) return false;
  const name = basename(prog);
  if (!READ_PROGRAMS.has(name)) return false;
  const args = seg.slice(i + 1).filter((a) => !/^[<>]/.test(a));
  if (name === "git") return gitReads(args);
  const bad = BAD_FLAGS[name];
  return !bad || !args.some((a) => bad.test(a));
}

/** Programs that run code they are given, or another program. */
const RUNNERS =
  /^(python[0-9.]*|pythonw|node|nodejs|bun|bunx|deno|npx|npm|pnpm|yarn|uv|uvx|perl|ruby|irb|php|osascript|sh|bash|zsh|dash|ksh|fish|csh|tcsh|eval|source|\.|exec|xargs|env|command|builtin|nohup|timeout|time|nice|sudo|doas|awk|gawk|nawk|mawk|lua|Rscript|swift|tclsh|expect|java|go|cargo|make|parallel|watch|script|sqlite3|vim|vi|nvim|emacs|ed|ex)$/;

/** The segment runs code or another program the hook cannot see into. */
export function opaque(seg: string[]): boolean {
  const prog = seg[programIndex(seg)];
  if (prog === undefined) return false;
  const name = basename(prog);
  if (RUNNERS.test(name)) return true;
  if (prog.includes("/") && !READ_PROGRAMS.has(name)) return true; // ./script, /path/tool
  if (name === "find" && seg.some((a) => /^-(exec|execdir|ok|okdir)$/.test(a))) return true;
  if (
    (name === "fd" || name === "rg") &&
    seg.some((a) => /^(-x|-X|--exec|--exec-batch|--pre)(=.*)?$/.test(a))
  )
    return true;
  if (name === "git" && seg.some((a) => a === "-c" || a.startsWith("--exec-path"))) return true;
  return false;
}

/** Text that names a zone; checked in a command that runs code. */
export function markers(conf: Conf): string[] {
  const m = [
    ".claude",
    ".codex",
    ".gemini",
    "claude.md",
    "agents.md",
    ".mcp.json",
    ".bb/agents",
    ".bb/plugins",
  ];
  if (conf.repo) m.push(fold(basename(conf.repo)));
  const a = fold(basename(conf.agentsRoot));
  if (a && a !== "agents") m.push(a);
  return [...new Set(m)];
}

/** Decoders that build a path the text does not show. */
const DECODERS =
  /b64decode|base64\s+(-d|-D|--decode)|atob\(|chr\(|fromcharcode|fromhex|unhexlify|\[::-1\]|codecs\.decode|rot13|rot_13|xxd\s+-r|\.reverse\(\)|\\x[0-9a-f]{2}|\\u00[0-9a-f]{2}|\\[0-7]{3}/i;

// ----- the decision ----------------------------------------------------------------

/** A Gmail send through the gws CLI (the plugin's own probes read Gmail through it). */
const GWS_SEND =
  /(^|[;&|(`\s])gws\s+gmail\b[^;&|\n]*(\+send|\+reply|\+reply-all|\+forward|\bsend\b)/;

const BB_PLUGIN = /(^|[;&|(`\s]|\$\()\s*([^\s;&|]*\/)?bb\s+plugins?(\s|$)/;

/** What a Bash command touches (null: nothing the hook guards). */
export function bashTarget(
  raw: string,
  cwd: string,
  conf: Conf,
  unsandboxed: boolean,
  env: Record<string, string | undefined> = {},
): Target | null {
  if (BB_PLUGIN.test(raw)) return { kind: "zone", what: "bb plugin commands" };
  const cmd = expandVars(raw, conf.home, env);
  const segs = segments(cmd);
  const gluedSegs = segments(glued(cmd));
  // Bases: the cwd, then every cd / pushd / git -C target in order.
  const bases = [cwd];
  for (const seg of [...segs, ...gluedSegs]) {
    const i = programIndex(seg);
    const prog = seg[i] ? basename(seg[i] as string) : "";
    const targets: string[] = [];
    if ((prog === "cd" || prog === "pushd") && seg[i + 1]) targets.push(seg[i + 1] as string);
    if (prog === "git")
      for (let k = 0; k + 1 < seg.length; k++)
        if (seg[k] === "-C") targets.push(seg[k + 1] as string);
    for (const t of targets)
      for (const b of [...bases]) if (bases.length < 64) bases.push(canon(t, b, conf.home));
  }
  const holdsHit = (word: string): string | null => {
    for (const cand of candidates(word))
      for (const b of bases) if (holdsZone(canon(cand, b, conf.home), conf)) return cand;
    return null;
  };
  const zoneHit = (word: string): string | null => {
    for (const cand of candidates(word))
      for (const b of bases) {
        const z = zoneOf(canon(cand, b, conf.home), conf);
        if (z) return `${z} (${cand})`;
      }
    return null;
  };
  let hit: string | null = null;
  for (const seg of [...segs, ...gluedSegs]) {
    const reads = readsOnly(seg);
    for (let k = 0; k < seg.length; k++) {
      const word = seg[k] as string;
      // A redirection into a zone: denied whatever the program.
      if (/^[0-9&]*[<>]/.test(word) && /[>]/.test(word) && seg[k + 1]) {
        const z = zoneHit(seg[k + 1] as string);
        if (z) return { kind: "zone", what: `a redirection into ${z}` };
      }
      hit ??= zoneHit(word);
      // A program that writes, given a folder that holds a zone (rm -rf ~/code, tar -C ~).
      if (!reads && k > programIndex(seg)) {
        const h = holdsHit(word);
        if (h) return { kind: "zone", what: `a folder that holds a protected one (${h})` };
      }
    }
  }
  if (hit && ![...segs, ...gluedSegs].every(readsOnly)) return { kind: "zone", what: hit };
  // Code the hook cannot read, or a word it cannot expand: scan the text for zones.
  const runs = segs.some(opaque) || /\$[A-Za-z_{(]|`/.test(cmd);
  if (runs) {
    // Workers' own places under ~/.bb/plugins/environment-*/host-data are not a zone.
    const text = fold(glued(cmd)).replace(
      /\.bb\/plugins\/environment-[^/\s]*\/host-data\//g,
      "<own place>/",
    );
    const mark = markers(conf).find((m) => text.includes(m));
    if (mark) return { kind: "zone", what: `code that names «${mark}»` };
    if (DECODERS.test(cmd)) return { kind: "zone", what: "code that decodes a path" };
    if (unsandboxed && segs.some(opaque))
      return { kind: "unsandboxed", what: "a script or inline code outside the sandbox" };
  }
  if (GWS_SEND.test(cmd)) return { kind: "send", what: "gws gmail send" };
  return null;
}

// Exact MCP lists for routine lineage (ported from bea051f's routine gate).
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
/** Any other server's tool that sends something out. */
const SENDS =
  /(^|[_-])(send|post|reply|forward|tweet|retweet|quote|publish|broadcast|share|invite|schedule_message)([_-]|$)/i;

/** An MCP tool routine lineage may not call (null: allowed). */
export function mcpSend(tool: string): string | null {
  const m = /^mcp__(.+?)__(.+)$/.exec(tool);
  if (!m) return null;
  const server = (m[1] as string).toLowerCase();
  const name = m[2] as string;
  const list = server.includes("telegram")
    ? TELEGRAM_TOOLS
    : server.includes("whatsapp")
      ? WHATSAPP_TOOLS
      : server.includes("gmail")
        ? GMAIL_TOOLS
        : null;
  if (list) return list.has(name) ? null : tool;
  if (server.includes("notion") || /draft/i.test(name)) return null;
  return SENDS.test(name) ? tool : null;
}

export function target(input: HookInput, conf: Conf): Target | null {
  const tool = input.tool_name ?? "";
  const ti = input.tool_input ?? {};
  const cwd = input.cwd || process.cwd();
  switch (tool) {
    case "Edit":
    case "Write":
    case "MultiEdit":
    case "NotebookEdit": {
      const f = String(ti.file_path ?? ti.notebook_path ?? "");
      if (!f) return null;
      const z = zoneOf(canon(f, cwd, conf.home), conf);
      return z ? { kind: "zone", what: `${z} (${f})` } : null;
    }
    case "Bash":
      return bashTarget(
        String(ti.command ?? ""),
        cwd,
        conf,
        ti.dangerouslyDisableSandbox === true,
        process.env,
      );
    default: {
      const s = mcpSend(tool);
      return s ? { kind: "send", what: s } : null;
    }
  }
}

/** The deny reason for this thread, or null to allow. */
export function verdict(
  t: Target,
  who: Who | null,
  env: { projectId: string },
  conf: Conf,
): string | null {
  if (!who) return "the plugin could not tell whose thread this is, so a guarded step is denied";
  if (t.kind === "send")
    return who.routineOrigin
      ? `a routine run (or work it started) never sends (${t.what}); save a draft and put it in the result`
      : null;
  if (who.routineOrigin)
    return `routine work never changes the plugin or agent configuration (${t.what})`;
  if (who.pluginTeam) return null;
  if (!who.agent) {
    // The owner's own threads: the plugin's project may change it; scripts are theirs.
    if (t.kind === "unsandboxed") return null;
    if (conf.project && env.projectId === conf.project) return null;
  }
  return t.kind === "unsandboxed"
    ? `${t.what}: run it inside the sandbox`
    : `plugin-team work only (${who.agent ?? "no agent"}: ${t.what})`;
}

// ----- main --------------------------------------------------------------------------

function readConf(path: string, home: string): Conf {
  const v: Record<string, string> = {};
  if (existsSync(path))
    for (const line of readFileSync(path, "utf8").split("\n")) {
      const m = /^\s*([A-Z_]+)=["']?(.*?)["']?\s*$/.exec(line);
      if (m) v[m[1] as string] = (m[2] as string).replace(/\$\{HOME\}|\$HOME/g, home);
    }
  const repo = process.env.PROTECT_REPO ?? v.PROTECT_REPO ?? "";
  let worktrees: string[] = [];
  if (repo && existsSync(repo)) {
    const r = spawnSync("git", ["-C", repo, "worktree", "list", "--porcelain"], {
      encoding: "utf8",
    });
    worktrees = (r.stdout ?? "")
      .split("\n")
      .filter((l) => l.startsWith("worktree "))
      .map((l) => l.slice(9))
      .filter((p) => p !== repo);
  }
  return {
    home,
    repo,
    project: process.env.PROTECT_PROJECT ?? v.PROTECT_PROJECT ?? "",
    agentsRoot:
      process.env.PROTECT_AGENTS_ROOT ?? v.PROTECT_AGENTS_ROOT ?? join(home, ".bb", "agents"),
    worktrees,
  };
}

function lookup(thread: string): Who | null {
  const test = process.env.PROTECT_WHO;
  const r = test
    ? spawnSync("/bin/sh", ["-c", test], { encoding: "utf8" })
    : spawnSync(process.env.BB_CLI || "bb", ["agents", "thread-agent", thread, "--json"], {
        encoding: "utf8",
        timeout: 20_000,
      });
  try {
    const j = JSON.parse(r.stdout ?? "") as Partial<Who>;
    if (!("agent" in j)) return null;
    return {
      agent: j.agent ?? null,
      pluginTeam: j.pluginTeam === true,
      routineOrigin: j.routineOrigin === true,
    };
  } catch {
    return null;
  }
}

if (import.meta.main) {
  const thread = process.env.BB_THREAD_ID ?? "";
  if (!thread) process.exit(0);
  const home = process.env.HOME || homedir();
  let input: HookInput = {};
  try {
    input = JSON.parse(readFileSync(0, "utf8")) as HookInput;
  } catch {
    console.error("Denied by protect-plugin: unreadable hook input.");
    process.exit(2);
  }
  const conf = readConf(
    process.env.PROTECT_CONF ?? join(home, ".claude", "hooks", "protect-plugin.conf"),
    home,
  );
  const t = target(input, conf);
  if (!t) process.exit(0);
  const why = verdict(t, lookup(thread), { projectId: process.env.BB_PROJECT_ID ?? "" }, conf);
  if (!why) process.exit(0);
  console.error(
    `Denied by protect-plugin: ${why}. Do not change the Agents plugin, the agents' configuration, .claude/, CLAUDE.md, AGENTS.md or .mcp.json, and do not send from routine work; put what should change in your result as a note for the user or Lead.`,
  );
  process.exit(2);
}
