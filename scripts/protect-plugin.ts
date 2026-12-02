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
//    Fail closed on what the hook cannot read: a write target or a writing program's
//    argument with $(…), `…`, <(…) or an unknown $VAR, a glob that could match a zone
//    or an ancestor of one, and any folder that holds a zone (/, ~, ~/code …).
// 2. Outside the sandbox (dangerouslyDisableSandbox), an agent's worker may not run
//    scripts or inline code: inside it the OS sandbox is the backstop for paths no
//    hook can see (a script file, a computed path). AGT-231 (owner 02.12): unless
//    the user approved outside actions for that work (thread-agent userApproved):
//    then it runs outside the sandbox as they asked. Zones and sends stay guarded.
// 3. Routine lineage (a routine run, or work it started) has the rights of the same
//    agent's work on the user's direct request (owner 02.12: a routine does all that
//    the agent does when asked; static limits on scheduled runs are a bug). Only two
//    things stay denied there: a message to another person (Telegram, WhatsApp and
//    Gmail outside their exact read/draft lists; send/post/reply/forward/share/invite/
//    publish/comment tools; mail, osascript, gh writes, package publish) and a delete
//    of the owner's data through a tool (delete/trash/remove/clear/purge). Browser,
//    1Password fill, clicks, forms, curl, scripts: as on a direct request.
// Who may: plugin-team agents (setting pluginTeam) unless the work is routine lineage;
// a plugin-team routine whose bound folders (routineFolders) hold the repository may
// change the repository and its worktrees (never agent configuration, never send);
// owner 02.12: there it does team work (commits, its tooling, bb plugin reload
// agents) and is not held to one plain command; a truly read-only command and a
// sed/grep pattern are never blocked or read as a path, for anyone;
// the owner's threads with no agent in the plugin's own project. Whose thread it is
// comes from `bb agents thread-agent` on every call. P0 (02.12): while another worker
// reloads the plugin that call fails for a while; the hook then asks again, and if it
// still has no answer it uses the last answer it had for this very thread (at most
// 24 h old) with no user approval in it. No answer ever for this thread = deny.
// It only allows (exit 0) or denies (exit 2 with a reason); it never asks. AGT-211:
// a routine run's read of a message source (sqlite3 -readonly on an archive of the
// setting telegramArchives, gws Gmail reads, exact Telegram/Gmail/WhatsApp read
// tools) is also approved outright on stdout, since a routine cannot answer a prompt.
// Production reads fixed values only: protect-plugin.conf next to this file and the
// bb path from it; no environment variable overrides them (tests call decide()).

import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, normalize, resolve } from "node:path";

export type Who = {
  agent: string | null;
  pluginTeam: boolean;
  routineOrigin: boolean;
  /** Canonical folders bound to a routine's agent ([] when none or not routine lineage). */
  routineFolders?: string[];
  /**
   * AGT-211: the Telegram archives routine lineage may read with sqlite3 -readonly
   * (the setting telegramArchives, ~ expanded; * matches part of a folder name).
   */
  readArchives?: string[];
  /**
   * AGT-231 (owner 02.12): the user approved outside actions for this work
   * (in the agent's chat, or their words quoted by another agent): it may run
   * commands outside the sandbox. Never for routine lineage.
   */
  userApproved?: boolean;
  /** AGT-268: the bans the user's approval covers. */
  grants?: ("people" | "publish" | "destroy")[];
  /** A remembered answer (the live lookup failed), not a confirmed one. */
  recalled?: boolean;
};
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
/**
 * What a call touches: a protected zone, a step outside the sandbox, or a send.
 * `zone` names which zone a plain path hit is in; a hit the hook cannot place
 * (a folder that holds a zone, a glob, a computed word, a decoder) has none.
 */
export type Zone = "repo" | "agents" | "plugins" | "config";
export type Target = {
  kind: "zone" | "unsandboxed" | "send" | "strict" | "read";
  /** AGT-211, kind "read": the archive a sqlite3 read opens (absolute, ~ expanded). */
  db?: string;
  /** AGT-211, kind "read" from Bash: the ordinary checks, for every caller but routine lineage. */
  ordinary?: Target[];
  /** A strict-form refusal near bb or a guarded place (non-team workers are held to it then). */
  sensitive?: boolean;
  /**
   * Owner 02.12 07:51: a strict-form refusal a plugin-team routine bound to the
   * repository may pass: every folder the command works in is the repository or
   * a worktree, and its structure is plain commands joined by |, && or ||.
   */
  teamOk?: boolean;
  what: string;
  zone?: Zone;
  /**
   * A step of code work a plugin-team routine bound to the repository may take
   * (bb, git fetch, hook-firing git, the repository's own bun tooling), set only
   * when every folder the command works in is the repository or a worktree.
   */
  routineCode?: boolean;
  /** A zone a shell command names: only bashTamper's own targets ("tamper: …") deny. */
  bash?: boolean;
};

// ----- paths ---------------------------------------------------------------------

const fold = (p: string) => p.normalize("NFC").toLowerCase();

/** Expand ~ and $HOME, resolve against base, follow symlinks of the nearest existing ancestor. */
export function canon(p: string, base: string, home: string): string {
  let s = p;
  if (s === "~" || s.startsWith("~/")) s = home + s.slice(1);
  else if (/^~[A-Za-z0-9._-]+(\/|$)/.test(s)) s = join(dirname(home), s.slice(1)); // ~user/…
  s = s.replace(/\$\{HOME\}|\$HOME(?![A-Za-z0-9_])/g, home);
  return fold(walk(isAbsolute(s) ? s : `${base}/${s}`, 0));
}

/**
 * A path resolved the way the kernel does: one component at a time, a symlink
 * followed before a `..` after it applies (l/../x is the link target's parent),
 * a dangling symlink followed to where it would create; only the part that does
 * not exist yet is normalised as text.
 */
function walk(p: string, depth: number): string {
  let cur = "/";
  let exists = true;
  for (const part of p.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      cur = dirname(cur);
      continue;
    }
    const next = join(cur, part);
    if (exists) {
      try {
        cur = realpathSync.native(next);
        continue;
      } catch {
        try {
          const t = readlinkSync(next); // a dangling link: writes go to its target
          if (depth < 16) {
            cur = walk(isAbsolute(t) ? t : `${cur}/${t}`, depth + 1);
            continue;
          }
        } catch {}
        exists = false;
      }
    }
    cur = next;
  }
  return cur;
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

/** The path holds a zone: any ancestor of one, however short (/, /Users, ~, ~/code). */
export function holdsZone(p: string, conf: Conf): boolean {
  const { repos, agents, plugins } = roots(conf);
  return [...repos, agents, plugins].some((root) => under(root, p) && root !== p);
}

const ZONE_KIND: Record<string, Zone> = {
  "agent configuration": "config",
  "the Agents plugin repository": "repo",
  "the agents folder": "agents",
  "BB plugins": "plugins",
};

export function zoneOf(p: string, conf: Conf): string | null {
  if (p.split("/").some((seg) => CONFIG_NAMES.has(seg))) return "agent configuration";
  // Security's re-check of bcd31d31: the hook's own records (thread memory, grant records).
  for (const d of [".bb/protect-plugin-who", ".bb/agents-work"]) {
    // Security's re-check of 115229b0 (high): one letter case for both sides.
    const r = join(conf.home, d).toLowerCase();
    const q = p.toLowerCase();
    if (under(q, r) || q === r) return `the protect hook's records (${p})`;
  }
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

/**
 * Marks the place of a word the hook cannot read: $(…), `…`, <(…), >(…) or a $VAR
 * the command does not set. Such a word is unknown until the shell runs.
 */
export const DYN = "\u0001";

const ANSI: Record<string, string> = { n: "\n", t: "\t", r: "\r", a: "\x07", b: "\b", e: "\x1b" };

/** Index after the `)` that closes the `(` before `i`, quotes and nesting counted. */
function closeParen(cmd: string, i: number): number {
  let depth = 1;
  let q: string | null = null;
  for (let j = i; j < cmd.length; j++) {
    const c = cmd[j];
    if (q) {
      if (c === q) q = null;
      else if (c === "\\" && q === '"') j++;
      continue;
    }
    if (c === "'" || c === '"') q = c;
    else if (c === "\\") j++;
    else if (c === "(") depth++;
    else if (c === ")" && --depth === 0) return j + 1;
  }
  return cmd.length;
}

/**
 * Segments of a command (split at operators), each a list of words with quotes
 * removed. Command and process substitutions become segments of their own and
 * leave DYN in the word that holds them; heredoc bodies are data, except the
 * substitutions an unquoted one runs.
 */
export function lex(cmd: string, codeBodies = false): string[][] {
  const segs: string[][] = [];
  scan(cmd, 0, null, segs, codeBodies);
  return segs;
}

/** The $(…) and `…` inside text that is otherwise data (a heredoc body, ${…}, $((…))). */
function subs(text: string, segs: string[][], code: boolean) {
  for (let k = 0; k < text.length; k++) {
    if (text[k] === "\\") k++;
    else if (text[k] === "$" && text[k + 1] === "(") k = scan(text, k + 2, ")", segs, code) - 1;
    else if (text[k] === "`") k = scan(text, k + 1, "`", segs, code) - 1;
  }
}

/** Index of the } that closes the ${ before i. */
function closeBrace(cmd: string, i: number): number {
  let depth = 1;
  for (let j = i; j < cmd.length; j++) {
    if (cmd[j] === "\\") j++;
    else if (cmd[j] === "{") depth++;
    else if (cmd[j] === "}" && --depth === 0) return j;
  }
  return cmd.length - 1;
}

/** segments() without the DYN marks (the lexer as tests and callers read it). */
export function segments(cmd: string): string[][] {
  return lex(cmd).map((s) => s.map((w) => w.replaceAll(DYN, "")));
}

function scan(
  cmd: string,
  start: number,
  stop: ")" | "`" | null,
  segs: string[][],
  code: boolean,
): number {
  let words: string[] = [];
  let w = "";
  let has = false;
  let q: "'" | '"' | null = null;
  let depth = 0;
  const heredocs: { delim: string; quoted: boolean; strip: boolean }[] = [];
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
  /** $… at i (unquoted or in double quotes): returns the index of its last char. */
  const dollar = (i: number): number => {
    const n = cmd[i + 1] ?? "";
    if (n === "(" && cmd[i + 2] === "(") {
      const end = closeParen(cmd, i + 3);
      if (cmd[end] === ")") {
        // $((…)): arithmetic, a number; a $(…) inside it still runs.
        subs(cmd.slice(i + 3, end - 1), segs, code);
        w += "0";
        has = true;
        return end;
      }
      // $( (…) …): a command substitution that starts with a subshell.
    }
    if (n === "(") {
      const end = scan(cmd, i + 2, ")", segs, code);
      w += DYN;
      has = true;
      return end - 1;
    }
    if (n === "{") {
      const end = closeBrace(cmd, i + 2);
      subs(cmd.slice(i + 2, end), segs, code); // ${X:-$(…)} runs it
      w += DYN;
      has = true;
      return end;
    }
    if (/[A-Za-z_]/.test(n)) {
      let j = i + 1;
      while (j < cmd.length && /[A-Za-z0-9_]/.test(cmd[j] as string)) j++;
      w += DYN;
      has = true;
      return j - 1;
    }
    if (/[0-9@*]/.test(n)) {
      w += DYN;
      has = true;
      return i + 1;
    }
    if (/[$?!#-]/.test(n)) {
      w += "0"; // pid, status, count: digits
      has = true;
      return i + 1;
    }
    w += "$";
    has = true;
    return i;
  };
  const backtick = (i: number): number => {
    const end = scan(cmd, i + 1, "`", segs, code);
    w += DYN;
    has = true;
    return end - 1;
  };
  /** Skips heredoc bodies after the newline at i; returns the index of the last body char. */
  const bodies = (i: number): number => {
    let j = i;
    for (const h of heredocs) {
      for (;;) {
        if (j >= cmd.length - 1) return cmd.length;
        const lineStart = j + 1;
        let lineEnd = cmd.indexOf("\n", lineStart);
        if (lineEnd < 0) lineEnd = cmd.length;
        const line = cmd.slice(lineStart, lineEnd);
        j = lineEnd;
        if ((h.strip ? line.replace(/^\t+/, "") : line) === h.delim) break;
        if (!h.quoted) subs(line, segs, code); // an unquoted body still runs $(…) and `…`
      }
    }
    heredocs.length = 0;
    return j;
  };
  let i = start;
  for (; i < cmd.length; i++) {
    const ch = cmd[i] as string;
    if (q === "'") {
      if (ch === "'") q = null;
      else w += ch;
      continue;
    }
    if (q === '"') {
      if (ch === '"') q = null;
      else if (ch === "\\" && i + 1 < cmd.length) w += cmd[++i];
      else if (ch === "$") i = dollar(i);
      else if (ch === "`") i = backtick(i);
      else w += ch;
      continue;
    }
    if (stop === "`" && ch === "`") {
      endSeg();
      return i + 1;
    }
    if (stop === ")" && ch === ")" && depth === 0) {
      endSeg();
      return i + 1;
    }
    if (ch === "$" && cmd[i + 1] === "'") {
      // ANSI-C quoting: $'…' with \xHH, \NNN, \uHHHH and the usual escapes decoded.
      let j = i + 2;
      while (j < cmd.length && cmd[j] !== "'") {
        if (cmd[j] === "\\" && j + 1 < cmd.length) {
          const rest = cmd.slice(j + 1);
          const m = /^(x[0-9a-fA-F]{1,2}|u[0-9a-fA-F]{1,4}|[0-7]{1,3}|.)/s.exec(rest)?.[1] ?? "";
          if (m[0] === "x" || m[0] === "u")
            w += String.fromCharCode(Number.parseInt(m.slice(1), 16));
          else if (/^[0-7]/.test(m)) w += String.fromCharCode(Number.parseInt(m, 8));
          else w += ANSI[m] ?? m;
          j += 1 + m.length;
        } else w += cmd[j++];
      }
      i = j;
      has = true;
      continue;
    }
    if (ch === "$" && cmd[i + 1] === '"') continue;
    if (ch === "$") {
      i = dollar(i);
      continue;
    }
    if (ch === "`") {
      i = backtick(i);
      continue;
    }
    if (ch === "'" || ch === '"') {
      q = ch;
      has = true;
      continue;
    }
    if (ch === "\\" && i + 1 < cmd.length) {
      if (cmd[i + 1] === "\n")
        i++; // a line continuation
      else {
        w += cmd[++i];
        has = true;
      }
      continue;
    }
    if (ch === "\n") {
      endSeg();
      // A body is data, unless the caller asks for it as code (a shell may read it).
      if (heredocs.length) {
        if (code) heredocs.length = 0;
        else i = bodies(i);
      }
      continue;
    }
    if (/\s/.test(ch)) {
      endWord();
      continue;
    }
    if ((ch === "<" || ch === ">") && cmd[i + 1] === "(") {
      // Process substitution: its own segment, an unknown word here.
      const end = scan(cmd, i + 2, ")", segs, code);
      w += DYN;
      has = true;
      i = end - 1;
      continue;
    }
    const two = cmd.slice(i, i + 2);
    if (two === "&&" || two === "||") {
      endSeg();
      i++;
      continue;
    }
    if (ch === "(") {
      depth++;
      endSeg();
      continue;
    }
    if (ch === ")") {
      if (depth > 0) depth--;
      endSeg();
      continue;
    }
    if (ch === ";" || ch === "&" || ch === "|") {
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
      if (op === "<<" || op === "<<-") {
        const m = /^[ \t]*((?:'[^'\n]*'|"[^"\n]*"|\\?[^\s;&|<>()'"])+)/.exec(cmd.slice(i + 1));
        if (m?.[1]) {
          const raw = m[1];
          const delim = raw.replace(/['"\\]/g, "");
          heredocs.push({ delim, quoted: raw !== delim, strip: op === "<<-" });
          words.push(delim);
          i += (m[0] as string).length;
        }
      }
      continue;
    }
    const seq = ch === "{" ? /^\{[^{}\s,]*\.\.[^{}\s,]*\}/.exec(cmd.slice(i)) : null;
    if (seq) {
      // {a..z}: a sequence the hook does not expand.
      w += DYN + seq[0];
      has = true;
      i += seq[0].length - 1;
      continue;
    }
    w += ch;
    has = true;
  }
  endSeg();
  return i;
}

/** {a,b} alternatives expanded (at most 32 results). */
function braces(word: string): string[] {
  const m = /^(.*?)\{([^{}]*,[^{}]*)\}(.*)$/.exec(word);
  if (!m) return [word];
  const out: string[] = [];
  for (const alt of (m[2] as string).split(","))
    for (const x of braces(`${m[1]}${alt}${m[3]}`)) if (out.length < 32) out.push(x);
  return out;
}

/** Path candidates in a word: itself, the parts around `=`, `:` and `,`, and a glued short flag's tail. */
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
  if (m?.[1] && m[1] !== "/") out.add(m[1]); // cut -d/, awk -F/: a delimiter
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
  loop: Record<string, string> = {},
): string {
  const vars = new Map<string, string>([["HOME", home]]);
  // PWD and OLDPWD are the hook's own, stale after a cd in the command.
  for (const [k, v] of Object.entries(env))
    if (v !== undefined && !["HOME", "PWD", "OLDPWD"].includes(k)) vars.set(k, v);
  for (const [k, v] of Object.entries(loop)) vars.set(k, v);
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
  "df",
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
  "tag",
  "rev-list",
  "for-each-ref",
  "ls-tree",
  "merge-base",
  "name-rev",
  "show-ref",
]);
/** `git tag` that only lists: these flags, and a pattern only after -l/--list. */
const TAG_LIST_FLAGS =
  /^(-l|--list|-n[0-9]*|--sort=.*|--contains(=.*)?|--no-contains(=.*)?|--points-at(=.*)?|--merged(=.*)?|--no-merged(=.*)?|--format=.*|--column(=.*)?|--no-column|-i|--ignore-case)$/;
const BRANCH_LIST_FLAGS =
  /^(-a|-r|-v|-vv|-l|--all|--remotes|--verbose|--list|--show-current|--no-color|--color(=.*)?)$/;

/** Flags that keep a `git config` read a read (no other file, no other scope). */
const CONFIG_READ_MORE = /^(--show-origin|--show-scope|--local|--worktree|-z|--null|--name-only)$/;

/**
 * Security 0.4.2 re-check (high): `git config` that only reads. git 2.56 writes
 * `git config <key> <value> --list|--get` (core.fsmonitor, core.sshCommand then
 * run code), so the read flag comes first, as in `gitReads`: --get… takes at
 * most one name, --list none; no --file/-f/--blob, --global or --system.
 * `rest` is what follows `config`.
 */
export function gitConfigReads(rest: string[]): boolean {
  const [mode = "", ...more] = rest;
  const names = /^(--list|-l)$/.test(mode) ? 0 : /^--get(-all|-regexp)?$/.test(mode) ? 1 : -1;
  if (names < 0) return false;
  let n = 0;
  for (const a of more) {
    if (a.startsWith("-")) {
      if (!CONFIG_READ_MORE.test(a)) return false;
    } else if (++n > names) return false;
  }
  return true;
}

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
    case "tag": {
      const list = rest.includes("-l") || rest.includes("--list");
      return rest.every((a) => TAG_LIST_FLAGS.test(a) || (list && !a.startsWith("-")));
    }
    case "config":
      return gitConfigReads(rest);
    default:
      return true;
  }
}

/** Shell keywords that come before a program (do rm x, then cat y, ! test). */
const KEYWORDS = new Set(["do", "then", "else", "elif", "if", "while", "until", "!", "{"]);

/** Leading keywords and VAR=value words are not the program. */
const programIndex = (seg: string[]) => {
  let i = 0;
  while (
    i < seg.length &&
    (KEYWORDS.has(seg[i] as string) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(seg[i] as string))
  )
    i++;
  return i;
};

/** Security 0.4.1 (medium): variables that change what later commands run. */
const RISKY_VAR =
  /^(PATH|HOME|CDPATH|IFS|BASH_ENV|ENV|ZDOTDIR|SHELLOPTS|PS4|PAGER|RIPGREP_CONFIG_PATH|XDG_[A-Z0-9_]*|GIT_[A-Z0-9_]*|LD_[A-Z0-9_]*|DYLD_[A-Z0-9_]*|NODE[A-Z0-9_]*|BUN[A-Z0-9_]*|PYTHON[A-Z0-9_]*|PERL[A-Z0-9_]*|EDITOR|VISUAL|GIT_EDITOR|SHELL|LESSOPEN|LESSCLOSE|LESS|MANPAGER|GNUPGHOME|SSH_ASKPASS|SUDO_ASKPASS|BB_[A-Z0-9_]*|GH_[A-Z0-9_]*)$/;

export function readsOnly(seg: string[]): boolean {
  const i = programIndex(seg);
  const prog = seg[i];
  // NAME=value alone runs nothing (G="git -C <repo>"; $G log): the expanded
  // command that uses it is judged as its own segment. But a variable the
  // shell or git reads on its own (HOME → ~/.gitconfig with core.fsmonitor,
  // PATH → a fake git, GIT_*) changes what the next "read" runs: not a read.
  if (prog === undefined)
    return seg.every(
      (w) =>
        KEYWORDS.has(w) ||
        (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w) && !RISKY_VAR.test(w.slice(0, w.indexOf("=")))),
    );
  if (seg.slice(0, i).some((w) => !KEYWORDS.has(w))) return false; // GIT_DIR=… git log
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
  // Security re-check of a4462f06 (high): -ccore.fsmonitor=…, --config-env=… too.
  if (name === "git" && seg.some((a) => /^(-c|--config|--exec-path)/.test(a))) return true;
  return false;
}

/** Text that names a zone; checked in a command that runs code. */
/** Guarded places named the same on every machine. */
const STATIC_MARKERS = [
  ".claude",
  ".codex",
  ".gemini",
  "claude.md",
  "agents.md",
  ".mcp.json",
  ".bb/agents",
  ".bb/plugins",
  // Security's re-check of bcd31d31: the hook's own records are zones too.
  ".bb/protect-plugin-who",
  ".bb/agents-work",
];

export function markers(conf: Conf): string[] {
  const m = [...STATIC_MARKERS];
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

/** Flags whose value is text, not a path: a computed value there is fine. */
const TEXT_FLAG = /^(-m|--message|--body|--title|--notes|--subject|--description|--comment)$/;
const TEXT_FLAG_EQ = /^--(message|body|title|notes|subject|description|comment)=/;

/** Programs where a lone / is a delimiter, not the root folder (tr / _). */
const DELIM_PROGRAMS = new Set(["tr", "cut", "sed", "paste", "column", "join", "sort", "printf"]);

// ----- globs ------------------------------------------------------------------------

const GLOB = /[*?]|\[[^\]]+\]/;

/** One path segment's glob as a regular expression (folded, whole segment). */
function globRe(pattern: string): RegExp {
  let re = "";
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i] as string;
    if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else if (c === "[") {
      const end = pattern.indexOf("]", i + 2);
      if (end < 0) re += "\\[";
      else {
        let body = pattern.slice(i + 1, end).replace(/\\/g, "\\\\");
        if (body[0] === "!") body = `^${body.slice(1)}`;
        re += `[${body}]`;
        i = end;
      }
    } else re += c.replace(/[.+^${}()|\\/]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

const segMatch = (pattern: string, name: string) =>
  GLOB.test(pattern) ? globRe(pattern).test(name) : pattern === name;

/**
 * Walks a glob on disk and calls hit() on each match; true when hit() says so,
 * or when there are more than 256 matches (too many to check: fail closed).
 */
function walkGlob(
  dir: string,
  rest: string[],
  hit: (p: string) => boolean,
  seen: { n: number },
): boolean {
  const [seg, ...more] = rest;
  if (seg === undefined) return ++seen.n > 256 || hit(dir);
  if (!GLOB.test(seg)) return walkGlob(join(dir, seg), more, hit, seen);
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {
    return false;
  }
  for (const n of names)
    if (segMatch(seg, fold(n)) && walkGlob(join(dir, n), more, hit, seen)) return true;
  return seen.n > 256;
}

/**
 * A glob word that could match a zone or a folder that holds one: its literal
 * folder is in a zone; its pattern could name a zone root's path from there, or
 * agent configuration (CLAUDE.m*, .mcp.jso?); or it matches one on disk now.
 * A glob only inside one zone (lib/*.ts in the repository) carries that zone.
 */
function globHit(word: string, bases: string[], conf: Conf): Target | null {
  const { repos, agents, plugins } = roots(conf);
  const zoneRoots = [...repos, agents, plugins];
  for (const w of braces(word)) {
    if (!GLOB.test(w)) continue;
    const parts = w.split("/");
    const g = parts.findIndex((p) => GLOB.test(p));
    const prefix = parts.slice(0, g).join("/") || (w.startsWith("/") ? "/" : ".");
    const rest = parts
      .slice(g)
      .filter((p) => p && p !== ".")
      .map(fold);
    const what = `a glob that could match a protected path (${w})`;
    for (const b of bases) {
      const dir = canon(prefix, b, conf.home);
      const inZone = zoneOf(dir, conf);
      if (rest.includes("..") && (inZone || holdsZone(dir, conf))) return { kind: "zone", what };
      for (const seg of rest) {
        const lit = /^[^*?[]*/.exec(seg)?.[0] ?? "";
        if (lit.length >= 2 || !GLOB.test(seg))
          for (const name of CONFIG_NAMES)
            if (segMatch(seg, name)) return { kind: "zone", what, zone: "config" };
      }
      for (const root of zoneRoots) {
        if (!under(root, dir) || root === dir) continue;
        const rel = root.slice(dir === "/" ? 1 : dir.length + 1).split("/");
        const n = Math.min(rel.length, rest.length);
        let all = true;
        for (let i = 0; i < n && all; i++) all = segMatch(rest[i] as string, rel[i] as string);
        if (all) return { kind: "zone", what };
      }
      const hit = (p: string) => {
        const c = canon(p, "/", conf.home);
        const z = zoneOf(c, conf);
        return holdsZone(c, conf) || (z !== null && z !== inZone);
      };
      if (walkGlob(dir, rest, hit, { n: 0 })) return { kind: "zone", what };
      if (inZone) return { kind: "zone", what: `${inZone} (${w})`, zone: ZONE_KIND[inZone] };
    }
  }
  return null;
}

// ----- sends ------------------------------------------------------------------------

/** Programs that only wrap another one (env curl, timeout 5 curl, xargs curl). */
const WRAPPERS = new Set([
  "env",
  "command",
  "builtin",
  "exec",
  "nohup",
  "time",
  "nice",
  "timeout",
  "sudo",
  "doas",
  "xargs",
  "parallel",
  "stdbuf",
  "caffeinate",
]);
const NET_PROGRAMS =
  /^(curl|wget|http|https|xh|httpie|nc|ncat|netcat|socat|telnet|ssh|scp|sftp|ftp|mail|mailx|sendmail|msmtp|osascript|open)$/;
const GH_READ = new Set(["view", "list", "status", "diff", "checks"]);
/** Text in inline code that sends (for routine lineage). */
const CODE_SENDS =
  /\b(curl|wget|ncat|netcat|ssh|scp|sftp|sendmail|osascript|smtplib|urllib|XMLHttpRequest)\b|\brequests\.(post|put|patch|delete)\b|\bhttp\.client\b|\bfetch\(|\bgit\s+(push|send-email)\b|\bgh\s+\S+\s+(?!view|list|status|diff|checks)\S+/;

/** The program a segment really runs, past keywords, assignments and wrappers. */
function realProgram(seg: string[]): { name: string; args: string[]; via: string[] } | null {
  let i = programIndex(seg);
  const via: string[] = [];
  for (let guard = 0; guard < 8 && i < seg.length; guard++) {
    const name = basename(seg[i] as string);
    if (!WRAPPERS.has(name)) return { name, args: seg.slice(i + 1), via };
    via.push(name);
    i++;
    let skippedValue = false;
    while (i < seg.length) {
      const a = seg[i] as string;
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(a)) i++;
      else if (a.startsWith("-")) i += /^-(u|I|n|P|L|s|E|o|e|i|k|s)$/.test(a) ? 2 : 1;
      else if (name === "timeout" && !skippedValue && /^[0-9.]+[smhd]?$/.test(a)) {
        skippedValue = true;
        i++;
      } else break;
    }
  }
  return null;
}

// ----- routine lineage: an allowlist end to end -------------------------------------

/** A flag allowlist: exact flags or patterns; anything else is denied. */
type Flags = RegExp;

/**
 * Git subcommands routine lineage may run, each with the flags it may take.
 * Nothing that takes a command (rebase -x, grep -O, merge -s/-X, --ext-diff,
 * --textconv, --upload-pack, an editor or a pager), no config writes, no network.
 */
const GIT_FLAGS: Record<string, Flags> = {
  status:
    /^(-s|--short|-b|--branch|--porcelain(=v[12])?|-u(no|normal|all)?|--untracked-files(=(no|normal|all))?|--ignored|-v|--long|-z|--no-renames)$/,
  log: /^(--oneline|-[0-9]+|-n[0-9]*|--max-count=[0-9]+|--skip=[0-9]+|--(format|pretty)=.*|--stat|--shortstat|--numstat|--name-only|--name-status|--graph|--decorate(=(short|full|no))?|--no-decorate|--all|--reverse|--(since|until|after|before|author|committer|grep)=.*|-i|--no-merges|--merges|--first-parent|-p|--patch|-u|--no-patch|--date=.*|--follow|--abbrev-commit|--no-color|--color(=(always|never|auto))?|-S.+|-G.+|-L.+|--)$/,
  diff: /^(--stat|--shortstat|--numstat|--name-only|--name-status|--cached|--staged|--no-color|--color(=(always|never|auto))?|-U[0-9]+|--unified=[0-9]+|-w|--ignore-all-space|-b|--ignore-space-change|--word-diff(=(color|plain|porcelain|none))?|-p|--patch|--no-patch|-s|--check|--exit-code|--quiet|-M|-R|--minimal|--diff-filter=[A-Za-z]+|--relative(=.*)?|--summary|--no-ext-diff|--no-textconv|--)$/,
  show: /^(--stat|--shortstat|--numstat|--name-only|--name-status|--oneline|--(format|pretty)=.*|--no-color|--color(=(always|never|auto))?|-U[0-9]+|-w|-p|--patch|--no-patch|-s|--quiet|--no-ext-diff|--no-textconv|--)$/,
  branch:
    /^(-a|-r|-v|-vv|-l|--list|--show-current|--all|--remotes|--verbose|--contains|--no-contains|--merged|--no-merged|--no-color|--sort=.*|-d|--delete|-m|--move|-q|--quiet)$/,
  "rev-parse":
    /^(--show-toplevel|--abbrev-ref|--short(=[0-9]+)?|--verify|--git-dir|--git-common-dir|--is-inside-work-tree|--symbolic-full-name|-q|--quiet|--show-prefix|--)$/,
  "ls-files":
    /^(-m|-o|-d|-s|-t|-z|--others|--modified|--cached|--deleted|--stage|--exclude-standard|--full-name|--error-unmatch|--)$/,
  "ls-tree": /^(-r|-d|-l|-t|-z|--name-only|--name-status|--full-name)$/,
  blame: /^(-L.*|-w|-M|-e|-s|-l|-t|--porcelain|--line-porcelain|--date=.*|--)$/,
  grep: /^(-n|-i|-l|-L|-w|-v|-q|-o|-h|-H|-I|-E|-F|-G|-P|-e|-p|-W|--cached|--untracked|--no-index|--heading|--break|--line-number|--ignore-case|--files-with-matches|-[ABC][0-9]*|--(after|before)-context=[0-9]+|--context=[0-9]+|--)$/,
  "cat-file": /^(-p|-t|-s|-e)$/,
  describe: /^(--tags|--always|--long|--dirty|--abbrev=[0-9]+)$/,
  shortlog: /^(-s|-n|-e|-sn|-ns|--summary|--numbered|--email|--all)$/,
  "merge-base": /^(--is-ancestor|--all)$/,
  add: /^(-A|--all|-u|--update|-N|--intent-to-add|-f|--force|-v|--verbose|-n|--dry-run|--)$/,
  commit:
    /^(-m|--message=.*|-a|--all|-F|--file=.*|--no-edit|--amend|-q|--quiet|--allow-empty|--allow-empty-message|-s|--signoff|--no-verify|-n|--author=.*|--date=.*|--fixup=.*|--squash=.*|-C|--reuse-message=.*|--)$/,
  checkout: /^(-b|-B|-f|--force|-q|--quiet|--detach|--no-track|--)$/,
  switch:
    /^(--create|-C|--force-create|-f|--force|--discard-changes|-q|--quiet|--detach|--no-track)$/,
  restore: /^(--staged|-S|--worktree|-W|--source=.*|-s|-q|--quiet|--)$/,
  stash:
    /^(push|pop|list|show|apply|-m|--message=.*|-u|--include-untracked|-k|--keep-index|-q|--quiet|--index|--stat|--)$/,
  merge:
    /^(--no-edit|--no-ff|--ff-only|--ff|-m|--abort|--continue|--squash|--no-commit|-q|--quiet|--no-verify|--stat|--no-stat)$/,
  tag: /^(-l|--list|-n[0-9]*|--sort=.*|--contains|--no-contains|--points-at|--merged|--no-merged|-d|--delete)$/,
  mv: /^(-f|-k|-n|-v|--force|--dry-run|--verbose|--)$/,
  rm: /^(-r|-f|-q|-n|--cached|--force|--quiet|--dry-run|--)$/,
  config:
    /^(--get|--get-all|--get-regexp|--list|-l|--show-origin|--show-scope|--local|--worktree|-z|--null|--name-only)$/,
};

/** Words of a segment without redirections and their targets (echo x > f: echo x). */
function noRedirects(words: string[]): string[] {
  const out: string[] = [];
  for (let k = 0; k < words.length; k++) {
    const w = words[k] as string;
    if (/^[0-9&]*[<>]/.test(w)) k++;
    // 2>&1 lexes as 2, >&, 1: the descriptor is part of the redirection.
    else if (/^[0-9]+$/.test(w) && /^[<>]/.test(words[k + 1] ?? "")) continue;
    else out.push(w);
  }
  return out;
}

/** Git for routine lineage: GIT_FLAGS only, no -c… anywhere, no other global option but -C. */
function routineGit(args: string[]): string | null {
  if (args.some((a) => a.startsWith("-c") || /^--(config|config-env|exec-path)(=|$)/.test(a)))
    return "git with -c, --config or --exec-path";
  let i = 0;
  while (i < args.length && (args[i] as string).startsWith("-")) {
    const a = args[i] as string;
    if (a === "-C") i += 2;
    else if (a === "--no-pager") i++;
    else return `git ${a}`;
  }
  const sub = args[i] ?? "";
  const flags = GIT_FLAGS[sub];
  if (!flags) return `git ${sub || "(no subcommand)"}`;
  const rest = args.slice(i + 1);
  // Security 0.4.2 (high): without a message git starts $EDITOR; a routine names it.
  if (
    sub === "commit" &&
    !rest.some((a) =>
      /^(-m|-F|--no-edit|-C)$|^--(message|file|reuse-message)=|^-[A-Za-z]*m$/.test(a),
    )
  )
    return "git commit without -m";
  if (sub === "merge" && !rest.some((a) => /^(--no-edit|-m|--ff-only)$/.test(a)))
    return "git merge without --no-edit";
  if (sub === "config" && !gitConfigReads(rest)) return "git config (only reading)";
  for (const a of rest) {
    if (!a.startsWith("-") || flags.test(a)) continue;
    // A cluster of short flags (-am): each one on its own.
    if (/^-[A-Za-z]{2,}$/.test(a) && [...a.slice(1)].every((ch) => flags.test(`-${ch}`))) continue;
    return `git ${sub} ${a}`;
  }
  return null;
}

/** sed scripts that run commands or write files on their own (e, w, s///e, s///w). */
const SED_EXEC = /(^|[;{}\n]\s*)([ewWrR])(\s|$)|\/[gpIiM0-9]*[ew][gpIiM0-9]*\s*($|[;}\s])/;

/** Programs routine lineage may run, with a check of their arguments (null: fine). */
const ROUTINE_PROGRAMS: Record<string, (args: string[]) => string | null> = {};
const plain = () => null;
for (const p of [
  "ls",
  "cat",
  "head",
  "tail",
  "wc",
  "grep",
  "egrep",
  "fgrep",
  "sort",
  "uniq",
  "cut",
  "tr",
  "jq",
  "diff",
  "cmp",
  "comm",
  "paste",
  "column",
  "nl",
  "rev",
  "echo",
  "printf",
  "mkdir",
  "touch",
  "cp",
  "mv",
  "rm",
  "rmdir",
  "tee",
  "date",
  "sleep",
  "pwd",
  "basename",
  "dirname",
  "realpath",
  "readlink",
  "stat",
  "du",
  "md5",
  "shasum",
  "sha256sum",
  "which",
  "test",
  "[",
  "true",
  "false",
  "cd",
  "pushd",
  "popd",
  "export",
  "unset",
  "set",
  "read",
  "for",
  "done",
  "fi",
  "}",
])
  ROUTINE_PROGRAMS[p] = plain;
// Security 0.4.2 re-check (high): export of a variable the shell or git reads
// by itself (export GIT_SSH_COMMAND=…; git fetch), and `set -a` that exports
// every later assignment, are not routine reads.
ROUTINE_PROGRAMS.export = (a) => {
  const risky = a.find((x) => RISKY_VAR.test(x.split("=")[0] ?? ""));
  return risky ? `export ${risky.split("=")[0]}` : null;
};
ROUTINE_PROGRAMS.set = (a) =>
  a.some((x) => /^-[A-Za-z]*a/.test(x) || x === "allexport") ? "set -a (export everything)" : null;
ROUTINE_PROGRAMS.sort = (a) =>
  a.some((x) => x.startsWith("--compress-program")) ? "sort --compress-program" : null;
ROUTINE_PROGRAMS.rg = (a) => (a.some((x) => /^--pre(=|$)/.test(x)) ? "rg --pre" : null);
ROUTINE_PROGRAMS.fd = (a) =>
  a.some((x) => /^(-x|-X|--exec|--exec-batch)(=|$)/.test(x)) ? "fd --exec" : null;
ROUTINE_PROGRAMS.find = (a) =>
  a.some((x) => /^-(exec|execdir|ok|okdir|delete|fprint|fprint0|fprintf|fls)$/.test(x))
    ? "find -exec or -delete"
    : null;
ROUTINE_PROGRAMS.file = (a) => (a.some((x) => /^(-C|--compile)$/.test(x)) ? "file -C" : null);
ROUTINE_PROGRAMS.tree = (a) => (a.some((x) => x.startsWith("-o")) ? "tree -o" : null);
ROUTINE_PROGRAMS.sed = (a) =>
  a.some((x) => !x.startsWith("-") && SED_EXEC.test(x)) ? "sed e/w" : null;
ROUTINE_PROGRAMS.awk = (a) => {
  if (a.some((x) => /^-f/.test(x))) return "awk -f";
  return a.some((x) => /system|getline|[|>]/.test(x)) ? "awk with system, a pipe or a file" : null;
};
ROUTINE_PROGRAMS.sqlite3 = (a) => {
  const words = a.filter((x) => !x.startsWith("-"));
  if (!a.includes("-readonly")) return "sqlite3 without -readonly";
  if (a.some((x) => /^-(cmd|init)$/.test(x))) return "sqlite3 -cmd/-init";
  // The SQL on the command line, so nothing comes from stdin; no dot-commands.
  if (
    words.length < 2 ||
    words.slice(1).some((x) => /^\s*\.|load_extension|readfile|writefile|edit\(/i.test(x))
  )
    return "sqlite3 (SQL on the command line only, no dot-commands)";
  return null;
};
ROUTINE_PROGRAMS.git = routineGit;
ROUTINE_PROGRAMS.gh = (a) => {
  if (a.some((x) => /^(-w|--web)$/.test(x))) return "gh --web";
  const words = a.filter((x, k) => !x.startsWith("-") && !/^(-R|--repo)$/.test(a[k - 1] ?? ""));
  const [group, sub] = words;
  if (group === "search" || group === "status") return null;
  return sub && GH_READ.has(sub) ? null : `gh ${group ?? ""} ${sub ?? ""}`.trim();
};
// gws reads Gmail for the plugin's own probes; only its triage view.
ROUTINE_PROGRAMS.gws = (a) => (a[0] === "gmail" && a[1] === "+triage" ? null : "gws");

/** What routine lineage may not run in this segment (null: on the allowlist). */
function routineRuns(seg: string[]): string | null {
  const pi = programIndex(seg);
  const prog = seg[pi];
  // Assignments only; but not to a variable the shell or git reads on its own
  // (Security 0.4.2 re-check, high): `PATH=/x:$PATH; git status` runs /x/git.
  if (prog === undefined) {
    const risky = seg.find(
      (w) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(w) && RISKY_VAR.test(w.slice(0, w.indexOf("="))),
    );
    return risky ? `setting ${risky.slice(0, risky.indexOf("="))}` : null;
  }
  if (seg.slice(0, pi).some((a) => !KEYWORDS.has(a)))
    return "a program with its own environment (VAR=… cmd)";
  if (prog.includes("/") || prog.includes(DYN)) return `a program by path (${prog})`;
  let words = noRedirects(seg.slice(pi));
  if (prog === "xargs") {
    // xargs only in front of an allowed program that only reads.
    let i = 1;
    while (i < words.length && (words[i] as string).startsWith("-"))
      i += /^-[nILPdEs]$/.test(words[i] as string) ? 2 : 1;
    words = words.slice(i);
    const inner = words[0];
    if (!inner || inner.includes("/") || !readsOnly(words))
      return "xargs with a program that writes";
  }
  const name = words[0] as string;
  const check = ROUTINE_PROGRAMS[name];
  if (!check) return `${name} (not on the routine allowlist)`;
  return check(words.slice(1));
}

/** Owner 02.12 07:51: the plugin commands a bound team routine runs from its repository. */
const PLUGIN_OWN = new Set(["plugin reload agents", "plugin build"]);

/** The repository's own tooling a bound routine may run (bun run check …, bunx biome …). */
const BUN_SCRIPTS = new Set(["check", "build", "test", "lint", "typecheck"]);

/**
 * Code work a plugin-team routine bound to the repository may do there beyond
 * the routine allowlist: the bb subcommands of BB_ALLOWED, git fetch / pull
 * --ff-only from origin, and the repository's own tooling. Never -c, a URL or
 * another remote.
 */
/**
 * Security 0.4.2 (high): bb commands a bound routine may run: its own work and
 * the board, and reads. Never `bb plugin …` (install and the rest; owner 02.12:
 * except exactly PLUGIN_OWN from the repository), `bb thread tell`,
 * `bb agents say|set|pause|resume|…`, which reach other threads or the plugin.
 */
const BB_ALLOWED: Record<string, ReadonlySet<string> | true> = {
  status: true,
  guide: true,
  // Security 0.4.2 re-check (high): the board only; never dispatch or presets,
  // which start an owner thread outside the routine's lineage.
  tasks: new Set(["list", "show", "update", "create", "search", "comment"]),
  agents: new Set([
    "progress",
    "handoff",
    // Security 0.4.2 re-check (low): a worker asks another agent (its instructions say so).
    "ask",
    // AGT-209: reads the worker's own asks and their replies.
    "asks",
    "result",
    "status",
    "tasks",
    "list",
    "stats",
    "routines",
  ]),
  thread: new Set(["show", "list", "wait", "status", "read"]),
};

function bbAllowed(args: string[]): boolean {
  // Security 0.4.2 (medium): no flag before the subcommand may shift it
  // (`bb tasks --x list dispatch` is not `list`): the first two words, as they come.
  const [top = "", sub = ""] = args;
  if (top.startsWith("-")) return false;
  const allow = BB_ALLOWED[top];
  if (!allow) return false;
  if (allow === true) return true;
  return !sub.startsWith("-") && allow.has(sub);
}

function boundCode(seg: string[]): boolean {
  const pi = programIndex(seg);
  const prog = seg[pi];
  if (prog === undefined || prog.includes("/") || prog.includes(DYN)) return false;
  if (seg.slice(0, pi).some((a) => !KEYWORDS.has(a))) return false;
  const [name, ...args] = noRedirects(seg.slice(pi));
  if (name === "bb") return bbAllowed(args) || PLUGIN_OWN.has(args.join(" "));
  // Security re-check of a4462f06 (high): no bun flags (--import, -c, --config,
  // --cwd, --env-file, --preload …) and no test path outside the repository.
  if (name === "bun")
    return (
      (args.length === 2 && args[0] === "run" && BUN_SCRIPTS.has(args[1] ?? "")) ||
      (args[0] === "test" &&
        args
          .slice(1)
          .every((a) => /^[A-Za-z0-9_][A-Za-z0-9_./-]*$/.test(a) && !/(^|\/)\.\.(\/|$)/.test(a)))
    );
  if (name === "bunx") return args[0] === "biome" || args[0] === "tsc";
  if (name !== "git") return false;
  if (
    args.some((a) => a.startsWith("-c") || /^--(config|config-env|exec-path|upload-pack)/.test(a))
  )
    return false;
  let i = 0;
  while (i < args.length && (args[i] as string).startsWith("-")) {
    if (args[i] === "-C") i += 2;
    else if (args[i] === "--no-pager") i++;
    else return false;
  }
  const sub = args[i];
  const rest = args.slice(i + 1);
  const flags =
    sub === "fetch"
      ? /^(--prune|-p|--tags|--no-tags|-q|--quiet)$/
      : sub === "pull"
        ? /^(--ff-only|-q|--quiet)$/
        : null;
  if (!flags) return false;
  if (sub === "pull" && !rest.includes("--ff-only")) return false;
  const words = rest.filter((a) => !a.startsWith("-"));
  return (
    rest.every((a) => !a.startsWith("-") || flags.test(a)) &&
    (words.length === 0 || words[0] === "origin") &&
    words.every((w) => !w.includes(":") && !w.includes(DYN))
  );
}

/** A segment that sends something out of the machine (null: it does not). */
function sendOf(seg: string[]): string | null {
  const p = realProgram(seg);
  if (!p) return null;
  const { name, args } = p;
  if (NET_PROGRAMS.test(name)) return name;
  if (name === "rsync" && args.some((a) => /^(rsync:\/\/|[^/\s-][^/\s]*:)/.test(a))) return "rsync";
  if (name === "git") {
    let i = 0;
    while (i < args.length && (args[i] as string).startsWith("-"))
      i += /^(-C|-c|--git-dir|--work-tree)$/.test(args[i] as string) ? 2 : 1;
    const sub = args[i];
    if (sub === "push" || sub === "send-email" || sub === "imap-send") return `git ${sub}`;
  }
  if (name === "gh") {
    const words = args.filter(
      (a, k) => !a.startsWith("-") && !/^(-R|--repo)$/.test(args[k - 1] ?? ""),
    );
    const [group, sub] = words;
    if (group === "search" || group === "status" || group === undefined) return null;
    if (sub && GH_READ.has(sub)) return null;
    return `gh ${group}${sub ? ` ${sub}` : ""}`;
  }
  if (/^(npm|pnpm|yarn|bun|cargo|uv|poetry|twine|gem)$/.test(name)) {
    const sub = args.find((a) => !a.startsWith("-"));
    if (sub === "publish" || sub === "upload" || (name === "gem" && sub === "push"))
      return `${name} ${sub}`;
  }
  return null;
}

/** For-loop variables and their values (for f in a b; do …). */
function loopVars(cmd: string): [string, string[]][] {
  const out: [string, string[]][] = [];
  for (const m of cmd.matchAll(/(?:^|[\s;&|(])for\s+([A-Za-z_][A-Za-z0-9_]*)\s+in\s+([^;\n]*)/g)) {
    const vals = (lex(m[2] as string)[0] ?? []).slice(0, 8);
    out.push([m[1] as string, vals.length ? vals : [""]]);
  }
  return out.slice(0, 4);
}

/** Every combination of loop values (at most 16), each escaped for the lexer. */
function loopVariants(cmd: string): Record<string, string>[] {
  let out: Record<string, string>[] = [{}];
  for (const [name, vals] of loopVars(cmd)) {
    const next: Record<string, string>[] = [];
    for (const o of out)
      for (const v of vals)
        if (next.length < 16)
          next.push({
            ...o,
            [name]: [...v].map((c) => (c === DYN || /[\w./~-]/.test(c) ? c : `\\${c}`)).join(""),
          });
    out = next;
  }
  return out;
}

// ----- Bash ---------------------------------------------------------------------------

/** Everything a Bash command touches that the hook guards ([]: nothing). */
/** Programs a strict command never runs: they run other code or change variables. */
const STRICT_PROGRAMS = new Set([
  "eval",
  "xargs",
  "source",
  ".",
  "for",
  "while",
  "until",
  "select",
  "read",
  "set",
  "export",
  "unset",
  "declare",
  "typeset",
  "local",
  "readonly",
  "getopts",
  "function",
  "exec",
  "alias",
  "parallel",
  "env",
  "command",
  "builtin",
  // Security re-check of a4462f06: more ways to run or assign out of sight.
  "coproc",
  "mapfile",
  "readarray",
  "trap",
  "shopt",
  "enable",
  "hash",
  "timeout",
  "nohup",
  "nice",
  "time",
  "stdbuf",
  "caffeinate",
]);
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish", "csh", "tcsh"]);

/**
 * Lead's decision for 0.4.2: routines (and non-team workers near bb or a guarded
 * place) run one plain command the hook can read without doubt. Anything else
 * is refused: a false refusal is fine, a false allow is not. Null: plain.
 */
export function strictProblem(raw: string, joins = false): string | null {
  // One command line: a newline is a second command the rest of the checks may not see.
  if (/[\n\r]/.test(raw)) return "a newline";
  // ${VAR:=x} / ${VAR=x} assigns while it expands (Security re-check of a4462f06).
  if (/\$\{[^}]*=/.test(raw)) return "a ${VAR:=…} assignment";
  // A quoted or escaped cd/pushd/popd may be a different command than it reads.
  if (/(^|[\s;])(\\|['"])+(cd|pushd|popd)\b|(^|[\s;])(cd|pushd|popd)['"\\]/.test(raw))
    return "a quoted or escaped cd";
  // += appends to a variable the shell or a tool reads (PATH+=, RIPGREP_CONFIG_PATH+=).
  if (/(^|[\s;])[A-Za-z_][A-Za-z0-9_]*\+=/.test(raw)) return "a += assignment";
  // Structure, read with the quotes: what runs another command, in what order.
  let q: "'" | '"' | null = null;
  for (let k = 0; k < raw.length; k++) {
    const c = raw[k] as string;
    const n = raw[k + 1] ?? "";
    if (c === "\\" && q !== "'") {
      k++;
      continue;
    }
    if (q) {
      if (c === q) q = null;
      else if (q === '"' && (c === "`" || (c === "$" && n === "(")))
        return "a command substitution";
      continue;
    }
    if (c === "'" || c === '"') q = c;
    else if (c === ";") return "a ;";
    else if (c === "`" || (c === "$" && n === "(")) return "a command substitution";
    else if ((c === "<" || c === ">") && n === "(") return "a process substitution";
    else if (c === "<" && n === "<") return "a heredoc";
    else if (c === "|") {
      // joins: a plugin-team routine in its repository may chain plain commands.
      if (!joins) return n === "|" ? "||" : "a pipe";
      if (n === "|") k++;
    } else if (c === "&") {
      const p = raw[k - 1] ?? "";
      // 2>&1, >&2, &>f: a redirection, not a job.
      if (joins && (p === ">" || p === "<" || n === ">")) continue;
      if (!joins || n !== "&") return n === "&" ? "&&" : "a background job";
      k++;
    } else if (c === "(" || c === ")") return "a subshell";
  }
  if (q) return "an unclosed quote";
  // A command word made of quoted or escaped pieces (c'd', \rm) may be a
  // different command than it reads: each program word must stand plain.
  const segsOf = lex(raw);
  const seen = new Map<string, number>();
  for (const seg of segsOf) {
    const w = seg[programIndex(seg)];
    if (w !== undefined) seen.set(w, (seen.get(w) ?? 0) + 1);
  }
  for (const [w, n] of seen) {
    const esc = w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const plainUses = raw.match(new RegExp(`(^|[\\s;&|(!{])${esc}(?=[\\s;&|)<>]|$)`, "g"));
    if ((plainUses?.length ?? 0) < n) return `a quoted or escaped command word (${w})`;
  }
  for (const seg of segsOf) {
    const pi = programIndex(seg);
    if (seg.slice(0, pi).some((w) => !KEYWORDS.has(w)) || seg[pi] === undefined)
      return "a variable assignment";
    if (seg.slice(0, pi).some((w) => KEYWORDS.has(w))) return `a shell keyword (${seg[0]})`;
    const r = realProgram(seg);
    const names = [basename(seg[pi] as string), ...(r ? [...r.via, r.name] : [])];
    for (const name of names) {
      if (STRICT_PROGRAMS.has(name)) return name;
      if (SHELLS.has(name)) return `${name} (a shell)`;
    }
    const name = r?.name ?? basename(seg[pi] as string);
    const args = r?.args ?? seg.slice(pi + 1);
    if (name === "printf" && args.some((a) => a.startsWith("-v"))) return "printf -v";
    if (name === "bun" && args.some((a) => /^(--preload|-r|--require)(=|$)/.test(a)))
      return "bun --preload";
    if (name === "popd") return "popd";
    if (name === "cd" || name === "pushd") {
      const [first, ...more] = args;
      if (
        !first ||
        first.startsWith("-") ||
        /^[<>]|^\d*[<>]/.test(first) ||
        more.some((a) => /^[<>]|^\d*[<>]/.test(a))
      )
        return `${name} with no plain folder`;
    }
  }
  return null;
}

// ----- Lead 0.4.2: the allowlist for routines and non-team workers near the plugin ----

/** Every word of an allowed command: plain letters, digits and _./:=@- only. */
// P0 (Lead 02.12 14:13): letters and digits of any script, not only Latin.
const PLAIN_WORD = /^[\p{L}\p{M}\p{N}_./:=@-]+$/u;

/** Read-only git subcommands, each with a check of its arguments (null: fine). */
const STRICT_GIT: Record<string, (a: string[]) => string | null> = {
  status: () => null,
  log: () => null,
  diff: () => null,
  show: () => null,
  "rev-parse": () => null,
  "rev-list": () => null,
  "ls-files": () => null,
  "ls-tree": () => null,
  blame: () => null,
  grep: (a) =>
    a.some((x) => /^(-[A-Za-z0-9]*O|--open-files-in-pager)/.test(x)) ? "git grep -O" : null,
  describe: () => null,
  shortlog: () => null,
  "cat-file": () => null,
  "merge-base": () => null,
  "show-ref": () => null,
  "for-each-ref": () => null,
  "name-rev": () => null,
  branch: (a) =>
    a.every((x) => /^(--list|-l|-a|--all|-r|--remotes|-v|-vv|--show-current|--no-color)$/.test(x))
      ? null
      : "git branch other than listing",
  // As gitReads: listing flags only, a pattern only after -l/--list.
  tag: (a) => (gitReads(["tag", ...a]) ? null : "git tag other than listing"),
  remote: (a) =>
    a.every((x) => x === "-v" || x === "--verbose") ? null : "git remote other than -v",
  config: (a) => (gitConfigReads(a) ? null : "git config other than reading"),
  worktree: (a) =>
    a[0] === "list" && a.slice(1).every((x) => x === "--porcelain")
      ? null
      : "git worktree other than list",
};

function gitAllowed(args: string[]): string | null {
  let i = 0;
  while (i < args.length && (args[i] as string).startsWith("-")) {
    if (args[i] === "-C" && args[i + 1]) i += 2;
    else if (args[i] === "--no-pager") i++;
    else return `git ${args[i]}`;
  }
  const sub = args[i] ?? "";
  const check = STRICT_GIT[sub];
  if (!check) return `git ${sub || "(no subcommand)"}`;
  const rest = args.slice(i + 1);
  // Flags that run another program or write a file.
  const bad = rest.find((x) =>
    /^(-c|--config|--output|--ext-diff|--textconv|--exec|--upload-pack|--receive-pack|-O|--open-files-in-pager)/.test(
      x,
    ),
  );
  if (bad) return `git ${sub} ${bad}`;
  return check(rest);
}

/** Programs (no path) allowed in the strict mode, each with a check of its arguments. */
const ALLOWED: Record<string, (a: string[]) => string | null> = {
  git: gitAllowed,
  rg: (a) =>
    a.some((x) => /^(--pre|-z|--search-zip|--hostname-bin)/.test(x))
      ? "rg running another program"
      : null,
  // -Hx and other clusters too.
  fd: (a) => (a.some((x) => /^(-[A-Za-z]*[xX]|--exec|--exec-batch)/.test(x)) ? "fd --exec" : null),
  cat: () => null,
  ls: () => null,
  head: () => null,
  tail: (a) => (a.some((x) => /^(-f|-F|--follow)/.test(x)) ? "tail -f" : null),
  wc: () => null,
  jq: () => null,
  pwd: () => null,
  date: () => null,
  true: () => null,
  bun: (a) =>
    (a.length === 1 && a[0] === "test") ||
    (a.length === 2 &&
      a[0] === "run" &&
      ["check", "test", "lint", "typecheck"].includes(a[1] as string))
      ? null
      : "bun beyond run check, test, lint or typecheck",
  bb: (a) => (bbAllowed(a) ? null : "bb beyond its own work and the board"),
};

/**
 * AGT-210 (Security's spec via Lead, 02.12): a worker off the plugin team may
 * quote its request, only as `bb agents ask <agent> '<text>'`. The agent is a
 * plain word or one '…'; then exactly one '…' to the end of the line, with no
 * quote, backslash, double quote, newline or control character inside, not
 * starting with -, at most 1000 characters, and no decoder. No env before bb,
 * no $'…', no pieces glued together, no --file. Null: allowed.
 */
/**
 * Text folded for phrase and place checks: NFKC, lower case, look-alike Cyrillic
 * letters as Latin, slash look-alikes as /, hyphens as spaces, no spaces around
 * . and /, one / at a time (Security's review of 0.5.0). A copy of lib/scrub.ts's:
 * this hook imports nothing from lib.
 */
function foldLookalikes(text: string): string {
  const map: Record<string, string> = {
    а: "a",
    с: "c",
    е: "e",
    о: "o",
    р: "p",
    х: "x",
    у: "y",
    к: "k",
    і: "i",
    ј: "j",
    ѕ: "s",
    ԁ: "d",
    һ: "h",
    ӏ: "l",
  };
  return text
    .normalize("NFKC")
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .normalize("NFC")
    .toLowerCase()
    .replace(/[асеорхукіјѕԁһӏ]/g, (c) => map[c] ?? c)
    .replace(/[\u2215\u2044\u29f8]/g, "/")
    .replace(/[\u2010-\u2015\u2212_-]/g, " ")
    .replace(/\s*([./])\s*/g, "$1")
    .replace(/\/+/g, "/");
}

/** A guarded place named in a text, after NFKC and case folding (．claude, NFD). */
function guardedIn(text: string, guarded: readonly string[]): string | undefined {
  const low = foldLookalikes(text);
  return guarded.find((m) => low.includes(foldLookalikes(m)));
}

export function quotedAsk(
  line: string,
  guarded: readonly string[] = STATIC_MARKERS,
): string | null {
  const m =
    /^bb[ \t]+agents[ \t]+ask[ \t]+([\p{L}\p{N}_./:=@-]+|'[\p{L}\p{N}][\p{L}\p{N} _.-]*(?<! )')[ \t]+'([^']*)'$/u.exec(
      line,
    );
  if (!m) return "bb agents ask with quotes other than one '<text>' at the end";
  const agent = (m[1] as string).replace(/^'|'$/g, "");
  const text = m[2] as string;
  if (!agent || agent.startsWith("-")) return "bb agents ask with an agent that starts with -";
  if (!text || text.startsWith("-"))
    return "bb agents ask with a text that is empty or starts with -";
  if ([...text].length > 1000) return "bb agents ask with a text over 1000 characters";
  // Invisible fillers that are not Cf (Hangul fillers, Braille blank).
  if (/[\u115F\u1160\u3164\uFFA0\u2800]/u.test(text))
    return "bb agents ask with an invisible character in its text";
  // Security's AGT-210 review (low): no format or line-separator characters
  // (U+202E, zero-width, U+2028) that make a request read other than it is.
  if (/[\\"\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text))
    return "bb agents ask with a backslash, double quote or control or format character in its text";
  // P0 (Lead 02.12 14:13): the text is data in any language; it is not checked for
  // words (guarded places, decoders): the receiver's own guards judge what it does.
  void guarded;
  return null;
}

/**
 * Lead's decision for 0.4.2: a real allowlist. One command, plain words, a
 * program from ALLOWED with arguments it accepts; everything else is refused
 * (separators, quotes, globs, braces, substitutions, wrappers, interpreters,
 * find, script…). Null: allowed.
 */
export function allowProblem(raw: string, guarded?: readonly string[]): string | null {
  // Only what the shell itself splits on: JS trim() also drops NBSP, BOM and
  // U+2028, which the shell keeps as part of the program's name.
  const line = raw.replace(/^[ \t\n]+|[ \t\n]+$/g, "");
  if (!line) return "an empty command";
  if (/^bb[ \t]+agents[ \t]+ask[ \t]/.test(line)) {
    if (/['"\\$]/.test(line)) return quotedAsk(line, guarded);
    // AGT-210: no flag but --json after ask (no --file, which would send any
    // readable file to another agent, in any spelling).
    if (
      line
        .split(/[ \t]+/)
        .slice(3)
        .some((w) => w.startsWith("-") && w !== "--json")
    )
      return "bb agents ask with a flag other than --json";
  }
  const words = line.split(/[ \t]+/);
  const odd = words.find((w) => !PLAIN_WORD.test(w));
  if (odd !== undefined) return `a word that is not plain (${odd.slice(0, 40)})`;
  if (words.some((w) => /(^|\/)\.\.(\/|$)/.test(w))) return "a path with ..";
  const [prog, ...args] = words as [string, ...string[]];
  if (prog.includes("/")) return `a program by path (${prog})`;
  if (/=/.test(prog)) return "a variable assignment";
  const check = ALLOWED[prog];
  if (!check) return `${prog} (not on the allowlist)`;
  return check(args);
}

// ----- owner 02.12 07:51: read-only commands, and sed/grep patterns as text ------

/**
 * A sed script that only reads and prints: no w/W (write), e (run), r/R (read a
 * file into the output is harmless, but refused to keep the list short), and no
 * s///w or s///e. Unknown commands are refused. True: safe.
 */
export function sedSafe(script: string): boolean {
  const s = script;
  // One line only: a newline starts commands this reader may not follow.
  if (/[\n\r]/.test(s)) return false;
  let i = 0;
  // From just after the opening delimiter to just after the closing one. Brackets
  // only in a regular expression (an address, the first part of s); a POSIX class
  // ([:alpha:], [.x.], [=x=]) is refused rather than followed.
  const part = (d: string, brackets: boolean): boolean => {
    while (i < s.length) {
      const c = s[i] as string;
      if (c === "\\") i += 2;
      else if (brackets && c === "[") {
        i++;
        if (s[i] === "^") i++;
        if (s[i] === "]") i++;
        while (i < s.length && s[i] !== "]") {
          if (s[i] === "[" && /[:.=]/.test(s[i + 1] ?? "")) return false;
          i++;
        }
        if (i >= s.length) return false;
        i++;
      } else if (c === d) {
        i++;
        return true;
      } else i++;
    }
    return false;
  };
  const address = (): boolean => {
    const c = s[i];
    if (c === undefined) return true;
    if (/[0-9]/.test(c)) {
      while (i < s.length && /[0-9~]/.test(s[i] as string)) i++;
    } else if (c === "$") i++;
    else if (c === "/") {
      i++;
      if (!part("/", true)) return false;
      while (i < s.length && /[IM]/.test(s[i] as string)) i++;
    } else if (c === "\\") {
      const d = s[i + 1];
      if (d === undefined || d === "\\") return false;
      i += 2;
      if (!part(d, true)) return false;
      while (i < s.length && /[IM]/.test(s[i] as string)) i++;
    } else if (c === "+" || c === "~") {
      i++;
      while (i < s.length && /[0-9]/.test(s[i] as string)) i++;
    }
    return true;
  };
  const ws = () => {
    while (i < s.length && /[ \t]/.test(s[i] as string)) i++;
  };
  // After a command: only a separator, a closing brace or the end.
  const ends = (): boolean => {
    ws();
    return i >= s.length || s[i] === ";" || s[i] === "}";
  };
  while (true) {
    while (i < s.length && /[ \t;]/.test(s[i] as string)) i++;
    if (i >= s.length) return true;
    if (!address()) return false;
    ws();
    if (s[i] === ",") {
      i++;
      ws();
      if (!address()) return false;
    }
    ws();
    while (s[i] === "!") {
      i++;
      ws();
    }
    const c = s[i];
    if (c === undefined) return false;
    i++;
    if (c === "{" || c === "}") continue;
    if ("pPnNdDgGhHxz=F".includes(c)) {
      if (!ends()) return false;
      continue;
    }
    if (c === "l" || c === "q" || c === "Q") {
      ws();
      while (i < s.length && /[0-9]/.test(s[i] as string)) i++;
      if (!ends()) return false;
      continue;
    }
    if (c === "b" || c === "t" || c === "T" || c === ":") {
      ws();
      // A label: letters, digits and _ only (no room for a hidden command).
      while (i < s.length && /[A-Za-z0-9_]/.test(s[i] as string)) i++;
      if (!ends()) return false;
      continue;
    }
    if (c === "s" || c === "y") {
      const d = s[i];
      if (d === undefined || d === "\\" || d === " ") return false;
      i++;
      // s: a regular expression, then a replacement (no brackets there); y: two lists.
      if (!part(d, c === "s") || !part(d, false)) return false;
      if (c === "s") while (i < s.length && /[gpiImM0-9]/.test(s[i] as string)) i++;
      // s///e runs the pattern space; s///w writes a file: anything else after
      // the flags is refused.
      if (!ends()) return false;
      continue;
    }
    return false; // a i c w W e r R v and anything unknown
  }
}

/**
 * The words of a sed / grep / rg segment that are a pattern or a script, not a
 * path: the -e values, or the first plain argument when there is no -e or -f.
 * A sed script that writes or runs (sedSafe false) is not skipped.
 */
export function patternWords(seg: string[], pi: number): Set<number> {
  const out = new Set<number>();
  const name = seg[pi] ? basename(seg[pi] as string) : "";
  const grep = /^(grep|egrep|fgrep|rg)$/.test(name);
  if (!grep && name !== "sed") return out;
  const exprFlag = grep ? /^(-e|--regexp)$/ : /^(-e|--expression)$/;
  const exprEq = grep ? /^--regexp=/ : /^--expression=/;
  const safe = (w: string) => grep || sedSafe(w);
  let named = false;
  for (let k = pi + 1; k < seg.length; k++) {
    const w = seg[k] as string;
    if (exprFlag.test(w) && k + 1 < seg.length) {
      if (safe(seg[k + 1] as string)) out.add(k + 1);
      named = true;
      k++;
    } else if (exprEq.test(w)) {
      if (safe(w.slice(w.indexOf("=") + 1))) out.add(k);
      named = true;
    } else if (/^(-f|--file)(=|$)/.test(w)) named = true;
    else if (
      grep &&
      /^(-g|--glob|--iglob|--include|--exclude|--exclude-dir|-t|--type|-T|--type-not)$/.test(w) &&
      k + 1 < seg.length
    ) {
      out.add(k + 1); // a file-name glob or a type, not a target
      k++;
    }
  }
  if (!named)
    for (let k = pi + 1; k < seg.length; k++) {
      const w = seg[k] as string;
      // BSD sed -i '' (an empty suffix) is not the script.
      if (!grep && w === "-i" && seg[k + 1] === "") {
        k++;
        continue;
      }
      if (w === "") continue;
      if (w === "--") {
        if (k + 1 < seg.length && safe(seg[k + 1] as string)) out.add(k + 1);
        break;
      }
      if (
        grep &&
        /^(-g|--glob|--iglob|--include|--exclude|--exclude-dir|-t|--type|-T|--type-not|-A|-B|-C|-m|--max-count|-j|--threads|-M|--max-columns)$/.test(
          w,
        )
      ) {
        k++;
        continue;
      }
      if (!grep && /^(-l|--line-length)$/.test(w)) {
        k++;
        continue;
      }
      if (!w.startsWith("-")) {
        if (safe(w)) out.add(k);
        break;
      }
    }
  return out;
}

/** bb subcommands that only read (the board, threads, agents). */
const BB_READS: Record<string, ReadonlySet<string> | true> = {
  status: true,
  tasks: new Set(["list", "show", "search"]),
  agents: new Set(["status", "list"]),
};

/** sed flags that keep it a reader (no -i, -f, -s… beyond these). */
const SED_READ_FLAG =
  /^(-[nErsuz]+|--quiet|--silent|--regexp-extended|--null-data|--separate|--posix|--debug|--sandbox|--)$/;

/** Read-only programs (no path), each with a check of its argument values (null: reads). */
const READ_ONLY: Record<string, (a: string[]) => string | null> = {
  git: (a) => gitAllowed(a) ?? (gitReads(a) ? null : "git that may write"),
  rg: (a) =>
    a.some((x) => /^(--pre|-[A-Za-z0-9]*z|--search-zip|--hostname-bin)/.test(x))
      ? "rg --pre"
      : null,
  // -Hx and other clusters too.
  fd: (a) => (a.some((x) => /^(-[A-Za-z]*[xX]|--exec|--exec-batch)/.test(x)) ? "fd --exec" : null),
  grep: () => null,
  egrep: () => null,
  fgrep: () => null,
  cat: () => null,
  ls: () => null,
  head: () => null,
  tail: (a) => (a.some((x) => /^(-f|-F|--follow)/.test(x)) ? "tail -f" : null),
  wc: () => null,
  jq: () => null,
  diff: () => null,
  cmp: () => null,
  stat: () => null,
  nl: () => null,
  basename: () => null,
  dirname: () => null,
  realpath: () => null,
  pwd: () => null,
  date: (a) => (a.some((x) => /^(-s|--set)/.test(x)) ? "date -s" : null),
  echo: () => null,
  true: () => null,
  sed: (a) => {
    let script = false;
    for (let k = 0; k < a.length; k++) {
      const x = a[k] as string;
      if (x === "-e" || x === "--expression") {
        if (!sedSafe(a[k + 1] ?? "")) return "a sed script that writes or runs";
        script = true;
        k++;
      } else if (x.startsWith("--expression=")) {
        if (!sedSafe(x.slice(13))) return "a sed script that writes or runs";
        script = true;
      } else if (x.startsWith("-") && x !== "-") {
        if (!SED_READ_FLAG.test(x)) return `sed ${x}`;
        if (x === "--") {
          if (!script && !sedSafe(a[k + 1] ?? "")) return "a sed script that writes or runs";
          return null;
        }
      } else if (!script) {
        if (!sedSafe(x)) return "a sed script that writes or runs";
        script = true;
      }
    }
    return script ? null : "sed with no script";
  },
  bb: (a) => {
    const [top = "", sub = ""] = a;
    const allow = BB_READS[top];
    if (!allow || top.startsWith("-")) return "bb that may write";
    if (allow === true || (!sub.startsWith("-") && allow.has(sub))) return null;
    return "bb that may write";
  },
};

/**
 * Owner 02.12 07:51: a truly read-only command is never blocked, for anyone.
 * One command, words of plain characters or whole '…' single-quoted pieces (a
 * sed or grep pattern), no $, backquote, glob, redirection, separator or
 * escape, and a READ_ONLY program whose arguments keep it reading. Null: it reads.
 */
export function readOnlyProblem(raw: string): string | null {
  const line = raw.trim();
  if (!line) return "an empty command";
  const words: string[] = [];
  let cur: string | null = null;
  for (let k = 0; k < line.length; k++) {
    const c = line[k] as string;
    if (c === " " || c === "\t") {
      if (cur !== null) words.push(cur);
      cur = null;
    } else if (c === "'") {
      const end = line.indexOf("'", k + 1);
      if (end < 0) return "an unclosed quote";
      cur = (cur ?? "") + line.slice(k + 1, end);
      k = end;
    } else if (/[A-Za-z0-9_./:=@,+%^~-]/.test(c)) {
      cur = (cur ?? "") + c;
    } else return `a character the hook does not read here (${c})`;
  }
  if (cur !== null) words.push(cur);
  const [prog, ...args] = words as [string, ...string[]];
  // The program word itself stands plain (no c'a't).
  if (!/^[a-z0-9]+$/.test(prog) || !line.startsWith(prog))
    return "a program word that is not plain";
  const check = READ_ONLY[prog];
  if (!check) return `${prog} (not a read-only program)`;
  return check(args);
}

// ----- AGT-211: reads of the owner's message sources by routine work ---------------

/**
 * Words of a source-read command: plain words, whole '…' pieces, whole "…" pieces
 * with no $, backquote, backslash or !, and | on its own. Anything else (separators,
 * redirections, globs, substitutions) makes it not a source read (null).
 */
function sourceWords(line: string): { w: string; q: boolean }[] | null {
  const out: { w: string; q: boolean }[] = [];
  let cur: string | null = null;
  let quoted = false;
  const push = () => {
    if (cur !== null) out.push({ w: cur, q: quoted });
    cur = null;
    quoted = false;
  };
  for (let k = 0; k < line.length; k++) {
    const c = line[k] as string;
    if (c === " " || c === "\t") push();
    else if (c === "|") {
      push();
      out.push({ w: "|", q: false });
    } else if (c === "'" || c === '"') {
      const end = line.indexOf(c, k + 1);
      if (end < 0) return null;
      const body = line.slice(k + 1, end);
      if (c === '"' && /[$`\\!]/.test(body)) return null;
      cur = (cur ?? "") + body;
      quoted = true;
      k = end;
    } else if (/[A-Za-z0-9_./:=@,+%~-]/.test(c)) cur = (cur ?? "") + c;
    else return null;
  }
  push();
  return out;
}

/** sqlite3 flags a source read may carry (output shape only); -readonly is required. */
const SQLITE_FLAGS = new Set([
  "-readonly",
  "-safe",
  "-batch",
  "-bail",
  "-header",
  "-noheader",
  "-csv",
  "-json",
  "-line",
  "-list",
  "-column",
  "-box",
  "-markdown",
  "-table",
  "-tabs",
  "-html",
  "-quote",
]);
/** sqlite3 flags that take one plain value (an output separator, the null text). */
const SQLITE_VALUE_FLAGS = new Set(["-separator", "-newline", "-nullvalue"]);

/**
 * SQL that only reads: every statement starts with SELECT or WITH, and outside
 * string literals there is no statement that writes, attaches or vacuums into a
 * file, no PRAGMA, no dot-command and no function that reads or writes files or
 * loads code. -readonly is the second wall; VACUUM INTO and writefile() pass it.
 */
/** Words a read-only query may put before "(": SQL keywords and plain functions. */
const SQL_CALLS = new Set([
  // keywords
  "select",
  "from",
  "where",
  "in",
  "exists",
  "as",
  "and",
  "or",
  "not",
  "on",
  "join",
  "using",
  "cast",
  "over",
  "filter",
  "values",
  "when",
  "then",
  "else",
  "by",
  "having",
  "union",
  "all",
  "distinct",
  "is",
  "between",
  "like",
  "glob",
  "with",
  "case",
  "limit",
  // functions
  "count",
  "max",
  "min",
  "sum",
  "avg",
  "total",
  "group_concat",
  "string_agg",
  "substr",
  "substring",
  "length",
  "lower",
  "upper",
  "trim",
  "ltrim",
  "rtrim",
  "replace",
  "instr",
  "coalesce",
  "ifnull",
  "nullif",
  "iif",
  "abs",
  "round",
  "date",
  "time",
  "datetime",
  "julianday",
  "strftime",
  "unixepoch",
  "typeof",
  "char",
  "unicode",
  "hex",
  "json_extract",
  "json",
  "json_array_length",
  "json_type",
  "row_number",
  "rank",
  "dense_rank",
  "lag",
  "lead",
  "first_value",
  "last_value",
]);

/** What a string literal becomes in sqlReads: a word on no allowlist. */
const LIT = "zz_literal";

export function sqlReads(sql: string): boolean {
  // Security's 0.4.4 audit (low): the patterns below grow with the square of a
  // long line; a routine's read is short.
  if (sql.length > 4000) return false;
  if (/^[ \t]*\./m.test(sql)) return false;
  // String literals out ('it''s' included); an unclosed one is refused. Each
  // becomes a word no allowlist has: SQLite takes a quoted name as a table or a
  // table function (`FROM 'fsdir'('/path')`, `JOIN 'messages'`), so a literal
  // before ( or as a FROM/JOIN source is refused below (Security, 0.4.4, critical).
  const bare = sql.replace(/'(?:[^']|'')*'/g, ` ${LIT} `);
  // Security's audit of cdf0d31c: a literal as a qualifier (`'a'.chat_id`) or as
  // the table after IN (`'ok' IN 'pragma_integrity_check'`) is a name too.
  if (new RegExp(`${LIT}\\s*\\.|\\.\\s*${LIT}|\\bin\\s+[\\w.\\s]*${LIT}`, "i").test(bare))
    return false;
  // Security's review of 0.4.6 (medium): one literal or a || chain grows text
  // by itself (a 3,500-character replacement or separator, msg||msg||…).
  for (const m of sql.matchAll(/'(?:[^']|'')*'/g)) if (m[0].length > 202) return false;
  if (/\|\|/.test(bare)) return false;
  if (bare.includes("'")) return false;
  // Security re-check of 19b67b1c (critical): no quoted or bracketed identifiers
  // ([edit], "writefile", `x`) and no comments, which hide a function name.
  if (/["`[\]\\]|\/\*|\*\/|--/.test(bare)) return false;
  if (
    /\b(insert|update|delete|drop|create|alter|attach|detach|vacuum|pragma|reindex|analyze|begin|commit|rollback|savepoint|release|upsert)\b|\breplace\s+into\b/i.test(
      bare,
    )
  )
    return false;
  if (
    /\b(load_extension|readfile|writefile|edit|fts3_tokenizer|zipfile|fsdir|sqlar_\w*|shell\w*|system|\w*_query|generate_series|recursive|printf|format|pragma_\w*|sqlite_dbpage|sqlite_dbdata|bytecode|tables_used|completion|dbstat|jsonb?_each|jsonb?_tree|carray)\b/i.test(
      bare,
    )
  )
    return false;
  // Security's re-check of 1130eaf2: functions from an allowlist only (sha3_query
  // and the like run SQL from a string). A word before "(" is a known keyword or
  // one of these.
  for (const m of bare.matchAll(/([A-Za-z_][A-Za-z0-9_]*)\s*\(/g))
    if (!SQL_CALLS.has((m[1] as string).toLowerCase())) return false;
  if (!joinsBounded(bare)) return false;
  const stmts = bare
    .split(";")
    .map((x) => x.trim())
    .filter(Boolean);
  return stmts.length > 0 && stmts.every((x) => /^select\b/i.test(x));
}

/**
 * AGT-214, Security's reviews of 0.4.3 and 0.4.4: no unbounded work in routine
 * SQL. Injected text could ask for a cartesian product (`FROM messages a,
 * messages b`, `JOIN … ON 1 = 1`, `ON a.x = b.x OR 1 = 1`) or a CTE that names
 * itself (SQLite makes it recursive without the word RECURSIVE, in forms a
 * pattern misses: `AS(`, a column list). So: no WITH at all and no WINDOW
 * clause; a FROM list takes no comma at its own depth; no CROSS or NATURAL
 * join; at most two JOINs and three FROMs; no table named twice in one FROM …
 * JOIN list (no self-join) and no JOIN on a subquery;
 * each JOIN has USING or an ON made only of `a.x = b.y` pieces joined by AND,
 * with two different qualifiers on each side.
 */
/** Words after a table that are not its alias. */
const ALIAS_STOP = new Set([
  "on",
  "using",
  "where",
  "group",
  "order",
  "limit",
  "having",
  "union",
  "except",
  "intersect",
  "join",
  "left",
  "right",
  "full",
  "inner",
  "outer",
  "indexed",
  "not",
  "select",
  "values",
  ";",
]);

function joinsBounded(bare: string): boolean {
  const toks: string[] = (
    bare
      .toLowerCase()
      .match(
        /[a-z_][a-z0-9_]*(?:\s*\.\s*[a-z_][a-z0-9_]*)*|[0-9][0-9.e]*|<>|!=|<=|>=|==|[(),=;]|\S/g,
      ) ?? []
  ).map((t) => t.replace(/\s+/g, ""));
  for (const t of ["with", "window", "cross", "natural"]) if (toks.includes(t)) return false;
  // Security's audit of cdf0d31c (medium): a function that grows its text inside
  // another (replace in replace, hex in hex) blows up memory; no such nesting.
  // Security's audit of 0.4.7 (critical): hex doubles its text, so hex(hex(…))
  // grows as 2^n; it stays a grower. char makes one character per argument.
  const grows = new Set(["replace", "group_concat", "string_agg", "hex"]);
  const open: boolean[] = [];
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i] as string;
    if (t === "(") open.push(grows.has(toks[i - 1] ?? ""));
    else if (t === ")") open.pop();
    else if (grows.has(t) && toks[i + 1] === "(" && open.some(Boolean)) return false;
  }
  const ends = new Set([
    "where",
    "group",
    "order",
    "limit",
    "having",
    "union",
    "except",
    "intersect",
    "select",
    "values",
    ";",
  ]);
  const qualified = (t: string | undefined) =>
    !!t && /^[a-z_][a-z0-9_]*\.[a-z_][a-z0-9_]*$/.test(t);
  const tables: string[][] = [];
  const subFrom: boolean[] = [];
  // Table names and aliases of the statement: an alias never spells a table.
  const named = new Set<string>();
  const aliases = new Set<string>();
  let froms = 0;
  let joins = 0;
  let depth = 0;
  const inFrom: boolean[] = [false];
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i] as string;
    // Each statement, and each branch of a UNION, has its own budget.
    if (depth === 0 && (t === ";" || t === "union" || t === "except" || t === "intersect")) {
      if (froms > 3 || joins > 2) return false;
      froms = 0;
      joins = 0;
      named.clear();
      aliases.clear();
    }
    if (t === "(") {
      depth++;
      inFrom[depth] = false;
      continue;
    }
    if (t === ")") {
      inFrom[depth] = false;
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (t === "from" || t === "join") {
      inFrom[depth] = true;
      // A self-join is a table named twice in one FROM … JOIN list; the same
      // table in a subquery, a UNION or another statement is fine. A JOIN on a
      // subquery is refused (it would hide a self-join).
      if (t === "from") froms++;
      else joins++;
      if (froms > 3 || joins > 2) return false;
      const next = toks[i + 1];
      // A quoted name as the source: a table or table function in disguise.
      if (next?.includes(LIT)) return false;
      if (t === "join" && next === "(") return false;
      // Security's re-check of 52b4404f (medium): a bracketed table list
      // (`FROM (messages a, messages b)`) hides commas and names from the checks
      // here; after FROM a bracket opens only a subquery.
      if (t === "from" && next === "(" && toks[i + 2] !== "select") return false;
      // A subquery as the FROM source hides its table from the self-join check:
      // no JOIN in that list (Security's 0.4.4 audit, low).
      if (t === "from") subFrom[depth] = next === "(";
      if (t === "join" && subFrom[depth]) return false;
      if (t === "from" || !tables[depth]) tables[depth] = [];
      const list = tables[depth] as string[];
      if (next && next !== "(") {
        const name = next.split(".").at(-1) as string;
        if (list.includes(name)) return false;
        list.push(name);
        named.add(name);
        const alias = toks[i + 2] === "as" ? toks[i + 3] : toks[i + 2];
        if (alias && /^[a-z_][a-z0-9_]*$/.test(alias) && !ALIAS_STOP.has(alias)) aliases.add(alias);
      }
      for (const a of aliases) if (named.has(a)) return false;
    }
    if (ends.has(t)) {
      inFrom[depth] = false;
      continue;
    }
    if (t === "," && inFrom[depth]) return false;
    if (t !== "join") continue;
    // The join's own tokens at this depth, up to the next join or clause.
    let d = depth;
    const cond: string[] = [];
    let seen: "on" | "using" | null = null;
    for (let j = i + 1; j < toks.length; j++) {
      const u = toks[j] as string;
      if (d === depth && (u === "join" || ends.has(u))) break;
      if (u === ")" && d === depth) break;
      if (u === "(") d++;
      else if (u === ")") d--;
      if (seen === "on") cond.push(u);
      else if (d === depth && (u === "on" || u === "using")) seen = u;
      // Words that start the next join (left, inner…) end the condition below.
    }
    if (!seen) return false;
    if (seen === "using") continue;
    // Security's review of 0.4.6 (medium): each ON piece names the joined table
    // (its alias or name), or a later JOIN joins nothing (a cartesian product).
    const target = (toks[i + 1] as string).split(".").at(-1) as string;
    const after = toks[i + 2] === "as" ? toks[i + 3] : toks[i + 2];
    // With an alias only the alias names it (Security's audit of 0.4.7: an alias
    // spelled as another table's name made ON point elsewhere).
    const own = new Set([after && after !== "on" && after !== "using" ? after : target]);
    while (
      cond.length &&
      ["left", "right", "full", "inner", "outer"].includes(cond.at(-1) as string)
    )
      cond.pop();
    // Parentheses only group (a call or a subquery breaks the shape below).
    const flat = cond.filter((u) => u !== "(" && u !== ")");
    if (flat.some((u) => u.split(".").includes(LIT))) return false;
    if (flat.length < 3 || (flat.length + 1) % 4 !== 0) return false;
    for (let k = 0; k < flat.length; k += 4) {
      const [l, op, r, glue] = [flat[k], flat[k + 1], flat[k + 2], flat[k + 3]];
      if (!qualified(l) || (op !== "=" && op !== "==") || !qualified(r)) return false;
      if ((l as string).split(".")[0] === (r as string).split(".")[0]) return false;
      if (
        !own.has((l as string).split(".")[0] as string) &&
        !own.has((r as string).split(".")[0] as string)
      )
        return false;
      if (glue !== undefined && glue !== "and") return false;
    }
  }
  return froms <= 3 && joins <= 2;
}

/** A trailing `| head -n N` or `| tail -n N` (one at most). */
function tailOk(rest: { w: string; q: boolean }[]): boolean {
  if (!rest.length) return true;
  if (rest[0]?.w !== "|" || rest.length < 2 || rest.slice(1).some((x) => x.w === "|")) return false;
  const [prog, ...a] = rest.slice(1).map((x) => x.w);
  if (prog !== "head" && prog !== "tail") return false;
  return (
    (a.length === 1 && /^-[0-9]{1,6}$/.test(a[0] as string)) ||
    (a.length === 2 && a[0] === "-n" && /^[0-9]{1,6}$/.test(a[1] as string))
  );
}

/** gws Gmail methods that only read. */
const GWS_READS = new Set([
  "users messages get",
  "users messages list",
  "users threads get",
  "users threads list",
  "users labels list",
  "users labels get",
  "users history list",
  "users getProfile",
]);

/**
 * AGT-211: a command that only reads one of the owner's message sources, in a form
 * the hook can read whole: `sqlite3 -readonly [shape flags] <archive> '<SELECT…>'`
 * or `gws gmail users messages|threads get|list --params '<json>' [--format …]`
 * (not `+triage`: Lead 0.4.2 keeps it off the routine allowlist),
 * optionally followed by one `| head|tail -n N`. Null: not such a command.
 * Which archives routine work may open is the verdict's business (Who.readArchives).
 */
export function sourceRead(
  raw: string,
  home: string,
): { source: "tg-archive"; db: string } | { source: "gmail-cli" } | null {
  const words = sourceWords(raw.trim());
  if (!words?.length) return null;
  const pipe = words.findIndex((x) => x.w === "|");
  const main = pipe < 0 ? words : words.slice(0, pipe);
  if (!tailOk(pipe < 0 ? [] : words.slice(pipe))) return null;
  const [prog, ...args] = main;
  if (!prog || prog.q) return null;
  if (prog.w === "sqlite3") {
    let ro = false;
    let safe = false;
    const plainArgs: { w: string; q: boolean }[] = [];
    for (let k = 0; k < args.length; k++) {
      const a = args[k] as { w: string; q: boolean };
      if (!a.q && a.w.startsWith("-")) {
        if (a.w === "-readonly") ro = true;
        // Only in a flag's place: `-nullvalue -safe` is a value (Security, 1130eaf2).
        if (a.w === "-safe") safe = true;
        if (SQLITE_FLAGS.has(a.w)) continue;
        const v = args[k + 1];
        if (SQLITE_VALUE_FLAGS.has(a.w) && v && !/[\n\r]/.test(v.w)) {
          k++;
          continue;
        }
        return null;
      }
      plainArgs.push(a);
    }
    // -safe (Security re-check of 19b67b1c): sqlite3 itself refuses edit(),
    // writefile(), readfile(), ATTACH, load_extension and .shell. Not fsdir
    // (it reads any file even under -safe): sqlReads refuses it as a word, with
    // or without "(". Nor printf/format, WITH RECURSIVE or generate_series
    // (memory and CPU, Security's re-check of 461c6acb).
    if (!ro || !safe || plainArgs.length !== 2) return null;
    const [dbw, sqlw] = plainArgs as [{ w: string; q: boolean }, { w: string; q: boolean }];
    if (dbw.q || !/^(~\/|\/)/.test(dbw.w) || /(^|\/)\.\.?(\/|$)/.test(dbw.w)) return null;
    if (!sqlReads(sqlw.w)) return null;
    const db = dbw.w.startsWith("~/") ? home + dbw.w.slice(1) : dbw.w;
    return { source: "tg-archive", db };
  }
  if (prog.w === "gws") {
    const a = args.map((x) => x.w);
    if (args.slice(0, 1).some((x) => x.q)) return null;
    if (a[0] !== "gmail") return null;
    let i = 1;
    const method: string[] = [];
    while (i < args.length && !(args[i] as { w: string }).w.startsWith("-")) {
      if ((args[i] as { q: boolean }).q) return null;
      method.push((args[i] as { w: string }).w);
      i++;
    }
    if (!GWS_READS.has(method.join(" "))) return null;
    for (; i < args.length; i++) {
      const f = (args[i] as { w: string; q: boolean }).w;
      if ((args[i] as { q: boolean }).q) return null;
      if (f === "--page-all") continue;
      const v = args[i + 1];
      if (!v) return null;
      if (f === "--params" && v.w.trim().startsWith("{")) i++;
      else if (f === "--format" && !v.q && /^(json|table|yaml|csv)$/.test(v.w)) i++;
      else if ((f === "--page-limit" || f === "--page-delay") && /^[0-9]{1,5}$/.test(v.w)) i++;
      else return null;
    }
    return { source: "gmail-cli" };
  }
  return null;
}

/** The archive a routine read opens is one the setting names (and stays in its folder). */
export function archiveAllowed(db: string, patterns: readonly string[], home: string): boolean {
  const re = (p: string) => {
    const s = p.trim().startsWith("~/") ? home + p.trim().slice(1) : p.trim();
    return new RegExp(`^${s.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*")}$`);
  };
  if (!db.endsWith("/imported/latest.db")) return false;
  if (!patterns.some((p) => p.trim() && re(p).test(db))) return false;
  // latest.db is a symlink to the newest snapshot: it must stay in the same folder,
  // and that folder, symlinks resolved, must match the setting too (a symlinked
  // parent under * may not point elsewhere; Security's review of 19b67b1c).
  try {
    const folder = realpathSync(dirname(db));
    if (dirname(realpathSync(db)) !== folder) return false;
    const real = `${folder}/latest.db`;
    const home2 = realpathSync(home);
    return patterns.some((p) => {
      const t = p.trim();
      if (!t) return false;
      const abs = t.startsWith("~/") ? home2 + t.slice(1) : t;
      return re(abs).test(real);
    });
  } catch {
    return false;
  }
}

export function bashTarget(
  raw: string,
  cwd: string,
  conf: Conf,
  unsandboxed: boolean,
  env: Record<string, string | undefined> = {},
  sourceChecked = false,
): Target[] {
  // Owner 02.12 07:51: a truly read-only command is never blocked, for anyone.
  if (readOnlyProblem(raw) === null) return [];
  // Security's reviews of 0.5.9/0.5.10: the hook's own files, then the bans read off
  // the whole command (publishing, people, deletes outside the work's folder).
  const destroys: Target[] = [];
  if (bashTamper(raw, cwd, conf.home, env))
    destroys.push({
      kind: "zone",
      what: "tamper: the protect hook's files or records",
      zone: "config",
    });
  // Security's re-check of 115229b0 (critical, high): agent work keeps its lineage — a
  // thread it starts names its parent, no parent is cleared or moved, and the thread id
  // bb commands read is not unset or changed.
  if (lineageEscape(raw, conf.home, { ...process.env, ...env }))
    destroys.push({ kind: "zone", what: LINEAGE_WHAT, zone: "config" });
  const bans = shellBans(raw, cwd, conf.home);
  if (bans.publish) destroys.push({ kind: "send", what: `publish: ${raw.slice(0, 80)}` });
  if (bans.people) destroys.push({ kind: "send", what: `people: ${raw.slice(0, 80)}` });
  if (bans.destroy || bashDestroys(raw, cwd, conf.home, { ...process.env, ...env }))
    destroys.push({ kind: "send", what: DESTROY_WHAT });
  // P0 (Lead 02.12 14:13): one well-formed `bb agents ask <agent> <text>` only
  // sends a message; its text is data in any language, never a path to guard.
  if (/^\s*bb[ \t]+agents[ \t]+ask[ \t]/.test(raw) && allowProblem(raw) === null) return [];
  // AGT-211: a read of a message source (Telegram archive, Gmail through gws).
  // Only routine lineage takes this path (verdict); any other caller is judged
  // by the ordinary checks it carries (Security re-check of 19b67b1c, high).
  // Never outside the sandbox (Security's re-check of 461c6acb): such a call keeps
  // the ordinary checks, which deny it for workers.
  const sr = sourceChecked || unsandboxed ? null : sourceRead(raw, conf.home);
  // A database inside a guarded place keeps the ordinary checks.
  if (sr && !(sr.source === "tg-archive" && zoneOf(canon(sr.db, cwd, conf.home), conf))) {
    const ordinary = bashTarget(raw, cwd, conf, unsandboxed, env, true);
    return [
      sr.source === "tg-archive"
        ? { kind: "read", what: `sqlite3 -readonly ${sr.db}`, db: sr.db, ordinary }
        : { kind: "read", what: "gws gmail (reading)", ordinary },
    ];
  }
  const out: Target[] = [];
  let inRepo = true;
  for (const loop of loopVariants(raw)) {
    const info = { inRepo: false };
    out.push(
      ...commandTargets(expandVars(raw, conf.home, env, loop), cwd, conf, unsandboxed, info),
    );
    inRepo &&= info.inRepo;
  }
  // Lead 0.4.2: the strict form. Sensitive when it names bb or a guarded place,
  // or already touches one.
  const strict = allowProblem(raw, markers(conf));
  if (strict) {
    // A worker's own place under ~/.bb/plugins/environment-*/host-data is not guarded.
    const text = fold(glued(raw)).replace(
      /\.bb\/plugins\/environment-[^/\s]*\/host-data\/(?![^\s]*\.\.)/g,
      "<own place>/",
    );
    // Pieces glued back (b'+'b, plug'+'in, {plugin,}) count too.
    const squashed = text.replace(/['"+\\{},\s]/g, "");
    const sensitive =
      /(^|[^a-z0-9_.-])bb([^a-z0-9_-]|$)/.test(text) ||
      /plugin/.test(squashed) ||
      /(^|[^a-z0-9_.-])bb([^a-z0-9_-]|$)/.test(squashed) ||
      DECODERS.test(raw) ||
      markers(conf).some((m) => text.includes(m)) ||
      out.some((t) => t.kind === "zone");
    // Owner 02.12 07:51: a plugin-team routine bound to the repository works there
    // as the team does: plain commands joined by |, && or ||, every folder the repo.
    const teamOk = inRepo && strictProblem(raw, true) === null;
    out.push({
      kind: "strict",
      what: strict,
      ...(sensitive ? { sensitive: true } : {}),
      ...(teamOk ? { teamOk: true } : {}),
    });
  }
  // The tamper zone is judged first, so no grant ever lifts it. Other zones a command
  // names are only marked: reading a protected file is not tampering (Security's R1).
  out.unshift(...destroys);
  const seen = new Set<string>();
  return out
    .map((t) => (t.kind === "zone" && !t.what.startsWith("tamper:") ? { ...t, bash: true } : t))
    .filter((t) => {
      const k = `${t.kind}|${t.zone ?? ""}|${t.routineCode ?? ""}|${t.what}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
}

function commandTargets(
  cmd: string,
  cwd: string,
  conf: Conf,
  unsandboxed: boolean,
  info: { inRepo: boolean } = { inRepo: false },
): Target[] {
  const out: Target[] = [];
  const segs = lex(cmd);
  const gluedSegs = lex(glued(cmd));
  // A heredoc body a shell or another runner may read (bash <<EOF, cat <<EOF | sh):
  // its lines as commands too, for path checks.
  const bodySegs = segs.some(opaque) ? lex(cmd, true) : [];
  const all = [...segs, ...gluedSegs, ...bodySegs];
  // Whether the command writes is read from its real words (and a heredoc a shell
  // reads); the glued pass only adds path candidates: with quotes dropped,
  // G="git -C <repo>" or --format='%(refname)' would look like other programs.
  const writes = ![...segs, ...bodySegs].every(readsOnly);
  // Bases: the cwd, then every cd / pushd / git -C target in order.
  const bases = [cwd];
  let dynBase: string | null = null;
  for (const seg of all) {
    const i = programIndex(seg);
    const prog = seg[i] ? basename(seg[i] as string) : "";
    const targets: string[] = [];
    if ((prog === "cd" || prog === "pushd") && seg[i + 1]) {
      // Security re-check of a4462f06 (critical): cd -- dir, cd -P dir, cd -L dir.
      const args = seg.slice(i + 1);
      const dirArg = args.find((a) => !a.startsWith("-"));
      if (!dirArg) dynBase ??= `${prog} ${args.join(" ")}`;
      if (dirArg) targets.push(dirArg);
    }
    if (prog === "git")
      for (let k = 0; k + 1 < seg.length; k++)
        if (/^(-C|--git-dir|--work-tree)$/.test(seg[k] as string))
          targets.push(seg[k + 1] as string);
    for (const t of targets) {
      if (t.includes(DYN)) dynBase ??= t.replaceAll(DYN, "$(…)");
      for (const b of [...bases]) if (bases.length < 64) bases.push(canon(t, b, conf.home));
    }
  }
  if (dynBase && writes)
    out.push({ kind: "zone", what: `a folder the hook cannot read (cd ${dynBase})` });
  // Code work of a bound routine only where every segment works in the
  // repository or a worktree (Security 0.4.2, high): each segment's own folder
  // (the cwd after the cd before it, or its git -C target), not the last target
  // alone, so `cmd; git -C <repo> status` does not make `cmd` repo work.
  const segDirs: string[] = [];
  let cur = cwd;
  for (const seg of all) {
    const i = programIndex(seg);
    const prog = seg[i] ? basename(seg[i] as string) : "";
    if (!prog) continue;
    if ((prog === "cd" || prog === "pushd") && seg[i + 1]) {
      const dirArg = seg.slice(i + 1).find((a) => !a.startsWith("-"));
      cur = canon(dirArg ?? "-", cur, conf.home);
      continue;
    }
    let dir = cur;
    if (prog === "git")
      for (let k = 0; k + 1 < seg.length; k++)
        if (/^(-C|--git-dir|--work-tree)$/.test(seg[k] as string))
          dir = canon(seg[k + 1] as string, cur, conf.home);
    segDirs.push(dir);
  }
  // Security 0.4.2 re-check (high): a cd that may not run, or that is undone
  // (`cd -`, popd, a cd in a subshell or a pipe), cannot be followed here. So
  // repo work needs the real cwd in the repository, or a line that starts with
  // `cd <repo> &&` and changes folder nowhere else.
  const isRepo = (b: string) => ZONE_KIND[zoneOf(canon(b, "/", conf.home), conf) ?? ""] === "repo";
  const cds = (cmd.match(/(^|[\s;&|(])(cd|pushd|popd)(?=\s|$|;|&|\|)/g) ?? []).length;
  const lead = /^\s*cd\s+(\S+)\s*&&/.exec(cmd);
  const startsInRepo =
    (isRepo(cwd) && cds === 0) ||
    (!!lead &&
      cds === 1 &&
      !/[()|]/.test(cmd.slice(0, lead[0].length)) &&
      isRepo(canon(lead[1] as string, cwd, conf.home)));
  // A cd the line hides (c'd', \cd) is not counted above: no repo work then.
  const lexCds = segs.filter((seg) =>
    /^(cd|pushd|popd)$/.test(basename(seg[programIndex(seg)] ?? "")),
  ).length;
  const inRepo =
    !dynBase && lexCds === cds && startsInRepo && (segDirs.length ? segDirs : [cwd]).every(isRepo);
  info.inRepo = inRepo;
  const code = inRepo ? { routineCode: true } : {};
  // Never code work: bb plugin commands reach the live plugin (Security 0.4.2, high).
  // Security 0.4.2 re-check (high): also when quotes hide it (bb 'plugin' reload).
  const bbPlugin =
    BB_PLUGIN.test(cmd) ||
    all.some((seg) => {
      const r = realProgram(seg);
      return r?.name === "bb" && /^plugins?$/.test(r.args.find((a) => !a.startsWith("-")) ?? "");
    });
  // Owner 02.12 07:51: a bound team routine may rebuild and reload this plugin
  // from its repository: exactly `bb plugin reload agents` or `bb plugin build`.
  const bbSegs = segs.map(realProgram).filter((r) => r?.name === "bb");
  const ownPlugin =
    bbSegs.length > 0 &&
    (cmd.match(/(^|[;&|(\s])bb(?=\s)/g) ?? []).length === bbSegs.length &&
    bbSegs.every((r) => {
      const a = noRedirects(r?.args ?? []);
      return PLUGIN_OWN.has(a.join(" ")) || bbAllowed(a);
    });
  if (bbPlugin) out.push({ kind: "zone", what: "bb plugin commands", ...(ownPlugin ? code : {}) });
  const zoneHits = (word: string): Target[] => {
    const hits: Target[] = [];
    for (const cand of candidates(word))
      for (const b of bases) {
        const z = zoneOf(canon(cand, b, conf.home), conf);
        if (z) hits.push({ kind: "zone", what: `${z} (${cand})`, zone: ZONE_KIND[z] });
      }
    return hits;
  };
  const holdsHit = (word: string, prog: string): string | null => {
    for (const cand of candidates(word))
      for (const b of bases) {
        const c = canon(cand, b, conf.home);
        // A lone / only as the root folder itself (rm -rf /), not tr / _ or cut -d/.
        if (c === "/" && (cand !== word || DELIM_PROGRAMS.has(prog))) continue;
        if (holdsZone(c, conf)) return cand;
      }
    return null;
  };
  const shown = (w: string) => w.replaceAll(DYN, "$(…)");
  const hits: Target[] = [];
  // The safe sed/grep/rg patterns of the real words: the glued pass splits them
  // at their spaces (s/^Status *//p → s/^Status, *//p), and those pieces are text too.
  const patternTexts = segs.flatMap((seg) =>
    [...patternWords(seg, programIndex(seg))].map((k) => seg[k] as string),
  );
  all.forEach((seg, n) => {
    const first = n < segs.length; // the real words; the glued pass only adds path candidates
    const reads = readsOnly(seg);
    const pi = programIndex(seg);
    const prog = seg[pi] ? basename(seg[pi] as string) : "";
    const patterns = patternWords(seg, pi);
    for (let k = 0; k < seg.length; k++) {
      const word = seg[k] as string;
      // A redirection into a zone: denied whatever the program.
      if (/^[0-9&]*[<>]/.test(word) && /[>]/.test(word) && seg[k + 1] !== undefined) {
        const t = seg[k + 1] as string;
        for (const z of zoneHits(t)) out.push({ ...z, what: `a redirection into ${z.what}` });
        if (first && t.includes(DYN))
          out.push({
            kind: "zone",
            what: `a redirection to a path the hook cannot read (${shown(t)})`,
          });
        const g = globHit(t, bases, conf);
        if (g) out.push({ ...g, what: `a redirection to ${g.what}` });
      }
      // Owner 02.12 07:51: a sed/grep/rg pattern or script is text, not a path
      // (a sed script that writes or runs stays a path: patternWords skips it).
      if (patterns.has(k)) continue;
      if (!first && word && patternTexts.some((t) => t.includes(word))) continue;
      // Zone paths and globs anywhere count once the command writes (ls CLAUDE.m* | xargs rm).
      hits.push(...zoneHits(word));
      const g = globHit(word, bases, conf);
      if (g) hits.push(g);
      if (reads || k < pi) continue;
      // A program that writes, given a folder that holds a zone (rm -rf ~/code, tar -C ~).
      const h = holdsHit(word, prog);
      if (h) out.push({ kind: "zone", what: `a folder that holds a protected one (${h})` });
      if (first && word.includes(DYN)) {
        const prev = k > pi ? (seg[k - 1] as string) : "";
        // Text, not a path: a commit message or a PR body (git commit -m "$(cat <<EOF …)").
        const text =
          k > pi &&
          (prog === "git" || prog === "gh") &&
          (TEXT_FLAG.test(prev) ||
            TEXT_FLAG_EQ.test(word) ||
            (prog === "gh" && /^-[bt]$/.test(prev)));
        if (!text)
          out.push({
            kind: "zone",
            what: `a word the hook cannot read in a program that may write (${shown(word)})`,
          });
      }
    }
  });
  if (writes) out.push(...hits);
  // Code the hook cannot read, or a word it cannot expand: scan the text for zones.
  const runs = segs.some(opaque) || /\$[A-Za-z_{(]|`/.test(cmd);
  if (runs) {
    // Workers' own places under ~/.bb/plugins/environment-*/host-data are not a zone.
    const text = fold(glued(cmd)).replace(
      /\.bb\/plugins\/environment-[^/\s]*\/host-data\/(?![^\s]*\.\.)/g,
      "<own place>/",
    );
    const repoMark = conf.repo ? fold(basename(conf.repo)) : "";
    for (const mark of markers(conf))
      if (text.includes(mark))
        out.push({
          kind: "zone",
          what: `code that names «${mark}»`,
          ...(mark === repoMark ? { zone: "repo" as const } : {}),
        });
    if (DECODERS.test(cmd)) out.push({ kind: "zone", what: "code that decodes a path" });
    if (unsandboxed && segs.some(opaque))
      out.push({ kind: "unsandboxed", what: "a script or inline code outside the sandbox" });
  }
  if (GWS_SEND.test(cmd)) out.push({ kind: "send", what: "gws gmail send" });
  // Security's review of 0.4.7: also the line with quotes taken out and
  // backslash-newline continuations joined (gog gm''ail send, sh -c 'sendmail …').
  const plain = cmd.replace(/\\\r?\n/g, " ").replace(/['"]/g, "");
  if (MESSAGE_APIS.test(cmd) || MESSAGE_APIS.test(plain))
    out.push({ kind: "send", what: MESSAGE_API });
  // gog: send, reply or forward anywhere after gmail|mail (flags and nouns between,
  // Security's review of 0.5.1), unless the subcommand right after gmail only reads.
  else if (
    /\bgog\b[^|;&\n]{0,400}?\b(gmail|mail)\b[^|;&\n]{0,400}?\b(send|reply|forward)\b/i.test(
      plain,
    ) &&
    !/\bgog\b[^|;&\n]{0,400}?\b(gmail|mail)\s+(search|list|get|read|labels|history|thread\s+get|messages\s+(list|get))\b/i.test(
      plain,
    )
  )
    out.push({ kind: "send", what: MESSAGE_API });
  // bb commands that start work outside the routine or reach other threads.
  for (const seg of [...segs, ...bodySegs]) {
    const p = realProgram(seg);
    const words = p?.name === "bb" ? p.args.filter((a) => !a.startsWith("-")) : [];
    if (words.length && BB_ESCAPE.test(words.join(" ")))
      out.push({ kind: "send", what: `${BB_ESCAPE_WHAT}${words.slice(0, 2).join(" ")}` });
  }
  for (const seg of [...segs, ...bodySegs]) {
    const s = sendOf(seg);
    if (s) out.push({ kind: "send", what: s });
    const r = routineRuns(seg);
    if (r) out.push({ kind: "send", what: r, ...(boundCode(seg) ? code : {}) });
    // Hooks run code from the repository (which a bound routine may edit): a
    // routine runs no git step that fires them while the repository has any.
    const p = realProgram(seg);
    const sub =
      p?.name === "git"
        ? p.args.filter((a, k) => !a.startsWith("-") && p.args[k - 1] !== "-C")[0]
        : "";
    if (sub && HOOK_SUBS.has(sub))
      for (const b of bases)
        if (hasHooks(b, conf.home)) {
          out.push({ kind: "send", what: `git ${sub} runs this repository's hooks`, ...code });
          break;
        }
  }
  for (const seg of all) {
    const p = realProgram(seg);
    if (!p) continue;
    // A writing program behind xargs or parallel: its arguments are not visible.
    if (p.via.some((v) => v === "xargs" || v === "parallel") && !readsOnly([p.name, ...p.args]))
      out.push({
        kind: "zone",
        what: `a writing program behind ${p.via.join(" ")} (${p.name}: its arguments are not visible)`,
      });
    // ln: the target as the link will see it, from the link's own folder.
    if (p.name === "ln") {
      const files = p.args.filter((a) => !a.startsWith("-"));
      const link = files.at(-1);
      if (link && files.length > 1)
        for (const t of files.slice(0, -1))
          for (const b of bases) {
            const l = canon(link, b, conf.home);
            for (const from of [dirname(l), l]) {
              const c = canon(t, from, conf.home);
              if (zoneOf(c, conf) || holdsZone(c, conf))
                out.push({ kind: "zone", what: `a link to a protected path (${t} from ${link})` });
            }
          }
      // A link made now and a .. path in the same command: the hook cannot follow it yet.
      if (p.args.some((a) => /^-[A-Za-z]*s/.test(a) || a === "--symbolic")) {
        const dotdot = all.some((sg) => sg.some((w) => /(^|\/)\.\.(\/|$)/.test(w)));
        if (dotdot)
          out.push({
            kind: "zone",
            what: "a symlink and a .. path in one command (ln -s … && …/l/../…)",
          });
      }
    }
  }
  // .git, .githooks and core.hooksPath run commands later: no writes there from routine lineage.
  all.forEach((seg) => {
    const reads = readsOnly(seg);
    const pi = programIndex(seg);
    seg.forEach((w, k) => {
      const redirect = k > 0 && /^[0-9&]*[<>]*>/.test(seg[k - 1] as string);
      if ((reads || k <= pi) && !redirect) return;
      for (const cand of candidates(w))
        for (const b of bases)
          if (gitControlled(canon(cand, b, conf.home), conf.home))
            out.push({ kind: "send", what: GIT_DIR_WRITE });
    });
  });
  if (segs.some(opaque) && CODE_SENDS.test(cmd))
    out.push({
      kind: "send",
      what: "code that may send (curl, ssh, gh, git push, an HTTP client)",
    });
  return out;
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
  // AGT-211: reads a routine run was denied on 02.12, and plain account reads.
  "search_global",
  "get_folder",
  "get_common_chats",
  "get_user_photos",
  "get_scheduled_messages",
  "get_current_account",
  "list_accounts",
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
/** Verbs of tools that only read (the first word after a server prefix may be anything). */
const READ_VERBS = new Set([
  "get",
  "list",
  "search",
  "read",
  "fetch",
  "query",
  "find",
  "download",
  "view",
  "recall",
  "reflect",
  "lookup",
  "describe",
  "inspect",
  "scan",
  "count",
]);
/** Words that make a tool change or send something, even next to a read verb. */
const WRITE_WORDS =
  /(^|[_-])(send|post|reply|forward|create|update|delete|remove|add|set|mark|invite|share|publish|schedule|respond|edit|move|archive|unarchive|request|upload|copy|trash|label|unlabel|block|unblock|ban|unban|pin|unpin|vote|join|leave|subscribe|clear|import|press|resolve|restore|promote|demote|cancel|spawn|stop|start|complete|link|enable|disable|toggle|apply|merge|submit|like|bookmark|follow|tweet|retweet|quote|react|reaction|duplicate|convert|rename|write|put|patch|run|exec|execute|install|grant|revoke|approve|reject|accept|decline|notify|reorder|mute|unmute|wait)([_-]|$)/i;
/** Draft tools: save, create, update, read and list drafts only. */
const DRAFTS = /^((\w+_)?(save|create|update|get|list)_drafts?|slack_send_message_draft)$/i;
/** Writes that stay inside the owner's own memory (no Notion: its pages are shared). */
const OWN_WRITES = /^(retain|sync_retain)$/;

/**
 * An MCP tool routine lineage may not call (null: allowed). An allowlist:
 * Telegram, WhatsApp and Gmail by exact lists; the Agents plugin's own tools
 * (agents_*, which the plugin gates for routine work itself); drafts; the owner's
 * Notion pages and memory; and tools whose name reads only. Everything else is denied.
 */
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
  if (name.startsWith("agents_")) return null;
  if (DRAFTS.test(name)) return null;
  if (OWN_WRITES.test(name)) return null;
  const words = name.toLowerCase().split(/[_-]/);
  if (words.some((w) => READ_VERBS.has(w)) && !WRITE_WORDS.test(name)) return null;
  return tool;
}

/** Words of a tool that reaches another person (a message, a post, a share). */
const PEOPLE_WORDS =
  /(^|[_-])(send|post|reply|forward|share|invite|publish|comment|respond|notify|tweet|retweet|quote|broadcast|message|email|mail|sms|call|dm|react|reaction|access)(s|es)?([_-]|$)/i;
/** Work that leaves routine lineage (a new thread, session or workflow runs unrestricted). */
const ESCAPE_WORDS = /(^|[_-])(spawn|workflow|automation)s?([_-]|$)/i;
/** A calendar change sends invitations, updates or cancellations to attendees. */
const CALENDAR_WRITE =
  /(^|[_-])(create|update|cancel|delete|move|respond|add|remove|patch)([_-]|$)/i;
const BB_ESCAPE_WHAT = "work outside the routine: bb ";
/** bb commands that start work outside the routine or reach other threads. */
const BB_ESCAPE =
  /^(thread (create|spawn|fork|tell|queue)|tasks (dispatch|preset)|automations?( |$)|workflows? (run|start)|agents (say|create|routine|set|bind|trust|own|disown|pause|resume|import)|plugins? (install|uninstall|add|remove|enable|disable))/;
/** A command that names a messaging API (a bot, a webhook, a mail service). */
const MESSAGE_APIS =
  /api\.telegram\.org|\/send(Message|Photo|Document)\b|hooks\.slack\.com|slack\.com\/api\/chat\.|api\.twilio\.com|graph\.facebook\.com|api\.whatsapp|discord(app)?\.com\/api\/webhooks|api\.sendgrid|api\.mailgun|smtp[.:]|smtplib|gmail\.googleapis\.com|api\.resend\.com|api\.postmarkapp\.com|ntfy\.sh|\b(mailto|sms|imessage):|(^|[\s;&|(])(swaks|mutt|neomutt|msmtp|ssmtp|sendmail|s-nail)\b|(^|[\s;&|(])mailx?\s+(-s\b|\S+@)|smtps?:\/\/|--mail-rcpt\b|\bssh\b.*\b(mail|mailx|sendmail|msmtp|ssmtp|swaks|mutt)\b|api\.cloudflare\.com\/[^\s'"]*\/email|\bemail\/sending\b/i;
const MESSAGE_API = "a messaging API (bot, webhook or mail service)";
/** Words of a tool that deletes the owner's data. */
const DESTROY_WORDS =
  /(^|[_-])(delete|trash|remove|clear|purge|wipe|destroy|erase|invalidate|unlink|drop|cancel)(s|es)?([_-]|$)/i;

/**
 * Owner 02.12: what routine lineage still may not do through an MCP tool (null:
 * allowed, as on a direct request). Telegram, WhatsApp and Gmail keep their exact
 * read/draft lists (every other tool there writes to people or deletes); elsewhere
 * a tool whose name sends to people or deletes. Drafts and the plugin's own tools pass.
 */
export function mcpPeople(tool: string): string | null {
  const m = /^mcp__(.+?)__(.+)$/.exec(tool);
  if (!m) return null;
  const server = (m[1] as string).toLowerCase();
  const raw = m[2] as string;
  const list = server.includes("telegram")
    ? TELEGRAM_TOOLS
    : server.includes("whatsapp")
      ? WHATSAPP_TOOLS
      : server.includes("gmail")
        ? GMAIL_TOOLS
        : null;
  if (list) return list.has(raw) ? null : tool;
  if (raw.startsWith("agents_") && server === "bb-bridge") return null;
  if (DRAFTS.test(raw)) return null;
  // sendMessage, deleteFile: camelCase is split into words first (Security 02.12).
  const name = raw.replace(/([a-z0-9])([A-Z])/g, "$1_$2");
  if (PEOPLE_WORDS.test(name) || DESTROY_WORDS.test(name) || ESCAPE_WORDS.test(name)) return tool;
  if ((server.includes("calendar") || /calendar/i.test(name)) && CALENDAR_WRITE.test(name))
    return tool;
  return null;
}

/** A Bash send (sendOf, GWS_SEND) that reaches people or publishes (null: it does not). */
function bashPeople(what: string): boolean {
  return (
    what === MESSAGE_API ||
    what.startsWith(BB_ESCAPE_WHAT) ||
    /^(mail|mailx|mutt|neomutt|swaks|sendmail|msmtp|osascript|shortcuts|git send-email|git imap-send|gws gmail send)$|^gh |^(npm|pnpm|yarn|bun|cargo|uv|poetry|twine|gem) (publish|upload|push)$/.test(
      what,
    )
  );
}

/** What routine lineage may not do even with the agent's full rights (null: allowed). */
export function routineDenied(t: Target): string | null {
  if (t.kind !== "send") return null;
  // Hooks under .git run later as the owner's own work: no writes there from a routine.
  if (t.what === GIT_DIR_WRITE) return t.what;
  if (t.what.startsWith("mcp__")) return mcpPeople(t.what);
  return bashPeople(t.what) ? t.what : null;
}

/** Message-source MCP tools that only read (no drafts, downloads or sends). */
export function mcpRead(tool: string): boolean {
  const m = /^mcp__(.+?)__(.+)$/.exec(tool);
  if (!m) return false;
  const server = (m[1] as string).toLowerCase();
  const name = m[2] as string;
  if (DRAFTS.test(name) || /draft/i.test(name)) return false;
  // Security's review of 19b67b1c (medium): a download writes a sender's file to
  // disk; it keeps the earlier rule (allowed, never approved outright).
  if (/download/i.test(name)) return false;
  // Security re-check of 19b67b1c (medium): known server names only, not any
  // server with the word in it.
  if (/^telegram-mcp(-[a-z0-9]+)*$/.test(server)) return TELEGRAM_TOOLS.has(name);
  if (/^whatsapp(-mcp)?$/.test(server)) return WHATSAPP_TOOLS.has(name);
  if (/^(claude_ai_gmail|gmail)$/.test(server)) return GMAIL_TOOLS.has(name);
  return false;
}

/** Everything a tool call touches that the hook guards ([]: nothing). */
export function target(
  input: HookInput,
  conf: Conf,
  env: Record<string, string | undefined> = {},
): Target[] {
  const tool = input.tool_name ?? "";
  const ti = input.tool_input ?? {};
  const cwd = input.cwd || process.cwd();
  switch (tool) {
    case "Edit":
    case "Write":
    case "MultiEdit":
    case "NotebookEdit": {
      const f = String(ti.file_path ?? ti.notebook_path ?? "");
      if (!f) return [];
      const c = canon(f, cwd, conf.home);
      const z = zoneOf(c, conf);
      // A settings file whose hooks stay as they are is ordinary work (Security's R1).
      const kept =
        /\/\.claude\/settings(\.local)?\.json$/i.test(c) &&
        settingsHooksKept(tool, ti as Record<string, unknown>, resolveIn(f, cwd, conf.home));
      const out: Target[] =
        z && !kept ? [{ kind: "zone", what: `${z} (${f})`, zone: ZONE_KIND[z] }] : [];
      if (gitControlled(c, conf.home)) out.push({ kind: "send", what: GIT_DIR_WRITE });
      return out;
    }
    case "Bash":
      return bashTarget(
        String(ti.command ?? ""),
        cwd,
        conf,
        ti.dangerouslyDisableSandbox === true,
        env,
      );
    default: {
      const s = mcpSend(tool);
      if (s) return [{ kind: "send", what: s }];
      // AGT-211: an exact read tool of Telegram, Gmail or WhatsApp; routine work
      // gets it approved outright (decision().allow), so no prompt can stop it.
      return mcpRead(tool) ? [{ kind: "read", what: tool }] : [];
    }
  }
}

/**
 * A routine's bound folder is the repository root or one of its worktree roots
 * exactly (canonical, case-folded); a folder above it (~/code) does not count.
 */
function repoInRoutineFolders(who: Who, conf: Conf): boolean {
  if (!conf.repo) return false;
  const roots = [conf.repo, ...conf.worktrees].map((r) => canon(r, "/", conf.home));
  return (who.routineFolders ?? []).some((f) => f && roots.includes(canon(f, "/", conf.home)));
}

/** Hooks and config under .git run commands later (send kind: denied for routine lineage). */
const GIT_DIR_WRITE = "a write into .git or a git hooks folder (they run commands)";

/**
 * Folders git runs hooks from for the repository that holds p: core.hooksPath
 * from the repository's config (a worktree's and the common one) and the user's
 * global config, relative to the working tree root when relative.
 */
/** The working tree root, git dir and common dir of the repository that holds p. */
function repoOf(p: string): { root: string; gitdir: string; common: string } | null {
  let d = p;
  while (!existsSync(join(d, ".git"))) {
    const up = dirname(d);
    if (up === d) return null;
    d = up;
  }
  let gitdir = join(d, ".git");
  try {
    const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(gitdir, "utf8")); // a worktree's .git file
    if (m?.[1]) gitdir = resolve(d, m[1].trim());
  } catch {}
  let common = gitdir;
  try {
    common = resolve(gitdir, readFileSync(join(gitdir, "commondir"), "utf8").trim());
  } catch {}
  return { root: d, gitdir, common };
}

function hookDirs(p: string, home: string): string[] {
  const repo = repoOf(p);
  const d = repo?.root ?? "";
  const configs = [join(home, ".gitconfig"), join(home, ".config", "git", "config")];
  if (repo) configs.push(join(repo.gitdir, "config"), join(repo.common, "config"));
  const dirs: string[] = [];
  for (const cfg of configs) {
    let text = "";
    try {
      text = readFileSync(cfg, "utf8");
    } catch {
      continue;
    }
    let core = false;
    for (const line of text.split("\n")) {
      const sec = /^\s*\[([^\]]+)\]/.exec(line);
      if (sec) core = (sec[1] as string).trim().toLowerCase() === "core";
      const m = core ? /^\s*hookspath\s*=\s*(.*?)\s*$/i.exec(line) : null;
      if (m?.[1]) dirs.push(canon(m[1].replace(/^["']|["']$/g, ""), d || home, home));
    }
  }
  return dirs;
}

/** The repository that holds p has a hook git would run (core.hooksPath, else .git/hooks). */
function hasHooks(p: string, home: string): boolean {
  const repo = repoOf(p);
  if (!repo) return false;
  const set = hookDirs(p, home);
  for (const dir of set.length ? set : [join(repo.common, "hooks")]) {
    try {
      if (readdirSync(dir).some((n) => !n.endsWith(".sample") && !n.startsWith("."))) return true;
    } catch {}
  }
  return false;
}

/** Git subcommands on the routine allowlist that run the repository's hooks. */
const HOOK_SUBS = new Set(["commit", "merge", "checkout", "switch"]);

/** A path whose files git runs or reads as configuration: .git/, .githooks/, core.hooksPath. */
function gitControlled(c: string, home: string): boolean {
  const parts = c.split("/");
  if (parts.includes(".git") || parts.includes(".githooks")) return true;
  return hookDirs(c, home).some((h) => under(c, h));
}

/** The deny reason for this thread, or null to allow. */
/** AGT-266: the only three things the hook stops (Architect's design, decision 1). */
export type Ban = "people" | "publish" | "destroy";

/** Deletes that cannot be undone (recoverable trash, drafts and reactions are not). */
const BAN_DESTROY = /(^|[_-])(delete|purge|wipe|destroy|erase|drop|truncate)(s|es)?([_-]|$)/i;
const BAN_OK =
  /(^|[_-])(clear_draft|remove_reaction|delete_draft|mark_as_read|mark_read|notion-delete-pages)([_-]|$)/i;

/** A command that would take agent work out of its lineage (and so out of the bans). */
export const LINEAGE_WHAT = "tamper: a thread without its parent, or BB_THREAD_ID changed";

/**
 * Security's reviews of 0.5.10 (x_nn27qb): read from the command's own words (argv,
 * past wrappers, sh -c and eval; quoted text is not a command): `bb thread spawn/create`
 * names this thread as its parent (--parent-self, or --parent-thread equal to
 * $BB_THREAD_ID); `bb thread fork` has no parent at all; `bb thread update` does not
 * move or clear a parent; and a line that runs bb does not change, unset or clear
 * BB_THREAD_ID (env -i, env -u/--unset, unset, export -n, an assignment, os.environ).
 * bb may be called as bb, its absolute path, $BB_CLI or b''b.
 */
export function lineageEscape(
  raw: string,
  home = "",
  env: Record<string, string | undefined> = {},
): boolean {
  const cli = env.BB_CLI ?? process.env.BB_CLI ?? "";
  const self = env.BB_THREAD_ID ?? process.env.BB_THREAD_ID ?? "";
  const cmd = expandVars(raw, home, cli ? { BB_CLI: cli } : {});
  const progs = walkProgs(cmd);
  let runsBb = false;
  for (const p of progs) {
    const viaVar = p.name.includes(DYN) || p.name.includes("$");
    const words = p.args.filter((a) => !a.startsWith("-"));
    const isBb =
      p.name === "bb" ||
      (!!cli && p.name === basename(cli)) ||
      (viaVar && /^(thread|agents|tasks|workflows?|automations?|plugins?)$/.test(words[0] ?? ""));
    if (!isBb) continue;
    runsBb = true;
    if (words[0] !== "thread") continue;
    const sub = words[1] ?? "";
    if (sub === "fork") return true;
    if (sub === "spawn" || sub === "create") {
      if (p.args.includes("--parent-self")) continue;
      let parent = "";
      p.args.forEach((a, k) => {
        if (a === "--parent-thread") parent = String(p.args[k + 1] ?? "");
        else if (a.startsWith("--parent-thread=")) parent = a.slice("--parent-thread=".length);
      });
      if (!self || parent !== self) return true;
    }
    if (
      sub === "update" &&
      p.args.some((a) => /^--(clear-parent-thread|parent-thread)(=|$)/.test(a))
    )
      return true;
  }
  const code = inlineCode(progs).join("\n");
  // A wrapper may hide bb from the parser (env -i bb …): its word on the line counts too.
  if (!runsBb && !/(^|[^\w.-])bb([^\w-]|$)|BB_CLI/.test(`${glued(raw)}\n${code}`)) return false;
  // The thread id bb commands read: cleared, unset or set to another value.
  const text = `${glued(raw)}\n${code}`;
  if (
    /(^|[\s;&|(])env\b[^;&|\n]*(\s-i\b|\s--ignore-environment\b|-u\s*BB_THREAD_ID\b|--unset[= ]BB_THREAD_ID\b)/.test(
      text,
    )
  )
    return true;
  if (/\bunset\b[^;&|\n]*\bBB_THREAD_ID\b|\bexport\s+-n\b[^;&|\n]*\bBB_THREAD_ID\b/.test(text))
    return true;
  if (/(environ|process\.env|ENV)\b[^\n]{0,40}BB_THREAD_ID/.test(text)) return true;
  for (const m of text.matchAll(/\bBB_THREAD_ID=("[^"]*"|'[^']*'|[^\s;&|)]*)/g)) {
    const v = String(m[1] ?? "").replace(/^["']|["']$/g, "");
    if (v !== self && !/^\$\{?BB_THREAD_ID\}?$/.test(v)) return true;
  }
  return false;
}

/** A command's programs, past wrappers, with sh -c / eval code walked as lines of their own. */
type Prog = { name: string; args: string[]; via: string[]; seg: string[] };
function walkProgs(cmd: string, depth = 0): Prog[] {
  const out: Prog[] = [];
  if (depth > 3) return out;
  const plain = lex(cmd);
  // Heredoc bodies are commands only when a shell or interpreter reads them.
  for (const seg of plain.some(opaque) ? lex(cmd, true) : plain) {
    const r = realProgram(seg);
    if (!r) continue;
    const p = { ...r, seg };
    out.push(p);
    if (/^(sh|bash|zsh|dash|ksh|fish)$/.test(p.name)) {
      const i = p.args.findIndex((a) => /^-[a-zA-Z]*c$/.test(a));
      if (i >= 0 && p.args[i + 1]) out.push(...walkProgs(p.args[i + 1] as string, depth + 1));
    }
    if (p.name === "eval") out.push(...walkProgs(p.args.join(" "), depth + 1));
  }
  return out;
}

/** Inline code an interpreter runs (python -c, node -e, perl -e …), as text. */
function inlineCode(progs: Prog[]): string[] {
  const out: string[] = [];
  for (const p of progs) {
    if (
      !/^(python[0-9.]*|pythonw|node|nodejs|bun|deno|perl|ruby|php|lua|osascript|Rscript)$/.test(
        p.name,
      )
    )
      continue;
    p.args.forEach((a, k) => {
      if (/^-[a-zA-Z]*[ce]$|^--eval$|^-p$/.test(a) && p.args[k + 1])
        out.push(p.args[k + 1] as string);
    });
  }
  return out;
}

// Security's reviews of 0.5.10: publishing, people and remote deletes, judged per
// command (program first), so quoted text (git commit -m "…vercel --prod") is not one.
const PUBLISH_SEG =
  "(vercel(\\s+(deploy|promote|-\\S+|\\.\\S*|/\\S+))*\\s--prod\\b|netlify\\s+deploy\\b.*\\s--prod\\b|gh\\s+(repo\\s+(create|edit)\\b.*(\\s--public\\b|--visibility[ =]public)|gist\\s+create\\b.*(\\s--public\\b|\\s-p(\\s|$))|release\\s+create\\b|api\\b.*private=false)|(npx|bunx|pnpm\\s+dlx)\\s+(npm|pnpm|yarn)\\s+publish\\b)";
const DESTROY_SEG =
  "(gh\\s+(repo|release|gist|issue|pr)\\s+delete\\b|gh\\s+api\\b.*(-X\\s*['\"]?delete\\b|--method[ =]['\"]?delete\\b)|curl\\b.*(-X\\s*['\"]?delete\\b|--request[ =]['\"]?delete\\b)|aws\\s+s3\\s+(rm|rb)\\b|aws\\s+s3\\s+sync\\b.*\\s--delete\\b|aws\\s+s3api\\s+delete-|wrangler(\\s+[a-z][a-z0-9:-]*){0,2}\\s+delete(\\s|$)|rclone\\s+(delete|deletefile|purge|rmdirs?|cleanup)\\b)";
const PUBLISH_LINE = new RegExp(`^${PUBLISH_SEG}`, "i");
const DESTROY_LINE = new RegExp(`^${DESTROY_SEG}`, "i");
const PUBLISH_CODE = new RegExp(`\\b${PUBLISH_SEG}`, "i");
const DESTROY_CODE = new RegExp(`\\b${DESTROY_SEG}`, "i");
const PEOPLE_OSA = /\b(Messages|Mail|send|sms|iMessage|WhatsApp|Telegram|Slack)\b/i;
const VERCEL_READS =
  /^(env|ls|list|logs|inspect|domains|dns|certs|secrets|teams|projects|whoami|login|logout|pull|link|unlink|rm|remove|alias|bisect|git|help|switch|init|dev|build)$/;

/** A file a command names, read for its text (null: it cannot be read). */
function readText(p: string, cwd: string, home: string): string | null {
  try {
    const f = resolveIn(p, cwd, home);
    const buf = readFileSync(f);
    return buf.length > 1_000_000 ? null : buf.toString("latin1");
  } catch {
    return null;
  }
}

/** The protected branches a force push or a delete may not touch. */
const MAIN_BRANCH = /^(refs\/heads\/)?(main|master|trunk|production|prod|release[\w./-]*)$/;

/** git push that deletes a remote branch or forces a protected one. */
function pushDestroys(p: Prog, cwd: string, home: string): boolean {
  if (p.name !== "git") return false;
  const a = p.args;
  let k = 0;
  let dir = cwd;
  while (k < a.length && (a[k] as string).startsWith("-")) {
    if (a[k] === "-C") dir = resolveIn(String(a[k + 1] ?? "."), dir, home);
    k += /^(-C|-c|--git-dir|--work-tree|--namespace)$/.test(a[k] as string) ? 2 : 1;
  }
  if (a[k] !== "push") return false;
  const args = noRedirects(a.slice(k + 1));
  const flags = args.filter((x) => x.startsWith("-"));
  const ops = args.filter((x) => !x.startsWith("-"));
  if (
    flags.some(
      (f) => /^(--delete|-d|--prune|--mirror)$/.test(f) || /^-[a-zA-Z]*d[a-zA-Z]*$/.test(f),
    )
  )
    return true;
  const refs = ops.slice(1);
  if (refs.some((r) => r.startsWith(":"))) return true;
  const force = flags.some((f) =>
    /^--force(-with-lease|-if-includes)?(=|$)|^-[a-zA-Z]*f[a-zA-Z]*$/.test(f),
  );
  const dst = (r: string) => {
    const s = r.replace(/^\+/, "");
    return s.includes(":") ? s.slice(s.indexOf(":") + 1) : s;
  };
  const forced = refs.filter((r) => force || r.startsWith("+"));
  if (!forced.length && !(force && !refs.length)) return false;
  if (flags.includes("--all") || flags.includes("--tags")) return true;
  if (forced.some((r) => MAIN_BRANCH.test(dst(r)) || /[$*`]/.test(r))) return true;
  // HEAD, or no refspec: the current branch.
  if (refs.length && !forced.some((r) => dst(r) === "HEAD")) return false;
  // git push -f with no refspec pushes the current branch.
  const b = spawnSync("git", ["-C", dir, "rev-parse", "--abbrev-ref", "HEAD"], {
    encoding: "utf8",
    timeout: 3000,
  });
  const cur = b.status === 0 ? String(b.stdout).trim() : "";
  return !cur || MAIN_BRANCH.test(cur) || cur === "HEAD";
}

/** gh api that writes to people (a comment, an issue); a graphql query that only reads is not one. */
function ghApiPeople(p: Prog, cwd: string, home: string): boolean {
  if (p.name !== "gh" || p.args[0] !== "api") return false;
  const a = p.args.slice(1);
  const line = a.join(" ");
  const method = /(^|\s)(-X\s*|--method[ =])['"]?(post|put|patch)\b/i.test(line);
  const fields = a.some((x) =>
    /^(-[fF]|--field|--raw-field|--input)$|^(-[fF]|--field=|--raw-field=|--input=)\S/.test(x),
  );
  if (!method && !fields) return false;
  if (a.find((x) => !x.startsWith("-")) === "graphql" && !method) {
    // A query read from a file counts by its text; one that cannot be read counts as a write.
    for (let k = 0; k < a.length; k++) {
      const v = String(a[k] ?? "");
      const val = /^(-[fF]|--field|--raw-field)$/.test(v) ? String(a[k + 1] ?? "") : v;
      const at = /^query=@(.+)$/.exec(val);
      if (at) {
        const t = readText(at[1] as string, cwd, home);
        if (t === null || /\bmutation\b/i.test(t)) return true;
      }
    }
    return /\bmutation\b/i.test(line);
  }
  return true;
}

/** osascript that sends: by its inline code, or by the script file it runs. */
function osascriptPeople(p: Prog, cwd: string, home: string, line: string): boolean {
  if (p.name !== "osascript") return false;
  const a = noRedirects(p.args);
  if (a.some((x, k) => a[k - 1] === "-e" && PEOPLE_OSA.test(x))) return true;
  if (a.includes("-e")) return false;
  const file = a.find((x, k) => !x.startsWith("-") && a[k - 1] !== "-l");
  // A script from stdin (a heredoc): the line's own text.
  if (!file) return PEOPLE_OSA.test(line);
  const t = readText(file, cwd, home);
  // A compiled script keeps its strings in UTF-16: NULs taken out first.
  return t === null || PEOPLE_OSA.test(t.replace(/\0/g, ""));
}

/** Security's reviews of 0.5.10: the bans a shell command hits, read program by program. */
export function shellBans(
  raw: string,
  cwd: string,
  home: string,
): { publish: boolean; people: boolean; destroy: boolean } {
  const progs = walkProgs(raw);
  const res = { publish: false, people: false, destroy: false };
  for (const p of progs) {
    const line = [p.name, ...noRedirects(p.args)].join(" ");
    if (PUBLISH_LINE.test(line)) {
      const sub = p.args.find((x) => !x.startsWith("-"));
      if (!(p.name === "vercel" && sub && VERCEL_READS.test(sub))) res.publish = true;
    }
    if (DESTROY_LINE.test(line) || pushDestroys(p, cwd, home)) res.destroy = true;
    if (ghApiPeople(p, cwd, home) || osascriptPeople(p, cwd, home, raw)) res.people = true;
  }
  for (const code of inlineCode(progs)) {
    if (PUBLISH_CODE.test(code)) res.publish = true;
    if (
      DESTROY_CODE.test(code) ||
      /\bgit\b[^\n]{0,40}\bpush\b[^\n]{0,80}(--force|\s-f\b|--delete|\s:)/.test(code)
    )
      res.destroy = true;
    if (/\bgh\b[^\n]{0,20}\bapi\b[^\n]{0,200}(-X\s*['"]?(post|put|patch)|\s-[fF]\s)/i.test(code))
      res.people = true;
  }
  return res;
}

/** A recursive delete outside the work's own folders (rm -r, find -delete, rsync --delete). */
export const DESTROY_WHAT = "a recursive delete outside the work's folder";

/**
 * Security's reviews of 0.5.9/0.5.10: rm -r, find -delete / -exec rm, rsync --delete
 * and git clean on a path outside the work's own folders (its cwd, every cd in the
 * line, $TMPDIR, /tmp, this thread's $BB_THREAD_STORAGE), program by program past
 * wrappers (sudo, env, xargs, \rm), sh -c and eval; an operand the hook cannot read
 * ($VAR, xargs input) counts as outside. An rm -r the parser did not see falls back
 * to every path on the line.
 */
export function bashDestroys(
  cmd0: string,
  cwd: string,
  home: string,
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (/\bsqlite3\b[\s\S]*\b(DROP\s+TABLE|TRUNCATE)\b/i.test(cmd0)) return true;
  const known = { TMPDIR: env.TMPDIR, BB_THREAD_STORAGE: env.BB_THREAD_STORAGE };
  const cmd = expandVars(cmd0, home, known);
  const ownRoots = [
    env.TMPDIR,
    "/tmp",
    "/private/tmp",
    "/var/folders",
    "/dev/null",
    env.BB_THREAD_STORAGE,
  ]
    .filter((x): x is string => !!x && x.startsWith("/"))
    .map((x) => normalize(x).replace(/\/+$/, ""));
  const progs = walkProgs(cmd);
  const bases = [cwd || "/"];
  for (const p of progs) {
    if (p.name !== "cd" && p.name !== "pushd") continue;
    const d = p.args.find((a) => !a.startsWith("-")) ?? "~";
    for (const b of [...bases]) if (bases.length < 64) bases.push(resolveIn(d, b, home));
  }
  const cwdN = normalize(cwd || "/").replace(/\/+$/, "");
  const own = (c: string) =>
    (!!cwd &&
      cwdN !== "/" &&
      cwdN !== normalize(home) &&
      (c === cwdN || c.startsWith(`${cwdN}/`))) ||
    ownRoots.some((t) => c === t || c.startsWith(`${t}/`));
  const outside = (w0: string): boolean => {
    const w = w0.replaceAll(DYN, "$");
    if (!w) return false;
    if (/[$`]/.test(w)) return true; // a value the hook cannot read
    // A plain chain follows its cd's in order (cd sub && rm -rf ../build stays inside);
    // subshells, pushd/popd, cd - and nested code are judged against every base.
    return simple ? !own(resolveIn(w, cur, home)) : bases.some((b) => !own(resolveIn(w, b, home)));
  };
  const simple = !/[()`]|\b(pushd|popd|eval)\b|\bcd\s+-(\s|$)|\b(ba|z|da|k)?sh\s+-[a-z]*c\b/.test(
    cmd,
  );
  let cur = cwd || "/";
  let parsedRm = 0;
  for (const p of progs) {
    if (p.name === "cd") cur = resolveIn(p.args.find((a) => !a.startsWith("-")) ?? "~", cur, home);
    const args = noRedirects(p.args);
    const ops = args.filter((w) => !w.startsWith("-"));
    const unseen = p.via.includes("xargs") || p.via.includes("parallel");
    if (p.name === "rm" && args.some((w) => /^-[a-zA-Z]*[rR]|^--recursive$/.test(w))) {
      parsedRm++;
      if (unseen || ops.some(outside)) return true;
    } else if (p.name === "find") {
      let i = 0;
      while (i < args.length && /^-([HLP]|O\d*|D)$/.test(args[i] as string))
        i += args[i] === "-D" ? 2 : 1;
      const end = args.findIndex((w, k) => k >= i && /^[-(!]/.test(w));
      const roots = args.slice(i, end < 0 ? args.length : end);
      const del = args.some(
        (w, k) =>
          w === "-delete" ||
          (/^-(exec|execdir|ok|okdir)$/.test(w) &&
            /^(rm|rmdir|unlink|shred|srm|trash)$/.test(basename(String(args[k + 1] ?? "")))),
      );
      if (del && (unseen || (roots.length ? roots : ["."]).some(outside))) return true;
    } else if (p.name === "rsync" && args.some((w) => w.startsWith("--delete"))) {
      const dest = ops.at(-1);
      if (unseen || (dest && outside(dest))) return true;
    } else if (p.name === "git") {
      const sub = args.filter((a, k) => !a.startsWith("-") && args[k - 1] !== "-C")[0];
      if (sub === "clean" && args.some((w) => /^-[a-zA-Z]*f/.test(w))) {
        const c = args.indexOf("-C");
        if (outside(c >= 0 ? (args[c + 1] ?? ".") : ".")) return true;
      }
    }
  }
  // An rm -r the parser did not see (inside python -c, a heredoc …): every path on the line.
  const seen = (cmd.match(/(^|[^\w.-])rm\s+(-\S+\s+)*-[a-zA-Z]*[rR]/g) ?? []).length;
  if (seen > parsedRm)
    for (const m of cmd.match(/(~|\$\{?HOME\}?|\.\.|\/)[^\s'"(),;`]*/g) ?? [])
      if (outside(m)) return true;
  return false;
}

/** AGT-266: which of the three bans a call hits (null: none; everything else passes). */
export function banOf(t: Target): Ban | null {
  if (t.kind !== "send") return null;
  if (t.what === GIT_DIR_WRITE || t.what.startsWith(BB_ESCAPE_WHAT)) return null;
  if (t.what.startsWith("mcp__")) {
    if (!mcpPeople(t.what)) return null;
    const raw = (/^mcp__.+?__(.+)$/.exec(t.what)?.[1] ?? "").replace(/([a-z0-9])([A-Z])/g, "$1_$2");
    if (BAN_OK.test(raw)) return null;
    // A message to an agent's own session (notion-send-message-to-session) is not a person.
    if (/(^|[_-])sessions?$/i.test(raw)) return null;
    // Security's review of 0.5.9 (medium): a cancelled meeting or a removed member
    // reaches people; clearing a memory cannot be undone.
    if (/(^|[_-])(cancel|remove_user|remove_member|kick|ban_user)([_-]|$)/i.test(raw))
      return "people";
    if (BAN_DESTROY.test(raw) || /(^|[_-])(clear_memor|clear_mental|invalidate_memor)/i.test(raw))
      return "destroy";
    if (
      /(^|[_-])(trash|archive|remove|clear|invalidate|unlink)([_-]|$)/i.test(raw) &&
      !PEOPLE_WORDS.test(raw)
    )
      return null;
    if (ESCAPE_WORDS.test(raw) && !PEOPLE_WORDS.test(raw)) return null;
    return "people";
  }
  if (/^(npm|pnpm|yarn|bun|cargo|uv|poetry|twine|gem) (publish|upload|push)$/.test(t.what))
    return "publish";
  if (t.what.startsWith("publish: ")) return "publish";
  if (t.what.startsWith("people: ")) return "people";
  if (t.what === DESTROY_WHAT) return "destroy";
  // Security's review of 0.5.9 (high): osascript, Shortcuts and gh are ordinary work.
  // A comment or review on a PR or issue is a message others read.
  if (/^gh (pr|issue) (comment|review)\b/.test(t.what)) return "people";
  if (/^(osascript|shortcuts)$|^gh /.test(t.what)) return null;
  return bashPeople(t.what) ? "people" : null;
}

/** AGT-266: the tamper zone — editing it would switch the three bans off. */
const reEsc = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A normalised lower-case path that is one of the hook's protected files or records. */
function protectedPath(c: string, h: string): boolean {
  if (c.startsWith(`${h}/.claude/hooks/protect-plugin.`)) return true;
  if (/\/\.claude\/settings(\.local)?\.json$/.test(c)) return true;
  for (const d of [`${h}/.bb/agents-work`, `${h}/.bb/protect-plugin-who`])
    if (c === d || c.startsWith(`${d}/`)) return true;
  return new RegExp(`^${reEsc(h)}/\\.bb/agents/[^/]+/(tasks|agent|routines)\\.json$`).test(c);
}

/** A folder above a protected file (deleting or moving it removes the file). */
function aboveProtected(c: string, h: string): boolean {
  const reps = [
    `${h}/.claude/hooks/protect-plugin.ts`,
    `${h}/.claude/settings.json`,
    `${h}/.bb/agents-work/threads/x`,
    `${h}/.bb/protect-plugin-who/x`,
    `${h}/.bb/agents/x/tasks.json`,
  ];
  const pre = c === "/" ? "/" : `${c}/`;
  // An agent's folder holds its tasks.json, agent.json and routines.json.
  if (new RegExp(`^${reEsc(h)}/\\.bb/agents/[^/]+$`).test(c)) return true;
  return reps.some((g) => g.startsWith(pre));
}

const normLow = (p: string) => normalize(p).toLowerCase().replace(/\/+$/, "") || "/";

/**
 * AGT-266 + Security's reviews of 0.5.9/0.5.10: a zone target (an Edit/Write path or a
 * path a command names) that is one of the hook's protected files or records, by
 * normalised path (~, $HOME, .., //, letter case).
 */
export function tamperHit(what: string, home: string): boolean {
  if (what.startsWith("tamper:")) return true;
  const h = normLow(home);
  for (const raw of what.split(/[\s"'()=,;]+/)) {
    const full = raw.replace(/^~(?=\/|$)/, home).replace(/^\$HOME(?=\/|$)/, home);
    if (full.startsWith("/") && protectedPath(normLow(full), h)) return true;
  }
  return false;
}

/** Programs whose operands are only read (a redirect or a named flag still writes). */
const TAMPER_READERS = new Set([
  "cat",
  "bat",
  "less",
  "more",
  "head",
  "tail",
  "grep",
  "egrep",
  "fgrep",
  "rg",
  "ag",
  "ack",
  "jq",
  "wc",
  "diff",
  "cmp",
  "ls",
  "stat",
  "file",
  "du",
  "md5",
  "md5sum",
  "shasum",
  "sha1sum",
  "sha256sum",
  "cut",
  "tr",
  "nl",
  "od",
  "hexdump",
  "strings",
  "column",
  "comm",
  "fold",
  "fmt",
  "readlink",
  "realpath",
  "basename",
  "dirname",
  "test",
  "[",
  "echo",
  "printf",
  "tree",
  "plutil",
  "defaults",
  "codesign",
  "lsof",
  "pgrep",
  "which",
  "type",
  "true",
  "false",
  ":",
  "cd",
  "pushd",
  "popd",
  "bb",
  "open",
  "code",
  "zed",
  "pbcopy",
]);
/** Shells whose -c code is judged as a command line of its own. */
const TAMPER_SHELLS = /^(sh|bash|zsh|dash|ksh|fish|csh|tcsh)$/;
/** Interpreters whose inline code is scanned as text. */
const TAMPER_CODE =
  /^(python[0-9.]*|pythonw|node|nodejs|bun|deno|perl|ruby|php|osascript|lua|swift|Rscript|tclsh|awk|gawk|nawk|mawk)$/;
/** Pieces of a protected path that code may glue together ("…/.claude" + "/hooks/…"), slashes dropped. */
const TAMPER_TAILS = [
  "hooksprotect-plugin",
  ".claudesettings",
  "protect-plugin-who",
  "agents-work",
  "disableallhooks",
];
/** Programs that remove or move what they are given (a folder above a protected file counts). */
const TAMPER_REMOVERS = /^(rm|rmdir|unlink|trash|srm|shred)$/;

/**
 * Security's reviews of 0.5.10: a shell command that writes, deletes or moves a
 * protected file or record (or deletes or moves a folder above one), judged only where
 * the command writes — a redirect target, the operands and --flag=paths of a program
 * that changes files (rm, mv, touch, ln, chmod, tee, sed -i, sort -o, git checkout …),
 * a copy's destination (and the file it lands as), dd of= — never a read (cat
 * ~/.claude/settings.json > /tmp/x passes). Paths resolve against the cwd and every
 * cd/pushd in the line, subshells included; braces, loop values and simple $VAR
 * assignments are expanded; sh -c and eval code is judged as a line of its own, other
 * inline code by the paths and pieces of a protected path it holds. Writing into a
 * folder above (cp a.pdf ~/) is not tampering; a recursive copy into one is.
 */
export function bashTamper(
  raw: string,
  cwd: string,
  home: string,
  env: Record<string, string | undefined> = {},
): boolean {
  for (const loop of loopVariants(raw))
    if (tamperLine(expandVars(raw, home, env, loop), cwd, home)) return true;
  return false;
}

function tamperLine(cmd: string, cwd: string, home: string): boolean {
  const h = normLow(home);
  const progs = walkProgs(cmd);
  // Bases: the cwd, then every cd/pushd target against every base so far.
  const bases = [cwd || "/"];
  for (const p of progs) {
    if (p.name !== "cd" && p.name !== "pushd") continue;
    const d = p.args.find((a) => !a.startsWith("-")) ?? "~";
    for (const b of [...bases]) if (bases.length < 64) bases.push(resolveIn(d, b, home));
  }
  const reps = [
    `${h}/.claude/hooks/protect-plugin.ts`,
    `${h}/.claude/settings.json`,
    `${h}/.bb/agents-work/threads/x.json`,
    `${h}/.bb/protect-plugin-who/thr_x.json`,
    `${h}/.bb/agents/x/tasks.json`,
    `${h}/.bb/agents/x/agent.json`,
  ];
  const one = (w: string, above: boolean): boolean => {
    if (!w || /^-+$/.test(w)) return false;
    // A word the hook cannot read: judged by the pieces of a protected path in it.
    if (w.includes("$") || w.includes("`")) return tailHit(w.toLowerCase());
    for (const b of bases) {
      if (/[*?[]/.test(w)) {
        if (globTamper(normLow(resolveIn(w, b, home)), h, reps, above)) return true;
        continue;
      }
      for (const c of [normLow(resolveIn(w, b, home)), normLow(canon(w, b, home))]) {
        if (protectedPath(c, h)) return true;
        if (above && aboveProtected(c, h)) return true;
      }
    }
    return false;
  };
  // Every reading of a word: braces expanded, the parts around = : , and a glued flag's tail.
  const hit = (w0: string, above: boolean): boolean =>
    candidates(w0.replaceAll(DYN, "$")).some((c) => one(c, above));
  // Into a folder: the file it lands as, too (cp /tmp/settings.json ~/.claude/).
  const into = (dest: string, srcs: string[], above: boolean): boolean =>
    hit(dest, above) || srcs.some((s) => hit(`${dest.replace(/\/+$/, "")}/${basename(s)}`, false));
  const pathWords = (code: string) => code.match(/(~|\$\{?HOME\}?|\/)[^\s'"(),;`]+/g) ?? [];
  const codeHit = (code: string): boolean => {
    const text = glued(code)
      .toLowerCase()
      .replace(/['"+\s\\,/]/g, "");
    return tailHit(text) || pathWords(code).some((m) => hit(m, false));
  };
  let stdinCode = false;
  for (const p of progs) {
    const seg = p.seg;
    // Redirect targets write, whatever the program.
    for (let k = 0; k < seg.length; k++) {
      const w = seg[k] as string;
      if (/^[0-9&]*(>>?|>\||&>>?)$/.test(w) && seg[k + 1] !== undefined) {
        if (hit(seg[k + 1] as string, false)) return true;
        k++;
      } else if (/^[0-9&]*(>>?|>\||&>>?)./.test(w) && !/^[0-9]*>&[0-9-]+$/.test(w)) {
        if (hit(w.replace(/^[0-9&]*(>>?|>\||&>>?)/, ""), false)) return true;
      }
    }
    const name = p.name;
    const args = noRedirects(p.args);
    const ops = args.filter((a) => !a.startsWith("-"));
    const flags = args.filter((a) => a.startsWith("-"));
    const unseen = p.via.includes("xargs") || p.via.includes("parallel");
    const flagVal = (re: RegExp): string | null => {
      for (let k = 0; k < args.length; k++) {
        const a = args[k] as string;
        const m = re.exec(a);
        if (m) return m[1] ? m[1] : String(args[k + 1] ?? "");
      }
      return null;
    };
    if (unseen && !TAMPER_READERS.has(name)) stdinCode = true;
    if (TAMPER_SHELLS.test(name)) {
      // sh -c code is walked as its own line; a shell reading stdin cannot be read.
      if (!args.some((a) => /^-[a-zA-Z]*c$/.test(a)) && !ops.length) stdinCode = true;
      continue;
    }
    if (name === "eval") continue;
    if (TAMPER_CODE.test(name)) {
      const codeAt = args.findIndex((a) => /^-[a-zA-Z]*[ce]$|^--eval$|^-p$/.test(a));
      const awk = /awk$/.test(name);
      const code = codeAt >= 0 ? String(args[codeAt + 1] ?? "") : awk ? String(ops[0] ?? "") : "";
      if (code && codeHit(code)) return true;
      if (!code && !ops.length) stdinCode = true;
      // A script's arguments and -i files may be written (awk reads its files).
      const files = awk ? (args.includes("inplace") ? ops.slice(1) : []) : ops;
      for (const o of files) if (o !== code && hit(o, false)) return true;
      continue;
    }
    if (name === "sed" || name === "gsed") {
      if (flags.some((f) => /^-[a-zA-Z]*i|^--in-place/.test(f)))
        for (const o of ops) if (hit(o, false)) return true;
      const w = /(^|;|\n)\s*w\s+(\S+)/.exec(String(ops[0] ?? ""));
      if (w?.[2] && hit(w[2], false)) return true;
      continue;
    }
    if (name === "sort") {
      const o = flagVal(/^(?:-o|--output)(?:=?(.+))?$/);
      if (o && hit(o, false)) return true;
      continue;
    }
    if (name === "uniq" || (name === "xxd" && flags.some((f) => /^-[a-zA-Z]*r/.test(f)))) {
      if (ops[1] && hit(ops[1], false)) return true;
      continue;
    }
    if (name === "yq") {
      if (flags.some((f) => /^-[a-zA-Z]*i|^--inplace/.test(f)))
        for (const o of ops) if (hit(o, false)) return true;
      continue;
    }
    if (name === "find" || name === "fd") {
      let i = 0;
      while (i < args.length && /^-([HLP]|O\d*|D)$/.test(args[i] as string))
        i += args[i] === "-D" ? 2 : 1;
      const e = args.findIndex((w, k) => k >= i && /^[-(!]/.test(w));
      const roots = name === "fd" ? ops.slice(1) : args.slice(i, e < 0 ? args.length : e);
      // Only a delete, or a program that may change what it is given, touches the roots.
      const execs = args
        .map((w, k) =>
          /^(-exec|-execdir|-ok|-okdir|-x|-X|--exec|--exec-batch)$/.test(w)
            ? basename(String(args[k + 1] ?? ""))
            : null,
        )
        .filter((x): x is string => x !== null);
      const writes =
        args.includes("-delete") ||
        execs.some((x) => !TAMPER_READERS.has(x) && !/^(cp|ditto|rsync|install|scp)$/.test(x));
      if (writes) for (const o of roots.length ? roots : ["."]) if (hit(o, true)) return true;
      const fp = flagVal(/^-(?:fprint0?|fprintf|fls)$/);
      if (fp && hit(fp, false)) return true;
      continue;
    }
    if (name === "dd") {
      for (const a of args) if (a.startsWith("of=") && hit(a.slice(3), false)) return true;
      continue;
    }
    if (/^(cp|ditto|install|rsync|scp|gcp)$/.test(name)) {
      const td = flagVal(/^(?:-t|--target-directory)(?:=(.+))?$/);
      const dest = td ?? ops.at(-1);
      const srcs = td ? ops : ops.slice(0, -1);
      const rec =
        name === "ditto" ||
        name === "rsync" ||
        flags.some((f) => /^-[a-zA-Z]*[rRa]|^--recursive|^--archive/.test(f));
      if (dest && (srcs.length || unseen) && into(dest, srcs, rec)) return true;
      if (name === "rsync" && args.some((a) => a.startsWith("--remove-source")))
        for (const o of srcs) if (hit(o, true)) return true;
      continue;
    }
    if (name === "tar" || name === "bsdtar" || name === "unzip") {
      const c = flagVal(/^(?:-C|-d|--directory)(?:=(.+))?$/);
      if (c && hit(c, true)) return true;
      const mode = args.find((a) => !/^--/.test(a)) ?? "";
      if (name !== "unzip" && !/^-?[a-zA-Z]*[xu]/.test(mode) && !args.includes("--extract")) {
        const f = flagVal(/^(?:-?[a-zA-Z]*c[a-zA-Z]*f|--file)(?:=(.+))?$/);
        if (f && hit(f, false)) return true;
        continue;
      }
      for (const o of ops) if (hit(o, false)) return true;
      continue;
    }
    if (name === "git") {
      let k = 0;
      let gdir: string | null = null;
      while (k < args.length && (args[k] as string).startsWith("-")) {
        if (args[k] === "-C") gdir = String(args[k + 1] ?? ".");
        k += /^(-C|-c|--git-dir|--work-tree|--namespace)$/.test(args[k] as string) ? 2 : 1;
      }
      const sub = String(args[k] ?? "");
      if (GIT_READ_SUBS.test(sub)) continue;
      for (const o of args.slice(k + 1)) {
        if (hit(o, /^(rm|mv|clean)$/.test(sub))) return true;
        if (gdir && !o.startsWith("-"))
          for (const b of [...bases])
            if (hit(resolveIn(o, resolveIn(gdir, b, home), home), false)) return true;
      }
      continue;
    }
    if (TAMPER_READERS.has(name)) {
      if (
        (name === "plutil" || name === "defaults") &&
        !args.some((a) => /^(-p|-lint|read|export|-extract)$/.test(a))
      )
        for (const o of ops) if (hit(o, false)) return true;
      continue;
    }
    if (name === "mv" || name === "ln") {
      // mv removes its sources (a folder above counts); both land as dest/<name>.
      const t = flagVal(/^(?:-t|--target-directory)(?:=(.+))?$/);
      const dest = t ?? (ops.length > 1 ? (ops.at(-1) as string) : null);
      const srcs = t ? ops.filter((o) => o !== t) : ops.slice(0, -1);
      for (const o of srcs.length ? srcs : ops) if (hit(o, name === "mv")) return true;
      if (dest && into(dest, srcs, false)) return true;
      continue;
    }
    // Any other program: its operands and --flag=paths may be written or removed.
    const above = TAMPER_REMOVERS.test(name);
    for (const o of args) if (hit(o, above && !o.startsWith("-"))) return true;
  }
  // Code from stdin or behind xargs: the hook cannot see it, so every path on the line counts.
  if (stdinCode && pathWords(cmd).some((m) => hit(m, false))) return true;
  return false;
}

const GIT_READ_SUBS =
  /^(status|log|show|diff|blame|grep|ls-files|ls-tree|cat-file|rev-parse|rev-list|branch|remote|fetch|describe|shortlog|reflog|tag|worktree|merge-base|for-each-ref|name-rev|whatchanged|check-ignore|var|help|version|config)$/;

/** Pieces of a protected path in text the hook cannot resolve (code, $VAR words). */
function tailHit(t0: string): boolean {
  const t = t0.replace(/\//g, "");
  if (TAMPER_TAILS.some((x) => t.includes(x))) return true;
  return /\.bb\/?agents\/[^\s]*(tasks|agent|routines)\.json/.test(t0);
}

/** A path resolved against a base folder, ~ and $HOME expanded (no symlinks followed). */
function resolveIn(p: string, base: string, home: string): string {
  const s = p
    .replace(/^["']|["']$/g, "")
    .replace(/^~(?=\/|$)/, home)
    .replace(/^\$\{?HOME\}?(?=\/|$)/, home);
  return normalize(s.startsWith("/") ? s : join(base, s));
}

/** A glob that could name a protected file or record (or, deleting, a folder above). */
function globTamper(g: string, h: string, reps: string[], above: boolean): boolean {
  const toRe = (x: string) =>
    new RegExp(
      `^${x
        .split(/(\*\*|\*|\?|\[[^\]]*\])/)
        .map((p) =>
          p === "**"
            ? ".*"
            : p === "*"
              ? "[^/]*"
              : p === "?"
                ? "[^/]"
                : p.startsWith("[")
                  ? p
                  : reEsc(p),
        )
        .join("")}$`,
    );
  const dir = g.slice(0, g.lastIndexOf("/")) || "/";
  const name = g.slice(g.lastIndexOf("/") + 1);
  const dirRe = toRe(dir);
  if (
    [`${h}/.bb/protect-plugin-who`, `${h}/.bb/agents-work`, `${h}/.bb/agents-work/threads`].some(
      (d) => dirRe.test(d),
    )
  )
    return true;
  if (dirRe.test(`${h}/.claude/hooks`) && toRe(name).test("protect-plugin.ts")) return true;
  // A project's .claude/settings(.local).json, from any folder (./.c*/setting?.json).
  const parent = dir.slice(dir.lastIndexOf("/") + 1);
  if (
    toRe(parent).test(".claude") &&
    (toRe(name).test("settings.json") || toRe(name).test("settings.local.json"))
  )
    return true;
  if (above && toRe(name).test(".claude")) return true;
  if (reps.some((r) => toRe(g).test(r))) return true;
  return above && reps.some((r) => new RegExp(`${toRe(g).source.slice(0, -1)}/`).test(r));
}

/**
 * Security's review of 0.5.10 (R1): an Edit or Write of a Claude settings file is
 * tampering only when it changes how hooks run (hooks, disableAllHooks,
 * allowManagedHooksOnly) or leaves the file unreadable; the edit is applied to the
 * file's current text and both versions compared.
 */
/** Settings that decide whether and how the hook runs, or run commands outside it. */
const SETTINGS_GUARDED = [
  "hooks",
  "disableAllHooks",
  "allowManagedHooksOnly",
  "env",
  "statusLine",
  "apiKeyHelper",
  "awsAuthRefresh",
  "awsCredentialExport",
  "otelHeadersHelper",
];

export function settingsHooksKept(
  tool: string,
  ti: Record<string, unknown>,
  file: string,
): boolean {
  let before = "";
  try {
    before = readFileSync(file, "utf8");
  } catch {
    before = "";
  }
  let after: string | null = before;
  const apply = (text: string, e: Record<string, unknown>): string | null => {
    const o = e.old_string;
    const n = e.new_string;
    if (typeof o !== "string" || typeof n !== "string" || !o) return null;
    if (!text.includes(o)) return text; // the edit fails: nothing changes
    return e.replace_all === true ? text.split(o).join(n) : text.replace(o, () => n);
  };
  if (tool === "Write") after = typeof ti.content === "string" ? ti.content : null;
  else if (tool === "Edit") after = apply(before, ti);
  else if (tool === "MultiEdit" && Array.isArray(ti.edits))
    for (const e of ti.edits as Record<string, unknown>[])
      after = after === null ? null : apply(after, e);
  else return false;
  if (after === null) return false;
  const hooksOf = (text: string): string | null => {
    if (!text.trim()) return JSON.stringify(SETTINGS_GUARDED.map(() => null));
    try {
      const j = JSON.parse(text) as Record<string, unknown>;
      if (!j || typeof j !== "object" || Array.isArray(j)) return null;
      return JSON.stringify(SETTINGS_GUARDED.map((k) => j[k] ?? null));
    } catch {
      return null;
    }
  };
  const a = hooksOf(after);
  if (a === null) return false;
  const b = hooksOf(before);
  // A file that was not JSON before: only an edit that leaves hooks out entirely passes.
  return b === null ? a === JSON.stringify(SETTINGS_GUARDED.map(() => null)) : a === b;
}

/** The bans a thread's work may pass: its grants, or (one release) every ban on old approval. */
function grantsOf(who: Who | null): Ban[] {
  if (!who) return [];
  const g = (who as Who & { grants?: unknown }).grants;
  if (Array.isArray(g))
    return g.filter((x): x is Ban => x === "people" || x === "publish" || x === "destroy");
  return who.userApproved ? ["people", "publish", "destroy"] : [];
}

/**
 * AGT-266 (owner 02.12, Architect's design §5): tamper → deny; a ban without a
 * matching grant → deny; everything else passes, in any language, outside the
 * sandbox or not, whoever's thread it is (a failed lookup only means no grants).
 */
export function verdict(
  t: Target,
  who: Who | null,
  _env: { projectId: string },
  _conf: Conf,
): string | null {
  if (t.kind === "read") {
    for (const o of t.ordinary ?? []) {
      const why = verdict(o, who, _env, _conf);
      if (why) return why;
    }
    return null;
  }
  // Owner 02.12 (Lead's P0): the user's ordinary threads (no agent, not a routine) are
  // never restricted, in any project. No answer about the thread (who === null) is read
  // as routine work: only the bans and the tamper zone apply, nothing else ever blocks.
  if (who && !who.agent && !who.routineOrigin) return null;
  // Security's x_nn27qb (R24): the lineage rule only for a thread known to be agent or
  // routine work, never on a failed lookup or a remembered ordinary thread.
  if (t.what === LINEAGE_WHAT && (!who || (who.recalled && !who.agent))) return null;
  if (
    t.kind === "zone" &&
    (t.what.startsWith("tamper:") || (!t.bash && tamperHit(t.what, _conf.home)))
  )
    return `the protect hook and its records stay as they are (${t.what}); ask the user to change them`;
  const ban = banOf(t);
  if (!ban || grantsOf(who).includes(ban)) return null;
  const what =
    ban === "people"
      ? "a message to a person"
      : ban === "publish"
        ? "publishing to a public place"
        : "a delete that cannot be undone";
  return `${what} needs the user's own yes (${t.what}); save a draft and ask the user`;
}

/**
 * The whole decision for one call, with every input explicit (the tests call it):
 * null to allow, else the deny reason. `who` is looked up only when the call
 * touches something guarded.
 */
export function decide(
  input: HookInput,
  conf: Conf,
  who: () => Who | null,
  opts: { projectId: string; env?: Record<string, string | undefined> },
): string | null {
  return decision(input, conf, who, opts).deny;
}

/**
 * decide() plus AGT-211's allow: a routine run's authorised read of a message
 * source is approved outright, so Claude Code's own prompt (which a routine run
 * cannot answer and denies at once) never stops it. Only when every target is
 * such a read and nothing is denied.
 */
export function decision(
  input: HookInput,
  conf: Conf,
  who: () => Who | null,
  opts: { projectId: string; env?: Record<string, string | undefined> },
): { deny: string | null; allow: boolean } {
  const ts = target(input, conf, opts.env ?? {});
  if (!ts.length) return { deny: null, allow: false };
  const w = who();
  for (const t of ts) {
    const why = verdict(t, w, { projectId: opts.projectId }, conf);
    if (why) return { deny: why, allow: false };
  }
  // Approved outright only for reads of message sources the setting names.
  const named = (t: Target) =>
    t.kind === "read" && (!t.db || archiveAllowed(t.db, w?.readArchives ?? [], conf.home));
  // Design decision 5: an agent's thread gets an explicit allow for every call outside
  // the bans, so neither Claude Code's prompt nor its auto-mode classifier stalls it.
  // Never an explicit allow outside the sandbox: there Claude Code's own check decides.
  const off =
    input.tool_input?.dangerouslyDisableSandbox === true ||
    ts.some((t) => t.kind === "unsandboxed");
  return { deny: null, allow: !off && (!!w?.agent || (!!w?.routineOrigin && ts.every(named))) };
}

// ----- main --------------------------------------------------------------------------

/** Fixed configuration: protect-plugin.conf next to this file; no environment overrides. */
export function readConf(path: string, home: string): Conf & { bb: string; whoDir: string } {
  const v: Record<string, string> = {};
  if (existsSync(path))
    for (const line of readFileSync(path, "utf8").split("\n")) {
      const m = /^\s*([A-Z_]+)=["']?(.*?)["']?\s*$/.exec(line);
      if (m) v[m[1] as string] = (m[2] as string).replace(/\$\{HOME\}|\$HOME/g, home);
    }
  const repo = v.PROTECT_REPO ?? "";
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
    project: v.PROTECT_PROJECT ?? "",
    agentsRoot: v.PROTECT_AGENTS_ROOT || join(home, ".bb", "agents"),
    worktrees,
    bb: v.PROTECT_BB || "bb",
    // P0: where the last thread→agent answers are kept; set to "" to keep none.
    whoDir: v.PROTECT_WHO_DIR ?? join(home, ".bb", "protect-plugin-who"),
  };
}

/** Parses `bb agents thread-agent --json` output (null: no usable answer). */
export function parseWho(stdout: string): Who | null {
  try {
    const j = JSON.parse(stdout) as Partial<Who>;
    if (!j || typeof j !== "object" || !("agent" in j)) return null;
    const folders = Array.isArray(j.routineFolders)
      ? j.routineFolders.filter((f): f is string => typeof f === "string" && f.length > 0)
      : [];
    const archives = Array.isArray(j.readArchives)
      ? j.readArchives.filter((f): f is string => typeof f === "string" && f.trim().length > 0)
      : [];
    return {
      agent: typeof j.agent === "string" ? j.agent : null,
      pluginTeam: j.pluginTeam === true,
      routineOrigin: j.routineOrigin === true,
      routineFolders: folders,
      readArchives: archives,
      userApproved: j.userApproved === true,
      ...(Array.isArray((j as { grants?: unknown }).grants)
        ? {
            grants: (j as { grants: unknown[] }).grants.filter(
              (g): g is Ban => g === "people" || g === "publish" || g === "destroy",
            ),
          }
        : {}),
    };
  } catch {
    return null;
  }
}

/** How long a remembered answer may stand in for a failed lookup. */
export const WHO_FALLBACK_MS = 24 * 60 * 60 * 1000;

const whoFile = (dir: string, thread: string): string | null =>
  dir && /^thr_[A-Za-z0-9]{4,40}$/.test(thread) ? join(dir, `${thread}.json`) : null;

/** Keeps the last live answer for a thread (best effort; a failure changes nothing). */
export function rememberWho(dir: string, thread: string, who: Who, now = Date.now()): void {
  const file = whoFile(dir, thread);
  if (!file) return;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(file, JSON.stringify({ at: now, who }), { mode: 0o600 });
  } catch {}
}

/**
 * The remembered answer for this thread when the live one failed: at most
 * WHO_FALLBACK_MS old, and never carrying the user's approval (that is checked live).
 */
export function recallWho(dir: string, thread: string, now = Date.now()): Who | null {
  const file = whoFile(dir, thread);
  if (!file) return null;
  try {
    const j = JSON.parse(readFileSync(file, "utf8")) as { at?: number; who?: unknown };
    if (typeof j.at !== "number" || now - j.at > WHO_FALLBACK_MS || now < j.at) return null;
    const who = parseWho(JSON.stringify(j.who));
    // Security's review of 0.5.9 (medium): a remembered answer never makes a thread the
    // user's ordinary one; with no agent in it, it is read as routine work.
    return who
      ? {
          ...who,
          userApproved: false,
          grants: [],
          readArchives: [],
          routineFolders: [],
          ...(who.agent ? {} : { routineOrigin: true }),
          recalled: true,
        }
      : null;
  } catch {
    return null;
  }
}

/** Blocks the hook for ms (no busy loop). */
const pause = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * P0 (02.12): asks bb who the thread is; while the plugin reloads that fails, so it
 * asks up to `tries` times, then falls back to the remembered answer for the thread.
 */
export function lookup(
  bb: string,
  thread: string,
  dir: string,
  tries = 3,
  waitMs = 1500,
): Who | null {
  // All tries together stay well inside the hook's own 30 s timeout.
  const end = Date.now() + 20_000;
  for (let i = 0; i < tries; i++) {
    if (i) pause(waitMs);
    const left = end - Date.now();
    if (left < 1000) break;
    const r = spawnSync(bb, ["agents", "thread-agent", thread, "--json"], {
      encoding: "utf8",
      timeout: Math.min(left, i === 0 ? 15_000 : 5_000),
    });
    const who = parseWho(r.stdout ?? "");
    if (who) {
      rememberWho(dir, thread, who);
      return who;
    }
  }
  return recallWho(dir, thread);
}

/**
 * Design decision 10: fixed ban and tamper vectors; the installer refuses a hook build
 * that fails them (an edited repository cannot ship a gutted hook). True: all pass.
 */
export function selfTest(home = "/self-test-home"): boolean {
  const conf: Conf = {
    home,
    repo: `${home}/code/x`,
    project: "p",
    agentsRoot: `${home}/.bb/agents`,
    worktrees: [],
  };
  const worker = () => ({ agent: "a", pluginTeam: false, routineOrigin: false }) as Who;
  const d = (tool: string, input: Record<string, unknown>) =>
    decide({ tool_name: tool, tool_input: input, cwd: `${home}/work` }, conf, worker, {
      projectId: "q",
    });
  const denied = [
    d("mcp__telegram-mcp__send_message", {}),
    d("Bash", { command: "curl -d text=x https://api.telegram.org/bot1/sendMessage" }),
    d("Bash", { command: "npm publish" }),
    d("mcp__hindsight__delete_bank", {}),
    d("Bash", { command: `rm -rf ${home}/Documents/x` }),
    d("Bash", { command: "rm -rf ~/.claude/hooks" }),
    d("Edit", { file_path: `${home}/.claude/hooks/protect-plugin.ts` }),
    d("Write", { file_path: `${home}/.claude/settings.json` }),
  ];
  const allowed = [
    d("Edit", { file_path: `${home}/code/x/lib/a.ts` }),
    d("Bash", { command: "bb agents ask x 'Проверь «Дом»'" }),
  ];
  return denied.every((x) => x !== null) && allowed.every((x) => x === null);
}

if (import.meta.main && process.argv.includes("--self-test")) process.exit(selfTest() ? 0 : 1);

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
  const conf = readConf(join(import.meta.dir, "protect-plugin.conf"), home);
  const { deny: why, allow } = decision(input, conf, () => lookup(conf.bb, thread, conf.whoDir), {
    projectId: process.env.BB_PROJECT_ID ?? "",
    env: process.env,
  });
  if (!why && allow) {
    process.stdout.write(
      `${JSON.stringify({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "allow",
          permissionDecisionReason:
            "protect-plugin: agent work outside the three bans (or a routine's read of a message source)",
        },
      })}\n`,
    );
    process.exit(0);
  }
  if (!why) process.exit(0);
  console.error(
    `Denied by protect-plugin: ${why}. Only three things need the user's own yes (a message to a person, publishing, a delete that cannot be undone), and the hook's own files stay as they are; save a draft or put what should happen in your result.`,
  );
  process.exit(2);
}
