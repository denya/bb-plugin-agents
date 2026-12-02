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
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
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
};
export type Conf = {
  home: string;
  repo: string;
  project: string;
  agentsRoot: string;
  /** Worktrees of the plugin repository (git worktree list), besides repo itself. */
  worktrees: string[];
  /**
   * Ban publish (Security's verdict on 0.5.9, high): folders whose content is private
   * (PROTECT_PRIVATE_PATHS, ~ expanded; default ~/Documents, ~/Desktop, ~/Downloads;
   * "none" turns it off, D-008). Empty: a push is never read as publishing.
   */
  privatePaths?: string[];
  /** A repository's remote visibility (PUBLIC, PRIVATE, INTERNAL; null: unknown). Tests inject it. */
  remoteVisibility?: (dir: string, remote?: string) => string | null;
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
/**
 * Security on 2b46988c (finding 4): real paths of existing folders, for one hook call
 * (target() clears it), so a command of many words asks the file system once per folder.
 */
const REAL = new Map<string, string>();

function walk(p: string, depth: number): string {
  let cur = "/";
  // Security on 2b46988c (finding 4): once a part does not exist, the rest is plain
  // text, kept as a list (a long a/a/a/… chain stays linear).
  const rest: string[] = [];
  let exists = true;
  for (const part of p.split("/")) {
    if (!part || part === ".") continue;
    if (!exists) {
      if (part === "..") {
        if (rest.length) rest.pop();
        else cur = dirname(cur);
      } else rest.push(part);
      continue;
    }
    if (part === "..") {
      cur = dirname(cur);
      continue;
    }
    const next = join(cur, part);
    const known = REAL.get(next);
    if (known) {
      cur = known;
      continue;
    }
    try {
      cur = realpathSync.native(next);
      if (REAL.size < 100_000) REAL.set(next, cur);
    } catch {
      try {
        const t = readlinkSync(next); // a dangling link: writes go to its target
        if (depth < 16) {
          cur = walk(isAbsolute(t) ? t : `${cur}/${t}`, depth + 1);
          continue;
        }
      } catch {}
      exists = false;
      rest.push(part);
    }
  }
  return rest.length ? (cur === "/" ? `/${rest.join("/")}` : `${cur}/${rest.join("/")}`) : cur;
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
    // Security's verdict on 0.5.9 (critical): p is canonical (symlinks resolved), so
    // the records' folder is compared canonical too.
    const rc = canon(join(conf.home, d), "/", conf.home);
    if (under(p, rc)) return `the protect hook's records (${p})`;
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
  scanDepth = 0;
  scan(cmd, 0, null, segs, codeBodies);
  return segs;
}

/**
 * Security on 751a771d (F1, critical): $( and ` nested thousands deep overflowed the
 * stack. Past SCAN_LIMIT levels the hook stops with TooDeep (caught: the crash
 * fallback then judges the call's face, and denies a command it cannot read).
 */
export const SCAN_LIMIT = 64;
let scanDepth = 0;
export class TooDeep extends Error {}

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
  if (++scanDepth > SCAN_LIMIT) throw new TooDeep("nesting too deep");
  try {
    return scanBody(cmd, start, stop, segs, code);
  } finally {
    scanDepth--;
  }
}

function scanBody(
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
  // The cap stops the work, not only the output: {a,b}{a,b}… (29 groups, about 150
  // characters) took 2^29 steps and outran the hook's 30 s timeout.
  for (const alt of (m[2] as string).split(",")) {
    for (const x of braces(`${m[1]}${alt}${m[3]}`)) {
      if (out.length >= 32) break;
      out.push(x);
    }
    if (out.length >= 32) break;
  }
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
  return (
    cmd
      .replace(/['"`]\s*(\+|\.|,|\s)\s*['"`]/g, (_m, op: string) => (op === "," ? "/" : ""))
      .replace(/['"`]/g, "")
      // Security on 2b46988c (finding 4): anchored at the start of a blank run, so a long
      // run of blanks is read once, not once per blank.
      .replace(/(?<!\s)\s*\+\s*/g, "")
  );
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

// No \s* after the lead: a blank is itself a lead (finding 4: linear on long blank runs).
const BB_PLUGIN = /(^|[;&|(`\s]|\$\()([^\s;&|]*\/)?bb\s+plugins?(\s|$)/;

/** Flags whose value is text, not a path: a computed value there is fine. */
const TEXT_FLAG = /^(-m|--message|--body|--title|--notes|--subject|--description|--comment)$/;
const TEXT_FLAG_EQ = /^--(message|body|title|notes|subject|description|comment)=/;

/** Programs where a lone / is a delimiter, not the root folder (tr / _). */
const DELIM_PROGRAMS = new Set(["tr", "cut", "sed", "paste", "column", "join", "sort", "printf"]);

// ----- globs ------------------------------------------------------------------------

const GLOB = /[*?]|\[[^\]]+\]/;

/** One path segment's glob as a regular expression (folded, whole segment). */
/** POSIX classes inside a shell bracket, as RegExp ranges. */
const POSIX: Record<string, string> = {
  alpha: "a-zA-Z",
  digit: "0-9",
  alnum: "a-zA-Z0-9",
  upper: "A-Z",
  lower: "a-z",
  space: "\\s",
  blank: " \\t",
  punct: "!-\\/:-@\\[-`{-~",
  xdigit: "0-9A-Fa-f",
  word: "\\w",
  print: " -~",
  graph: "!-~",
  cntrl: "\\x00-\\x1f",
};

/**
 * Security on 751a771d (high): a shell bracket body ([!x], [^x], [[:alpha:]]) as a
 * RegExp class body; null when it is not one the shell would take.
 */
export function bracketBody(body: string): string | null {
  let b = body;
  let neg = "";
  if (b[0] === "!" || b[0] === "^") {
    neg = "^";
    b = b.slice(1);
  }
  let out = "";
  for (let k = 0; k < b.length; k++) {
    const m = /^\[:([a-z]+):\]/.exec(b.slice(k));
    if (m) {
      const cls = POSIX[m[1] as string];
      if (!cls) return null;
      out += cls;
      k += m[0].length - 1;
    } else out += (b[k] as string).replace(/[\\\][^]/g, "\\$&");
  }
  return out ? neg + out : null;
}

/** The end of a shell bracket that opens at i (index of its ]), or -1. */
export function bracketEnd(p: string, i: number): number {
  let k = i + 1;
  if (p[k] === "!" || p[k] === "^") k++;
  if (p[k] === "]") k++;
  for (; k < p.length; k++) {
    if (p[k] === "[" && p[k + 1] === ":") {
      const e = p.indexOf(":]", k + 2);
      if (e > 0) {
        k = e + 1;
        continue;
      }
    }
    if (p[k] === "]") return k;
  }
  return -1;
}

function globRe(pattern: string): RegExp {
  let re = "";
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i] as string;
    if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else if (c === "[") {
      const end = bracketEnd(pattern, i);
      const body = end < 0 ? null : bracketBody(pattern.slice(i + 1, end));
      if (body === null) re += "\\[";
      else {
        re += `[${body}]`;
        i = end;
      }
    } else re += c.replace(/[.+^${}()|\\/]/g, "\\$&");
  }
  // Security on 2b46988c (C1): a bracket the shell takes but RegExp does not ([z-a])
  // must not throw the hook into its fallback; such a glob may match any name.
  try {
    return new RegExp(`^${re}$`);
  } catch {
    // Security on 751a771d (low, R1): a bracket RegExp rejects is read as text.
    const lit = pattern
      .split(/(\*|\?)/)
      .map((p) =>
        p === "*" ? "[^/]*" : p === "?" ? "[^/]" : p.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&"),
      )
      .join("");
    return new RegExp(`^${lit}$`);
  }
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

/**
 * Architect's H5 (0.5.10): the flags of each wrapper that take a value, so `env -i rm`
 * or `sudo -s sh` never reads the program as a flag's value (env -i and -0 take none).
 */
const WRAPPER_VALUE_FLAGS: Record<string, RegExp> = {
  env: /^(-u|--unset|-C|--chdir|-P|-a|--argv0)$/,
  sudo: /^(-u|--user|-g|--group|-C|--close-from|-h|--host|-p|--prompt|-U|--other-user|-r|--role|-t|--type|-D|--chdir|-R|--chroot|-T|--command-timeout)$/,
  doas: /^(-u|-C)$/,
  xargs: /^(-I|-n|-P|-L|-s|-E|-d|-a|--max-args|--max-procs|--delimiter|--arg-file|--replace)$/,
  parallel: /^(-j|-I|-n|-P|-L|-S|-d|-a|--jobs|--sshlogin|--delimiter|--arg-file)$/,
  nice: /^(-n|--adjustment)$/,
  timeout: /^(-s|--signal|-k|--kill-after)$/,
  stdbuf: /^(-i|-o|-e)$/,
  exec: /^-a$/,
};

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
      // env -S 'rm -rf x' / --split-string=…: the string is the command itself.
      const split =
        name === "env" && /^(-S|--split-string)$/.test(a)
          ? seg[i + 1]
          : name === "env" && /^(-S.|--split-string=)/.test(a)
            ? a.replace(/^(-S|--split-string=)/, "")
            : undefined;
      if (split !== undefined) {
        const rest = seg.slice(i + (/^(-S|--split-string)$/.test(a) ? 2 : 1));
        const r = realProgram([...split.trim().split(/\s+/).filter(Boolean), ...rest]);
        return r ? { ...r, via: [...via, ...r.via] } : null;
      }
      if (a === "--") {
        i++;
        break;
      }
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(a)) i++;
      else if (a.startsWith("-")) i += (WRAPPER_VALUE_FLAGS[name] ?? /^$/).test(a) ? 2 : 1;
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
    // Security on d65d1620 (R1): a dry run publishes nothing.
    if (args.includes("--dry-run")) return null;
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
/** Space, tab and newline cut from both ends, in linear time (finding 4). */
function trimBlanks(s: string): string {
  let a = 0;
  let b = s.length;
  while (a < b && /[ \t\n]/.test(s[a] as string)) a++;
  while (b > a && /[ \t\n]/.test(s[b - 1] as string)) b--;
  return s.slice(a, b);
}

export function allowProblem(raw: string, guarded?: readonly string[]): string | null {
  // Only what the shell itself splits on: JS trim() also drops NBSP, BOM and
  // U+2028, which the shell keeps as part of the program's name.
  const line = trimBlanks(raw);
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
  // Security on 2b46988c (finding 4): a command too long or too branched to parse in
  // the hook's time is not parsed; it is read for the three bans and the hook's files.
  if (raw.length > PARSE_MAX_BYTES || lex(raw).length > PARSE_MAX_SEGMENTS)
    return coarseTargets(raw, conf);
  // Security's x_d123hs (C1): the hook's files are judged before any read-only shortcut,
  // with the line's own assignments put in (X=~/.claude/…; echo hi > $X).
  const tamperHere =
    bashTamper(raw, cwd, conf.home) || bashTamper(expandVars(raw, conf.home, env), cwd, conf.home);
  // Owner 02.12 07:51: a truly read-only command is never blocked, for anyone.
  if (!tamperHere && readOnlyProblem(raw) === null) return [];
  // Security's verdict on 59dc8f52 (low, R1): a read piped into tee or redirected to a
  // file is judged by what it writes: only the hook's own files are refused.
  if (readPipeTargets(raw))
    return tamperHere
      ? [{ kind: "zone", what: "tamper: the protect hook's files or records", zone: "config" }]
      : [];
  // Security's reviews of 0.5.9/0.5.10: the hook's own files, then the bans read off
  // the whole command (publishing, people, deletes outside the work's folder).
  const destroys: Target[] = [];
  if (tamperHere)
    destroys.push({
      kind: "zone",
      what: "tamper: the protect hook's files or records",
      zone: "config",
    });
  // Architect's H5 (0.5.10): no lineage check; env -i, env -u X and VAR=val prefixes are
  // read past (realProgram), so a ban never depends on the environment a command gets.
  // $HOME, $TMPDIR and variables the line sets read as the shell would (rm -rf $TMPDIR/x).
  const known = expandVars(raw, conf.home, { TMPDIR: process.env.TMPDIR ?? "/tmp", ...env });
  const bans = bannedBy(raw, cwd);
  // Security on 2b46988c (findings 2, 3): what each segment sends, past eval and sh -c
  // (eval npm publish, bash -c 'gh pr comment …'); code nested past the parse depth is
  // read for the bans' words.
  const deep: string[] = [];
  for (const seg of commandSegs(known, 0, deep)) {
    const s = sendOf(seg);
    if (s) destroys.push({ kind: "send", what: s });
  }
  for (const body of deep) destroys.push(...coarseTargets(body, conf));
  if (bans.publish) destroys.push({ kind: "send", what: `publish: ${raw.slice(0, 80)}` });
  if (bans.people) destroys.push({ kind: "send", what: `people: ${raw.slice(0, 80)}` });
  const own = env.BB_THREAD_STORAGE ? [env.BB_THREAD_STORAGE] : [];
  // Lead's addendum (independent verdict on 4fbae4d4, high): a link made earlier in the
  // same command does not exist yet when the hook reads the disk, so the delete is
  // also judged with the link's target in place of the link (ln -s ~/x d && rm -rf d/).
  const linked = linkedVariant(known, cwd, conf.home);
  if (
    bashDestroys(known, cwd, conf.home, own) ||
    bans.destroy ||
    privateDeletes(known, cwd, conf) ||
    (linked !== null &&
      (bashDestroys(linked, cwd, conf.home, own) || privateDeletes(linked, cwd, conf)))
  )
    destroys.push({ kind: "send", what: DESTROY_WHAT });
  const published = bashPublishes(known, cwd, conf);
  if (published) destroys.push({ kind: "send", what: published });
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
  // The tamper zone is judged first, so no grant ever lifts it.
  out.unshift(...destroys);
  const seen = new Set<string>();
  return out.filter((t) => {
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
  // Architect's decisions 2–3 on Security's review of 751a771d: the program rg --pre
  // or find -exec runs is a command of its own (commandSegs), also for sends.
  for (const seg of commandSegs(cmd).flatMap((g) => ranSegs(g))) {
    const s = sendOf(seg);
    if (s) out.push({ kind: "send", what: s });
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
  // Security on bfe345ef (medium): any server's expunge, permanent delete, emptied
  // trash; a dot is a boundary (messages.delete).
  /(^|[_.-])(delete|trash|remove|clear|purge|wipe|destroy|erase|invalidate|unlink|drop|truncate|cancel|expunge|permanent(ly)?[_.-]?(delete|remove|destroy|erase)|empty_?trash|reset_?(database|db|all|data))(s|es|d)?([_.-]|$)/i;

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
  REAL.clear();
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
      const out: Target[] = z ? [{ kind: "zone", what: `${z} (${f})`, zone: ZONE_KIND[z] }] : [];
      // Security's verdict on 0.5.9 (critical): the tamper zone by the canonical path too
      // (a symlink to ~/.claude, a path relative to the cwd).
      if (
        protectedPath(c, canon(conf.home, "/", conf.home)) &&
        !settingsKeepsHooks(tool, ti, f, cwd, conf.home)
      )
        out.unshift({ kind: "zone", what: `tamper: ${f}`, zone: "config" });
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
// Security's verdict on d6652923 (medium, low): emptying the trash, expunge and
// permanent deletes are destroy; a dot is a word boundary (messages.delete).
const BAN_DESTROY =
  /(^|[_.-])(delete|purge|wipe|destroy|erase|drop|truncate|expunge|empty_?trash|permanent(ly)?[_.-]?(delete|remove|destroy|erase)|clear_?(history|chat|all|data)|reset_?(database|db|all|data))(s|es|d)?([_.-]|$)/i;
// Design test 8 (Security's verdict on 0.5.9): Gmail trash, labels and archiving are
// recoverable. Security's verdict on d6652923 (medium): the whole tool name, so
// trash_messages_delete or archive_chat_and_delete stay destroy.
const BAN_OK =
  /^(clear_draft|remove_reaction|delete_draft|mark_as_read|mark_read|(un)?trash_(message|thread)s?|(message|thread)s?_(un)?trash|(un)?label_(message|thread)s?|update_(message|thread)_labels|(un)?mark_(message|thread)_spam|apply_sensitive_(message|thread)_label|(un)?archive_(chat|thread|message)s?|notion-delete-pages|notion-send-message-to-session)$/i;

const SHELL_RE = /^(sh|bash|zsh|dash|ksh|fish)$/;

/** realProgram, also past busybox (busybox rm -rf …). */
function unwrap(seg: string[]): { name: string; args: string[]; via: string[] } | null {
  let r = realProgram(seg);
  for (let g = 0; r && r.name === "busybox" && g < 4; g++) {
    const n = realProgram(r.args);
    if (!n) return null;
    r = { name: n.name, args: n.args, via: [...r.via, "busybox", ...n.via] };
  }
  return r;
}

/**
 * A shell's arguments (no -c) leave its code on stdin: no script operand, or -s, or the
 * script is stdin itself. -o/-O/+o/+O take an option name; after -s every word is $1….
 */
function readsStdin(args: string[]): boolean {
  for (let k = 0; k < args.length; k++) {
    const a = args[k] as string;
    if (a === "--") {
      const s = args[k + 1];
      return s === undefined || /^(\/dev\/stdin|\/dev\/fd\/0|-)$/.test(s);
    }
    if (/^-[a-zA-Z]*s[a-zA-Z]*$/.test(a)) return true;
    // -o pipefail, -euo pipefail, +O extglob: the group's o/O takes the next word.
    if (/^[-+][a-zA-Z]*[oO][a-zA-Z]*$/.test(a)) {
      k++;
      continue;
    }
    if (a === "-" || /^(\/dev\/stdin|\/dev\/fd\/0)$/.test(a)) return true;
    if (/^[-+]/.test(a)) continue;
    return false;
  }
  return true;
}

/**
 * Security's verdict on 04a71134 (high, medium): the command segments of a line, with
 * quotes removed, plus the code a shell runs (bash -c '…', eval …) as segments of
 * their own, so a word inside a quoted message is text and a word inside -c is code.
 */
/** Security on d65d1620 (medium): shells inside shells read this deep (bash -c "bash -c …"). */
export const SHELL_DEPTH = 16;

export function commandSegs(raw: string, depth = 0, deep?: string[]): string[][] {
  const out: string[][] = [];
  const segs = lex(raw);
  let stdinShell = false;
  for (const seg of segs) {
    out.push(seg);
    const r = unwrap(seg);
    if (!r) continue;
    if (depth >= COMMAND_DEPTH) {
      // Security on 2b46988c (finding 3): code nested past the depth is not parsed;
      // the caller reads its text for the bans' words.
      if (SHELL_RE.test(r.name) || r.name === "eval") deep?.push(seg.join(" "));
      continue;
    }
    if (SHELL_RE.test(r.name)) {
      const k = r.args.findIndex((a) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(a));
      // Security on bfe345ef (high): options and -- between -c and the code
      // (bash -c -- 'rm -rf ~/x').
      let j = k + 1;
      while (k >= 0 && j < r.args.length && /^(--|[-+][a-zA-Z]+)$/.test(r.args[j] as string)) j++;
      const body = k >= 0 ? r.args[j] : undefined;
      if (body) out.push(...commandSegs(body, depth + 1, deep));
      // Security's verdict on 59dc8f52 (high), Architect's C3/H1: a shell with no -c and
      // no script reads its code from stdin, as bash -c would run it (echo '…' | sh,
      // bash -s -- a, bash -o pipefail, bash /dev/stdin, bash <<< '…', bash <<EOF).
      else if (readsStdin(noRedirects(r.args))) stdinShell = true;
    } else if (r.name === "eval") out.push(...commandSegs(r.args.join(" "), depth + 1, deep));
    else if (
      /^(\.|source)$/.test(r.name) &&
      /^(\/dev\/stdin|\/dev\/fd\/0|-)$/.test(r.args[0] ?? "")
    )
      stdinShell = true;
    // Architect's decisions 2, 3 on 751a771d: rg --pre X and find -exec X are commands.
    else out.push(...ranSegs(seg, depth));
  }
  if (stdinShell && depth < COMMAND_DEPTH) {
    for (const seg of segs) {
      for (const w of seg) if (/\s/.test(w)) out.push(...commandSegs(w, depth + 1, deep));
      // echo rm -rf ~/x | sh: an unquoted echo or printf feeds its words as one line.
      const p = unwrap(seg);
      if (p && /^(echo|printf)$/.test(p.name) && p.args.length > 1)
        out.push(
          ...commandSegs(
            noRedirects(p.args)
              .filter((a) => !/^-[neE]+$/.test(a))
              .join(" "),
            depth + 1,
            deep,
          ),
        );
    }
    for (const m of raw.matchAll(
      /<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1[^\n]*\n([\s\S]*?)\n\s*\2\s*(\n|$)/g,
    ))
      out.push(...commandSegs(m[3] as string, depth + 1, deep));
  } else if (stdinShell) deep?.push(raw);
  return out;
}

/** How deep eval and sh -c are unwrapped (one depth, D-012); deeper code is read for words only. */
const COMMAND_DEPTH = SHELL_DEPTH;
/** Security on 2b46988c (finding 4): longer or more branched commands are not parsed. */
export const PARSE_MAX_BYTES = 64 * 1024;
export const PARSE_MAX_SEGMENTS = 400;

/**
 * The three bans and the hook's files read off a command's text, without parsing it
 * (a command over PARSE_MAX_BYTES or too branched, code nested past COMMAND_DEPTH).
 * Coarse on purpose: a ban's word anywhere denies. Every pattern is linear.
 */
export function coarseBans(text: string, conf: Pick<Conf, "privatePaths">): Ban[] {
  // Bounded gaps (G) keep every pattern linear; a command word starts after a blank,
  // an operator or a quote (code inside quotes still counts).
  const c = text.toLowerCase();
  const S = "(?:^|[\\s;&|(`'\"/\\\\])";
  const G = "[^\\n;&|]{0,200}";
  const re = (x: string) => new RegExp(x);
  const out: Ban[] = [];
  if (
    re(`${S}(mail|mailx|mutt|neomutt|swaks|sendmail|msmtp)\\s`).test(c) ||
    re(`${S}osascript\\s${G}\\b(messages|mail|send)\\b`).test(c) ||
    /\bgit\s+(send-email|imap-send)\b|\bgws\s+gmail\s+\+?send\b|\bgh\s+(pr|issue)\s+(comment|review)\b/.test(
      c,
    ) ||
    re(
      `\\bgh\\s+api\\b${G}\\s(-x\\s*(post|put|patch)|--method|-f|--field|--raw-field|--input)\\b`,
    ).test(c) ||
    /api\.telegram\.org|\/sendmessage\b|hooks\.slack\.com|api\.twilio\.com|graph\.facebook\.com/.test(
      c,
    )
  )
    out.push("people");
  if (
    /\b(npm|pnpm|yarn|bun|cargo|uv|poetry|twine|gem)\s+(publish|upload)\b|\bgh\s+release\s+create\b/.test(
      c,
    ) ||
    re(
      `\\bgh\\s+(repo\\s+(create|edit)|gist\\s+create)\\b${G}(--public|--visibility[=\\s]+public|\\s-p\\b)`,
    ).test(c) ||
    re(`\\b(vercel|netlify)\\b${G}--prod\\b`).test(c) ||
    ((conf.privatePaths ?? []).length > 0 && re(`\\bgit\\b${G}\\spush\\b`).test(c))
  )
    out.push("publish");
  if (
    re(`${S}rm\\s${G}\\s-(-recursive|[a-z]*r[a-z]*)\\b`).test(c) ||
    re(`${S}rm\\s+-(-recursive|[a-z]*r[a-z]*)\\b`).test(c) ||
    re(`${S}shred\\s`).test(c) ||
    re(`\\bfind\\b${G}(\\s-delete\\b|-exec(dir)?\\s+rm\\b)`).test(c) ||
    re(`\\brsync\\b${G}--delete`).test(c) ||
    /\bgit\s+clean\b|\b(drop|truncate)\s+(table|database|schema)\b|\bgh\s+(repo|release)\s+delete\b|\bs3\s+(rm|rb)\b|-x\s*delete\b|\brmtree\b|\brmsync\b/.test(
      c,
    ) ||
    re(`\\bgit\\b${G}\\spush\\b${G}(\\s-f\\b|--force|--delete|\\s:\\S)`).test(c) ||
    re(`\\bwrangler\\b${G}\\bdelete\\b`).test(c)
  )
    out.push("destroy");
  return out;
}

/** The hook's files and records named in a text the hook does not parse. */
const COARSE_HOOK = /\.claude|protect-plugin|agents-work|\.bb\/agents|settings(\.local)?\.json/i;

/** coarseBans as targets, plus the hook's files named anywhere (tamper). */
function coarseTargets(text: string, conf: Conf): Target[] {
  const out: Target[] = [];
  if (COARSE_HOOK.test(text))
    out.push({ kind: "zone", what: "tamper: the protect hook's files or records", zone: "config" });
  for (const b of coarseBans(text, conf))
    out.push({
      kind: "send",
      what: b === "destroy" ? DESTROY_WHAT : `${b}: ${text.slice(0, 80)}`,
    });
  return out;
}

/**
 * The commands a segment has another program run, as segments of their own (Architect's
 * decisions 2–3 on Security's review of 751a771d): rg --pre X runs X on every file, X is
 * not a read; find -exec (-execdir, -ok, -okdir) and fd --exec run their program.
 */
function ranSegs(seg: string[], depth = 0): string[][] {
  const r = unwrap(seg);
  if (!r || depth >= 4) return [];
  const out: string[][] = [];
  if (r.name === "rg")
    for (let j = 0; j < r.args.length; j++) {
      const a = r.args[j] as string;
      const x = a === "--pre" ? r.args[++j] : a.startsWith("--pre=") ? a.slice(6) : undefined;
      if (x) out.push(...commandSegs(x, depth + 1));
    }
  else if (r.name === "find" || r.name === "fd")
    for (const argv of execArgvs(r.name, r.args))
      out.push(...commandSegs(argv.map(shQuote).join(" "), depth + 1));
  return out;
}

/** A word quoted for the shell, so lex() gives it back as one word. */
const shQuote = (w: string) => `'${w.replace(/'/g, "'\\''")}'`;

/** The command lines find -exec/-execdir/-ok/-okdir or fd -x/-X/--exec(-batch) run. */
function execArgvs(name: string, args: string[]): string[][] {
  const out: string[][] = [];
  const start = name === "find" ? /^-(exec|execdir|ok|okdir)$/ : /^(-x|-X|--exec|--exec-batch)$/;
  for (let j = 0; j < args.length; j++) {
    const a = args[j] as string;
    const glued = name === "fd" ? /^(--exec|--exec-batch)=(.+)$/.exec(a) : null;
    if (!start.test(a) && !glued) continue;
    const argv: string[] = glued ? [glued[2] as string] : [];
    let k = j + 1;
    for (; k < args.length; k++) {
      const w = args[k] as string;
      if (name === "find" && (w === ";" || (w === "+" && argv.at(-1) === "{}"))) break;
      if (name === "fd" && w === ";") break;
      argv.push(w);
    }
    if (argv.length) out.push(argv);
    j = k;
  }
  return out;
}

/** Programs whose find -exec is a delete (Architect's decision 3 on 751a771d's review). */
const FIND_DELETERS = /^(rm|unlink|rmdir|shred|trash)$/;

/**
 * The -exec program of find deletes: rm, unlink, rmdir, shred or trash, also past a
 * wrapper (sudo rm, env rm), as the code of a shell (sh -c 'rm -- "$1"' _ {}) or as
 * inline code that calls one on the files it gets (perl -e 'unlink @ARGV').
 */
function findExecDeletes(argv: string[], depth = 0): boolean {
  const r = unwrap(argv);
  if (!r) return false;
  if (FIND_DELETERS.test(basename(r.name))) return true;
  if (
    opaque(argv) &&
    !SHELL_RE.test(r.name) &&
    /\b(unlink(Sync)?|rmtree|rm(dir)?Sync|rmdir|removedirs|remove(_file|_dir_all)?|rm_rf|shred|trash)\b|\brm\s/.test(
      argv.join(" "),
    )
  )
    return true;
  if (depth < 3 && (SHELL_RE.test(r.name) || r.name === "eval"))
    return commandSegs(argv.map(shQuote).join(" "))
      .slice(1)
      .some((s) => findExecDeletes(s, depth + 1));
  return false;
}

/** Script operands that are the shell's stdin or another process's output. */
const STDIN_SCRIPT = /^\/dev\/(stdin|fd\/[0-9]+)$|^\/proc\/(self|[0-9]+)\/fd\/[0-9]+$/;

/**
 * Architect's decision 1 on Security's review of 751a771d: a shell or source/. whose
 * script is stdin (/dev/stdin, /dev/fd/N) or a process or command substitution
 * (bash <(curl …), source <(…), sh $(…)): the code it runs is not on the line.
 */
export function unparsableShell(cmd: string): boolean {
  for (const seg of commandSegs(cmd)) {
    const r = unwrap(seg);
    if (!r) continue;
    const shell = SHELL_RE.test(r.name);
    if (!shell && r.name !== "source" && r.name !== ".") continue;
    const args = noRedirects(r.args);
    if (shell && args.some((a) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(a))) continue;
    const script = shell ? args.find((a) => !/^[-+]/.test(a)) : args[0];
    if (script !== undefined && (STDIN_SCRIPT.test(script) || script.includes(DYN))) return true;
  }
  return false;
}

/** The text a ban regex reads in one segment: code as is, a quoted argument as one blank. */
function segText(seg: string[]): string {
  const r = unwrap(seg);
  if (opaque(seg) && !(r && (SHELL_RE.test(r.name) || r.name === "eval"))) return seg.join(" ");
  if (!r) return "";
  return [r.name, ...r.args.map((a) => (/\s/.test(a) ? "_" : a))].join(" ");
}

/** Security's review of 0.5.10: commands that publish (read per segment, see segText). */
const PUBLISH_CMD =
  /\bnetlify\s+deploy\b[^|;&]*\s--prod\b|\bgh\s+(repo\s+(create|edit)\b[^|;&]*(--public|--visibility[ =]public)|gist\s+create\b[^|;&]*--public|release\s+create\b|api\b[^|;&]*private=false)|\b(npx|bunx|pnpm\s+dlx)\s+(npm|pnpm|yarn)\s+publish\b/;
/** Remote deletes: gh repo/release delete, gh api -X DELETE, force pushes, s3 rm, wrangler delete. */
const DESTROY_CMD =
  /\bgh\s+(repo|release|gist|issue|pr)\s+delete\b|\bgh\s+api\b[^|;&]*(-X\s*DELETE|--method[ =]DELETE)|\bgit\s+push\b[^|;&]*(\s--delete\b|\s-d\b|\s:\S)|\baws\s+s3\s+(rm|rb)\b|\baws\s+s3\s+sync\b[^|;&]*\s--delete\b|\baws\s+s3api\s+delete-\S+|\brclone\s+(purge|delete|deletefile|rmdirs?|cleanup)\b|\bcurl\b[^|;&]*(\s-X\s*DELETE\b|\s--request[ =]DELETE\b)|\bwrangler\b(\s+\S+)*?\s+delete(\s|$)/i;

/** curl -X DELETE whose every URL is this machine (localhost, 127.0.0.1, [::1]). */
function localCurlDelete(t: string): boolean {
  if (!/^\s*curl\b/.test(t) || !/-X\s*DELETE|--request[ =]DELETE/i.test(t)) return false;
  const urls = t.match(/\b(https?:\/\/)?[A-Za-z0-9.[\]:-]+(:\d+)?\/\S*/g) ?? [];
  const hosts = urls.filter((u) => /^https?:\/\//.test(u) || /^(localhost|127\.|\[::1\])/.test(u));
  return (
    hosts.length > 0 &&
    hosts.every((u) =>
      /^(https?:\/\/)?(localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)(:\d+)?(\/|$)/.test(u),
    )
  );
}

/** Commands that reach a person: osascript into Messages or Mail (gh api: ghApiWrites). */
const PEOPLE_CMD = /\bosascript\b[^|;&]*\b(Messages|Mail|send|sms|iMessage)\b/i;

/**
 * Security's verdict on 04a71134 (medium): gh api writes (POST/PUT/PATCH, or fields
 * without a method, which gh sends as POST); a GraphQL call only when it is a mutation
 * (or its query comes from a file). A read (GET, a graphql query) is not a send.
 */
function ghApiWrites(args: string[], cwd = ""): boolean {
  let method = "";
  let fields = false;
  let endpoint = "";
  const vals: string[] = [];
  for (let k = 0; k < args.length; k++) {
    const w = args[k] as string;
    if (w === "-X" || w === "--method") method = (args[++k] ?? "").toUpperCase();
    else if (/^-X./.test(w)) method = w.slice(2).toUpperCase();
    else if (w.startsWith("--method=")) method = w.slice(9).toUpperCase();
    else if (/^(-f|-F|--field|--raw-field)$/.test(w)) {
      fields = true;
      vals.push(args[++k] ?? "");
    } else if (/^-[fF]./.test(w)) {
      fields = true;
      vals.push(w.slice(2));
    } else if (/^--(raw-)?field=/.test(w)) {
      fields = true;
      vals.push(w.slice(w.indexOf("=") + 1));
    } else if (w === "--input" || w.startsWith("--input=")) {
      fields = true;
      vals.push("mutation");
      if (w === "--input") k++;
    } else if (/^(-H|--header|-q|--jq|-t|--template|--cache|--hostname|-p|--preview)$/.test(w)) k++;
    else if (!w.startsWith("-") && !endpoint) endpoint = w;
  }
  const write = method ? /^(POST|PUT|PATCH)$/.test(method) : fields;
  if (!write) return false;
  if (endpoint !== "graphql") return true;
  // A query read from a file (-F query=@q.graphql) is judged by the file's text.
  return vals.some((v) => {
    const at = /=@(.+)$/.exec(v);
    if (!at) return /\bmutation\b/.test(v);
    try {
      const f = at[1] as string;
      return /\bmutation\b/.test(readFileSync(isAbsolute(f) ? f : join(cwd || "/", f), "utf8"));
    } catch {
      return true;
    }
  });
}

const VERCEL_OTHER =
  /^(env|logs|ls|list|inspect|pull|link|login|logout|whoami|domains|dns|certs|teams|switch|help|telemetry|build|dev|init|project|projects|git|secrets|integration|bisect|remove|rm|alias|blob|cache|install|mcp|microfrontends|target|webhooks)$/;
const VERCEL_VALUE =
  /^(-t|--token|--scope|-S|--cwd|-A|--local-config|-Q|--global-config|-e|--env|-b|--build-env|-m|--meta|--regions|--target)$/;

/** Security's verdict on 04a71134 (low): vercel publishes on a production deploy only. */
function vercelProd(args: string[]): boolean {
  const prod =
    args.includes("--prod") ||
    args.some(
      (a, k) => a === "--target=production" || (a === "--target" && args[k + 1] === "production"),
    );
  if (!prod) return false;
  for (let k = 0; k < args.length; k++) {
    const a = args[k] as string;
    if (VERCEL_VALUE.test(a)) k++;
    else if (!a.startsWith("-")) return !VERCEL_OTHER.test(a);
  }
  return true;
}

/** The bans read per command segment: publish, people, remote destroy. */
function bannedBy(raw: string, cwd = ""): { publish: boolean; people: boolean; destroy: boolean } {
  const out = { publish: false, people: false, destroy: false };
  for (const seg of commandSegs(raw)) {
    const t = segText(seg);
    if (PUBLISH_CMD.test(t)) out.publish = true;
    if (PEOPLE_CMD.test(t)) out.people = true;
    // Security's x_t7mcgn (low, R1): a DELETE to a local server is the work's own.
    if (DESTROY_CMD.test(t) && !localCurlDelete(t)) out.destroy = true;
    // Security on e5e9a950 (medium): Finder's empty trash cannot be undone.
    if (/\bosascript\b[\s\S]*\bempty\s+(the\s+)?trash\b/i.test(t)) out.destroy = true;
    const r = unwrap(seg);
    if (!r) continue;
    // C3/H1: a send inside code a shell runs (sh -c, eval, stdin) is judged as at the
    // top level (gh pr comment, mail, npm publish).
    const s = sendOf(seg);
    const sb = s ? banOf({ kind: "send", what: s }) : null;
    if (sb) out[sb] = true;
    const at = /^(npx|bunx|pnpx)$/.test(r.name) ? r.args.findIndex((a) => !a.startsWith("-")) : -1;
    const name = at >= 0 ? basename(r.args[at] as string) : r.name;
    const args = at >= 0 ? r.args.slice(at + 1) : r.args;
    if (name === "gh" && args[0] === "api") {
      const a = noRedirects(args.slice(1));
      const m = a.findIndex((w) => w === "-X" || w === "--method");
      const method = (
        m >= 0
          ? (a[m + 1] ?? "")
          : (a.find((w) => /^(-X.|--method=)/.test(w)) ?? "").replace(/^(-X|--method=)/, "")
      ).toUpperCase();
      if (method === "DELETE") out.destroy = true;
      else if (ghApiWrites(a, cwd)) out.people = true;
    }
    // Release worker's final pass (R1): a force push rewrites history only where others
    // keep it: the default branches, or a push that names no branch.
    if (name === "git") {
      const a = noRedirects(args);
      const p = a.indexOf("push");
      if (p >= 0 && a.slice(0, p).every((w) => w.startsWith("-") || a[a.indexOf(w) - 1] === "-C")) {
        const rest = a.slice(p + 1);
        const force = rest.some((w) =>
          /^(-f|--force|--force-with-lease(=.*)?|--force-if-includes|-[a-zA-Z]*f[a-zA-Z]*)$/.test(
            w,
          ),
        );
        const refs = rest.filter((w) => !w.startsWith("-")).slice(1);
        const plus = refs.some((r) => r.startsWith("+"));
        const dst = refs.map((r) => r.replace(/^\+/, "").split(":").at(-1) as string);
        const mainish = (b: string) =>
          /^(refs\/heads\/)?(main|master|trunk|production|prod|release.*|HEAD)$/i.test(b);
        if ((force || plus) && (!dst.length || dst.some(mainish))) out.destroy = true;
      }
    }
    // osascript reads a script from a file or a heredoc: its text says what it sends.
    if (name === "osascript") {
      const bodies = [
        ...raw.matchAll(
          /<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1[^\n]*\n([\s\S]*?)\n\s*\2\s*(\n|$)/g,
        ),
      ].map((m) => m[3] as string);
      for (const f of args.filter((x) => !x.startsWith("-") && /\.(applescript|scpt|js)$/i.test(x)))
        try {
          bodies.push(readFileSync(isAbsolute(f) ? f : join(cwd || "/", f), "utf8"));
        } catch {}
      if (bodies.some((b) => /\bempty\s+(the\s+)?trash\b/i.test(b))) out.destroy = true;
      if (
        bodies.some((b) =>
          /\b(Messages|Mail|iMessage|sms)\b[\s\S]*\bsend\b|\bsend\b[\s\S]*\b(Messages|Mail|iMessage|sms)\b/i.test(
            b,
          ),
        )
      )
        out.people = true;
    }
    if (name === "vercel" && vercelProd(noRedirects(args))) out.publish = true;
  }
  return out;
}

/** Publishing to a public place (Security's verdict on 0.5.9, high). */
export const PUBLISH_WHAT = "publishing to a public place";

/** The repository root of a folder (canonical), or the folder when it is not in one. */
function repoRootOf(dir: string): string {
  const r = spawnSync("git", ["-C", dir, "rev-parse", "--show-toplevel"], {
    encoding: "utf8",
    timeout: 3000,
  });
  return r.status === 0 && r.stdout.trim() ? r.stdout.trim() : dir;
}

/** `gh repo view` of the folder's repository: PUBLIC, PRIVATE, INTERNAL, or null. */
function ghVisibility(dir: string, remote?: string): string | null {
  let repo: string[] = [];
  if (remote && remote !== "origin") {
    // A remote name is looked up; a URL is asked about as it is.
    let url = remote;
    if (!/[:/]/.test(remote)) {
      const g = spawnSync("git", ["-C", dir, "remote", "get-url", remote], {
        encoding: "utf8",
        timeout: 4000,
      });
      if (g.status !== 0) return null;
      url = (g.stdout ?? "").trim();
    }
    if (!url) return null;
    repo = [url];
  }
  const r = spawnSync(
    "gh",
    ["repo", "view", ...repo, "--json", "visibility", "-q", ".visibility"],
    {
      cwd: dir,
      encoding: "utf8",
      timeout: 8000,
    },
  );
  const v = (r.stdout ?? "").trim().toUpperCase();
  return r.status === 0 && /^(PUBLIC|PRIVATE|INTERNAL)$/.test(v) ? v : null;
}

/**
 * Ban publish in Bash (null: none): a public gist (gh gist create --public/-p), a
 * public repository (gh repo create --public, gh repo edit --visibility public), and a
 * git push of a repository inside a private folder (setting privatePaths) to a remote
 * that is public or whose visibility is unknown. A clean push never asks the network.
 */
export function bashPublishes(cmd: string, cwd: string, conf: Conf): string | null {
  let bases = [canon(cwd, "/", conf.home)];
  const priv = (conf.privatePaths ?? []).filter(Boolean).map((p) => canon(p, "/", conf.home));
  // Security's x_t7mcgn (high #13): past sh -c and eval too.
  for (const seg of commandSegs(cmd)) {
    const r = realProgram(seg);
    if (!r) continue;
    const args = noRedirects(r.args);
    const plain = args.filter((a) => !a.startsWith("-"));
    if (r.name === "cd" || r.name === "pushd") {
      const d = plain[0];
      if (d) bases = bases.map((b) => canon(d, b, conf.home));
      continue;
    }
    if (r.name === "gh") {
      const pub =
        args.some((a) => /^(--public(=true)?|--visibility=public)$/i.test(a)) ||
        args.some((a, k) => a === "--visibility" && /^public$/i.test(args[k + 1] ?? ""));
      // -p is --public for gist create, but --template for repo create.
      // Security's verdict on d6652923 (low): joined short flags (-wp) too.
      const shortP = args.some((a) => /^-[a-zA-Z]*p[a-zA-Z]*$/.test(a));
      if ((pub || shortP) && plain[0] === "gist" && plain[1] === "create")
        return `${PUBLISH_WHAT}: gh gist create --public`;
      if (pub && plain[0] === "repo" && /^(create|edit)$/.test(plain[1] ?? ""))
        return `${PUBLISH_WHAT}: gh repo ${plain[1]} --public`;
    }
    if (r.name === "git" && priv.length) {
      let i = 0;
      let dirs = bases;
      while (i < args.length && (args[i] as string).startsWith("-")) {
        if (args[i] === "-C" && args[i + 1])
          dirs = dirs.map((b) => canon(args[i + 1] as string, b, conf.home));
        i += /^(-C|-c|--git-dir|--work-tree)$/.test(args[i] as string) ? 2 : 1;
      }
      // Security's x_t7mcgn (high #13): --git-dir, --work-tree, GIT_DIR, GIT_WORK_TREE.
      const gd = gitDirs(seg, args).map((g) =>
        canon(
          g.replace(/\/\.git\/?$/, "").replace(/^~(?=\/|$)/, conf.home),
          bases[0] ?? "/",
          conf.home,
        ),
      );
      if (gd.length) dirs = gd;
      // git subtree push sends the same history.
      if (args[i] === "subtree" && args[i + 1] === "push") i++;
      else if (args[i] !== "push") continue;
      // Security on d65d1620 (medium): the remote or URL the push names, not the default.
      const remote = args.slice(i + 1).find((a) => !a.startsWith("-"));
      for (const d of dirs) {
        const root = canon(repoRootOf(d), "/", conf.home);
        if (!priv.some((p) => under(root, p) || under(p, root))) continue;
        const v = (conf.remoteVisibility ?? ghVisibility)(d, remote);
        if (v !== "PRIVATE" && v !== "INTERNAL")
          return `${PUBLISH_WHAT}: git push of a private folder`;
      }
    }
  }
  return null;
}

/** Programs find -exec may run that change nothing (Security's verdict on 59dc8f52). */
const FIND_EXEC_READS = new Set([
  // Security on e5e9a950 (R1): an in-place edit is not a delete.
  "sed",
  "cp",
  "ln",
  "install",
  "touch",
  "chmod",
  "open",
  "echo",
  "printf",
  "file",
  "ls",
  "stat",
  "wc",
  "grep",
  "cat",
  "head",
  "tail",
  "md5",
  "shasum",
  "sha256sum",
  "basename",
  "dirname",
  "realpath",
  "readlink",
  "test",
  "[",
]);

/**
 * Architect 02.12 (0.5.10): the hook never answers "ask" and never sends the agent to
 * the user for a delete that cannot be undone or for the hook's own files: both are a
 * plain deny with a short reason.
 */
export const DESTROY_DENY =
  "a delete that cannot be undone is banned (only the work's own folder, temp and this thread's storage may be cleared)";
export const TAMPER_DENY = "the protect hook and its records stay as they are";
/**
 * Architect 02.12 (0.5.10): an MCP tool's permanent delete (expunge, permanent delete,
 * empty trash, messages.delete …) on any server is a plain ban, never a confirmation.
 */
export const MCP_DESTROY_DENY =
  "a delete that cannot be undone through an MCP tool is banned (expunge, permanent delete, emptied trash); move it to trash or put what should go in your result";
const destroyDeny = (what: string) =>
  what.startsWith("mcp__") ? `${MCP_DESTROY_DENY} (${what})` : `${DESTROY_DENY} (${what})`;

/** A recursive delete outside the work's own folders (rm -r, find -delete, rsync --delete). */
export const DESTROY_WHAT = "a recursive delete outside the work's folder";

/**
 * Whether a walk of `root` that follows symlinks (`find -L`) reaches a place the work
 * does not own. Bounded: a tree of more than 5,000 entries is read as leaving.
 */
function linkLeaves(root: string, own: (c: string) => boolean): boolean {
  let seen = 0;
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop() as string;
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const n of names) {
      if (++seen > 5000) return true;
      const p = `${dir}/${n}`;
      let real: string;
      try {
        if (!lstatSync(p).isSymbolicLink()) {
          if (statSync(p).isDirectory()) stack.push(p);
          continue;
        }
        real = realpathSync.native(p);
      } catch {
        continue;
      }
      if (!own(fold(real))) return true;
      try {
        if (statSync(real).isDirectory()) stack.push(real);
      } catch {}
    }
  }
  return false;
}

/**
 * Lead's addendum (0.5.11), AGT-288/289 (0.5.12): the command with every operand that
 * reaches through a link made earlier in it replaced by the link's target, segment by
 * segment; null when the command makes no link. The link's path is resolved as ln
 * does it: `-t DIR` or a directory as the last operand (`.`, `dir/`, an existing
 * folder) puts the link at DIR/basename(SRC); one operand puts it in the cwd; a
 * relative link is read from the cwd at that point (after each cd); a relative SRC
 * from the link's folder. An operand of rm/unlink/mv that names the link itself, with
 * no trailing slash, removes only the link and keeps its name (AGT-289).
 */
export function linkedVariant(cmd: string, cwd = "", home = homedir()): string | null {
  const segs = commandSegs(cmd);
  const expandHome = (w: string) =>
    w.replace(/^~(?=\/|$)/, home).replace(/^\$\{?HOME\}?(?=\/|$)/, home);
  const abs = (w: string, base: string) => {
    const e = expandHome(w);
    return normalize(e.startsWith("/") ? e : join(base || "/", e)).replace(/(.)\/+$/, "$1");
  };
  const isDirOnDisk = (path: string) => {
    try {
      return statSync(path).isDirectory();
    } catch {
      return false;
    }
  };
  const pairs: [string, string][] = [];
  const lnSegs = new Set<string[]>();
  const segCwd = new Map<string[], string>();
  let here = cwd || "/";
  for (const seg of segs) {
    segCwd.set(seg, here);
    const r = unwrap(seg);
    if (!r) continue;
    const ops = noRedirects(r.args);
    if (r.name === "cd" || r.name === "pushd") {
      const d = ops.find((x) => !x.startsWith("-")) ?? "~";
      here =
        d.includes(DYN) || (d.includes("$") && !/^\$\{?HOME\}?/.test(d)) ? `/${DYN}` : abs(d, here);
      continue;
    }
    if (r.name !== "ln") continue;
    if (!ops.some((x) => /^-[a-zA-Z]*s[a-zA-Z]*$|^--symbolic$/.test(x))) continue;
    let tdir: string | undefined;
    const plain: string[] = [];
    for (let i = 0; i < ops.length; i++) {
      const o = ops[i] as string;
      if (o === "-t" || o === "--target-directory") tdir = ops[++i];
      else if (o.startsWith("--target-directory=")) tdir = o.slice(19);
      else if (/^-[a-zA-Z]*t$/.test(o) && o.length > 2) tdir = ops[++i];
      else if (!o.startsWith("-")) plain.push(o);
    }
    const noTarget = ops.some((o) => /^-[a-zA-Z]*T[a-zA-Z]*$|^--no-target-directory$/.test(o));
    let srcs: string[];
    let dir: string | null;
    let single: string | null = null;
    if (tdir !== undefined) {
      srcs = plain;
      dir = abs(tdir, here);
    } else if (plain.length === 1) {
      srcs = plain;
      dir = abs(".", here);
    } else if (plain.length >= 2) {
      const last = plain.at(-1) as string;
      srcs = plain.slice(0, -1);
      const lastAbs = abs(last, here);
      if (
        !noTarget &&
        (srcs.length > 1 || last === "." || last.endsWith("/") || isDirOnDisk(lastAbs))
      )
        dir = lastAbs;
      else {
        dir = null;
        single = lastAbs;
      }
    } else continue;
    for (const src of srcs) {
      const link = single ?? join(dir as string, basename(src.replace(/\/+$/, "")));
      const e = expandHome(src);
      const target = normalize(e.startsWith("/") ? e : join(dirname(link), e)).replace(
        /(.)\/+$/,
        "$1",
      );
      if (link !== target) pairs.push([link, target]);
    }
    lnSegs.add(seg);
  }
  if (!pairs.length) return null;
  // Security x_80vbsq (critical): the path is walked segment by segment as the kernel
  // does, so a link is replaced before a `..` after it is applied (`d/../*` is the
  // target's parent, never the cwd); folding `..` first lost the link.
  const sub = (t: string, base: string, bareKeeps: boolean): string => {
    if (!t || t.startsWith("-")) return t;
    const e = expandHome(t);
    const parts = (e.startsWith("/") ? e : `${base || ""}/${e}`).split("/");
    const slash = /\/$/.test(t);
    const last = parts.reduce((n, p, i) => (p && p !== "." ? i : n), -1);
    let cur: string[] = [];
    let changed = false;
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i] as string;
      if (!p || p === ".") continue;
      if (p === "..") cur.pop();
      else cur.push(p);
      const path = `/${cur.join("/")}`;
      const hit = pairs.find(([link]) => link === path);
      if (!hit) continue;
      if (i === last && p !== ".." && bareKeeps && !slash) continue;
      cur = hit[1].split("/").filter(Boolean);
      changed = true;
    }
    return changed ? `/${cur.join("/")}` : t;
  };
  const q = (t: string) =>
    /^[A-Za-z0-9_./~@%+=:,{}-]+$/.test(t) ? t : `'${t.replace(/'/g, "'\\''")}'`;
  return segs
    .filter((seg) => !lnSegs.has(seg))
    .map((seg) => {
      const r = unwrap(seg);
      const bareKeeps = !!r && ["rm", "unlink", "mv"].includes(r.name);
      const base = segCwd.get(seg) ?? cwd;
      return seg.map((t) => q(sub(t, base, bareKeeps))).join(" ");
    })
    .join(" ; ");
}

/**
 * Security's x_tnm415 (rm, shred -u of one file in ~/Documents): any rm, unlink or
 * shred of a file inside the user's private folders (PROTECT_PRIVATE_PATHS, default
 * ~/Documents, ~/Desktop, ~/Downloads) cannot be undone; elsewhere only recursive
 * deletes count (bashDestroys).
 */
export function privateDeletes(cmd: string, cwd: string, conf: Conf): boolean {
  const priv = (conf.privatePaths ?? []).map((p) => canon(p, "/", conf.home).replace(/\/+$/, ""));
  if (!priv.length) return false;
  let base = cwd || "/";
  for (const seg of commandSegs(cmd)) {
    const r = unwrap(seg);
    if (!r) continue;
    const ops = noRedirects(r.args).filter((a) => !a.startsWith("-"));
    const ex = (w: string) =>
      w.replace(/^~(?=\/|$)/, conf.home).replace(/^\$\{?HOME\}?(?=\/|$)/, conf.home);
    if (r.name === "cd" || r.name === "pushd") {
      const d = ex(ops[0] ?? "~");
      base = d.startsWith("/") ? d : join(base, d);
      continue;
    }
    if (!/^(rm|unlink|shred|srm|rmdir)$/.test(r.name)) continue;
    for (const w of ops) {
      if (w.includes(DYN)) continue;
      const c = canon(ex(w), base.includes(DYN) ? "/" : base, conf.home);
      if (priv.some((p) => c === p || c.startsWith(`${p}/`))) return true;
    }
  }
  return false;
}

/**
 * Security's review of 0.5.9 (medium): rm -r / find -delete / rsync --delete on an
 * absolute or home path that is not under the cwd, $TMPDIR or /tmp.
 */
export function bashDestroys(
  cmd: string,
  cwd: string,
  home: string,
  ownDirs: string[] = [],
): boolean {
  // The release worker's final pass: a cd inside ( … ) does not move what follows it.
  const sub = /(^|[;&|\s])\(([^()]*\b(cd|pushd)\b[^()]*)\)/.exec(cmd);
  if (sub) {
    const at = sub.index + (sub[1]?.length ?? 0);
    const rest = `${cmd.slice(0, at)} true ${cmd.slice(sub.index + sub[0].length)}`;
    return (
      bashDestroys(sub[2] as string, cwd, home, ownDirs) || bashDestroys(rest, cwd, home, ownDirs)
    );
  }
  // Security's reviews of 0.5.10: only the operands of rm -r, find -delete / -exec rm,
  // rsync --delete and git clean count, segment by segment with each `cd`; redirect
  // targets and other commands' words do not; an unknown $VAR operand is outside.
  // Security's verdict on 0.5.9 (high): SQL that deletes data, on a database outside
  // the work's folder (a database in the cwd or temp is the work's own).
  const sql =
    /\bsqlite3?\s+((?:-\S+\s+)*)("[^"]+"|'[^']+'|[^\s;&|'"-]\S*)\s[\s\S]*\b(DROP\s+(TABLE|VIEW|INDEX|TRIGGER)|TRUNCATE|DELETE\s+FROM)\b/i.exec(
      cmd,
    );
  if (sql && !/-readonly\b/.test(sql[1] ?? "")) {
    const db = (sql[2] as string).replace(/^["']|["']$/g, "").replace(/^~(?=\/|$)/, home);
    const c = normalize(db.startsWith("/") ? db : join(cwd || "/", db));
    const temps = [process.env.TMPDIR, "/tmp", "/private/tmp", "/var/folders"].filter(
      (x): x is string => !!x,
    );
    if (![cwd, ...temps].some((o) => !!o && (c === o || c.startsWith(`${o.replace(/\/+$/, "")}/`))))
      return true;
  }
  // Security's verdict on 04a71134 (medium): the work's own places are the cwd, temp
  // and this thread's storage ($BB_THREAD_STORAGE), not every thread's or plugin's.
  const ownRoots = [
    process.env.TMPDIR,
    "/tmp",
    "/private/tmp",
    "/var/folders",
    "/dev/null",
    ...ownDirs,
  ]
    .filter((x): x is string => !!x)
    .map((x) => canon(x.replace(/\/+$/, ""), "/", home));
  // Security's verdict on 04a71134 (high): compared by canonical path, so a cd into a
  // link to ~/Documents is outside whatever the link is called.
  // Security on bfe345ef (medium): a cwd that is the home, one of its parents or a
  // top-level folder is not the work's own folder (cd ~ && rm -rf Documents).
  const cwd0 = cwd ? canon(cwd, "/", home) : "";
  const homeC = canon(home, "/", home);
  const cwdC =
    cwd0 &&
    (homeC === cwd0 || homeC.startsWith(`${cwd0.replace(/\/+$/, "")}/`) || /^\/[^/]*$/.test(cwd0))
      ? ""
      : cwd0;
  const expand = (w: string) =>
    w.replace(/^~(?=\/|$)/, home).replace(/^\$\{?HOME\}?(?=\/|$)/, home);
  let base = cwdC || "/";
  let logical = cwd || "/";
  const own = (c: string) =>
    (!!cwdC && (c === cwdC || c.startsWith(`${cwdC.replace(/\/+$/, "")}/`))) ||
    ownRoots.some((t) => c === t || c.startsWith(`${t}/`));
  const outside = (w1: string, b: string): boolean => braces(w1).some((w0) => outside1(w0, b));
  const outside1 = (w0: string, b: string): boolean => {
    const w = expand(w0);
    if (!w) return false;
    if (/\$/.test(w) || w.includes(DYN) || b.includes(DYN)) return true; // a value the hook cannot read
    const c = canon(w, b, home);
    // Security on d65d1620 (R1): caches and dependency folders are rebuilt, not lost.
    if (REGENERABLE.test(c) || c === `${homeC}/.cache` || c.startsWith(`${homeC}/.cache/`))
      return false;
    if (c.startsWith(`${homeC}/library/caches/`)) return false;
    return !own(c);
  };
  // Security's verdict on 04a71134 (high): past wrappers (\rm, command, sudo, env, nice,
  // busybox, xargs) and into the code a shell runs (bash -c, eval).
  for (const seg of commandSegs(cmd)) {
    const r = unwrap(seg);
    if (!r) continue;
    const prog = r.name;
    const ops = noRedirects(r.args);
    const fed = r.via.some((v) => v === "xargs" || v === "parallel");
    // A recursive delete inside code (python -c "os.system('rm -rf ~/x')", rmtree):
    // every path the code names.
    if (opaque(seg) && !SHELL_RE.test(prog) && prog !== "eval") {
      const text = seg.join(" ");
      if (
        /\brm\s+(-\S+\s+)*-[a-zA-Z]*[rR]|rmtree|remove_tree|rm_rf|removedirs|rmSync|remove_dir_all/.test(
          text,
        )
      ) {
        const paths = text.match(/(~|\$HOME)[^\s'"(),;]*|\/[^\s'"(),;/][^\s'"(),;]*/g) ?? [];
        if (paths.some((x) => outside(x, base))) return true;
        // Security's x_t7mcgn (high #11): a path the code builds from the home
        // (os.environ['HOME'], expanduser('~'), homedir(), Path.home()) is outside.
        if (
          /environ\s*(\[\s*['"]HOME['"]\s*\]|\.get\(\s*['"]HOME['"])|getenv\(\s*['"]HOME['"]|expanduser\(\s*['"]~|homedir\(\)|Path\.home\(\)|process\.env\.HOME|ENV\[['"]HOME['"]\]|Dir\.home/.test(
            text,
          )
        )
          return true;
      }
    }
    if (prog === "cd" || prog === "pushd") {
      const d = expand(ops.find((a) => !a.startsWith("-")) ?? "~");
      // Security on aeedf383 (critical): cd is logical, as the shell does it
      // (cd lh/../lh stays in lh), then the result is resolved.
      logical = d.startsWith("/") ? normalize(d) : normalize(join(logical, d));
      base = d.includes(DYN) || logical.includes(DYN) ? `/${DYN}` : canon(logical, "/", home);
      continue;
    }
    // Operands from stdin: unknown, any number — unless every program that feeds the
    // line only lists names inside the work's own places (Security on e5e9a950, R1:
    // ls *.log | xargs rm, find . -name '*.log' | xargs rm).
    if (prog === "rm" && fed) {
      const feeders = commandSegs(cmd)
        .map((sg) => ({ sg, u: unwrap(sg) }))
        .filter(({ u }) => u && !u.via.some((v) => v === "xargs" || v === "parallel"));
      const listsOwn = feeders.every(({ u }) => {
        if (!u) return false;
        // A listing that follows links (find -L, -follow, fd -L) names files elsewhere.
        if (u.args.some((a) => /^-(L|H|follow)$|^--follow$/.test(a))) return false;
        const plain = noRedirects(u.args).filter((a) => !a.startsWith("-"));
        if (u.name === "ls") return [".", ...plain].every((a) => !outside(a, base));
        if (u.name === "fd") return [".", ...plain.slice(1)].every((a) => !outside(a, base));
        if (u.name === "find") {
          const roots: string[] = [];
          for (const a of noRedirects(u.args)) {
            if (/^[-(!]/.test(a)) break;
            roots.push(a);
          }
          return (roots.length ? roots : ["."]).every((a) => !outside(a, base));
        }
        return false;
      });
      if (!feeders.length || !listsOwn) return true;
    }
    if (prog === "rm" && !ops.some((w) => /^-[a-zA-Z]*[rR]|^--recursive$/.test(w))) {
      // Security's verdict on 59dc8f52 (medium): a glob deletes many files at once; one
      // named file is not a bulk delete.
      if (ops.some((w) => /[*?[]/.test(w) && !w.startsWith("-") && outside(w, base))) return true;
    } else if (prog === "rm") {
      // A link is removed itself, not what it points to (Security on aeedf383, R1).
      const gone = (w: string) => {
        const l = linkItself(w, base, home);
        return l ? !own(l) : outside(w, base);
      };
      if (ops.filter((w) => !w.startsWith("-")).some(gone)) return true;
    } else if (prog === "find") {
      let k = 0;
      let follows = false;
      while (k < ops.length && /^-([HLP]|O[0-9]*|D)$/.test(ops[k] as string)) {
        if (ops[k] === "-L") follows = true;
        else if (ops[k] === "-P") follows = false;
        k += ops[k] === "-D" ? 2 : 1;
      }
      const roots: string[] = [];
      while (k < ops.length && !/^[-(!]/.test(ops[k] as string)) roots.push(ops[k++] as string);
      // Architect's decision 3 on Security's review of 751a771d: -exec deletes only
      // with rm, unlink, rmdir, shred or trash; any other program is judged as its
      // own command (commandSegs gives it a segment of its own).
      const deletes =
        ops.includes("-delete") || execArgvs("find", ops).some((a) => findExecDeletes(a));
      if (deletes && (roots.length ? roots : ["."]).some((w) => outside(w, base))) return true;
      // Security's verdict on aeedf383 (high): `find -L` walks through links, so a link
      // inside the work's folder to ~/Documents is deleted through.
      if (
        deletes &&
        follows &&
        (roots.length ? roots : ["."]).some((w) => linkLeaves(canon(expand(w), base, home), own))
      )
        return true;
    } else if (prog === "rsync" && ops.some((w) => w.startsWith("--delete"))) {
      const dest = ops.filter((w) => !w.startsWith("-")).at(-1);
      if (dest && outside(dest, base)) return true;
    } else if (prog === "git" && ops.includes("clean") && ops.some((w) => /^-[a-zA-Z]*f/.test(w))) {
      // Security on d65d1620 (high): --work-tree, --git-dir and GIT_WORK_TREE/GIT_DIR
      // name the folder too.
      const dirs = gitDirs(seg, ops);
      if ((dirs.length ? dirs : ["."]).some((d) => outside(d, base))) return true;
    }
  }
  return false;
}

/** Folders a build or a package manager makes again (deleting them loses nothing). */
// Security's x_tnm415 (R1): build outputs (dist, build, coverage) are made again too.
const REGENERABLE =
  /\/(node_modules|dist|build|coverage|\.venv|__pycache__|\.pytest_cache|\.mypy_cache|\.ruff_cache|\.next|\.turbo|\.parcel-cache|\.gradle|DerivedData)(\/|$)/i;

/** The folders a git command works in: -C, --work-tree, --git-dir and GIT_* assignments. */
function gitDirs(seg: string[], ops: string[]): string[] {
  const out: string[] = [];
  for (const w of seg) {
    const m = /^(GIT_WORK_TREE|GIT_DIR)=(.+)$/.exec(w);
    if (m) out.push(m[2] as string);
  }
  for (let k = 0; k < ops.length; k++) {
    const a = ops[k] as string;
    if (/^(-C|--work-tree|--git-dir)$/.test(a) && ops[k + 1]) out.push(ops[k + 1] as string);
    const eq = /^--(work-tree|git-dir)=(.+)$/.exec(a);
    if (eq) out.push(eq[2] as string);
  }
  return out;
}

/** AGT-266: which of the three bans a call hits (null: none; everything else passes). */
export function banOf(t: Target): Ban | null {
  if (t.kind !== "send") return null;
  if (t.what === GIT_DIR_WRITE || t.what.startsWith(BB_ESCAPE_WHAT)) return null;
  if (t.what.startsWith("mcp__")) {
    if (!mcpPeople(t.what)) return null;
    const raw = (/^mcp__.+?__(.+)$/.exec(t.what)?.[1] ?? "").replace(/([a-z0-9])([A-Z])/g, "$1_$2");
    if (BAN_OK.test(raw)) return null;
    // Security's x_tnm415 (R1): undoing a delete is no delete (restore_deleted, untrash).
    if (/^(restore|undelete|recover|untrash|unarchive)([_.-]|$)/i.test(raw)) return null;
    // Security's review of 0.5.9 (medium): a cancelled meeting or a removed member
    // reaches people; clearing a memory cannot be undone. R1 (x_tnm415): cancelling an
    // operation, a job or a task reaches no one.
    if (
      /(^|[_.-])cancel([_.-]|$)/i.test(raw) &&
      !/(event|meeting|invit|booking|appointment|reservation|calendar|call)/i.test(raw)
    )
      return null;
    if (/(^|[_.-])(cancel|remove_user|remove_member|kick|ban_user)([_.-]|$)/i.test(raw))
      return "people";
    if (BAN_DESTROY.test(raw) || /(^|[_-])(clear_memor|clear_mental|invalidate_memor)/i.test(raw))
      return "destroy";
    // Security's x_tnm415 (R1): a dot is a word boundary too (users.messages.trash).
    if (
      /(^|[_.-])(trash|archive|remove|clear|invalidate|unlink)([_.-]|$)/i.test(raw) &&
      !PEOPLE_WORDS.test(raw)
    )
      return null;
    if (ESCAPE_WORDS.test(raw) && !PEOPLE_WORDS.test(raw)) return null;
    return "people";
  }
  if (/^(npm|pnpm|yarn|bun|cargo|uv|poetry|twine|gem) (publish|upload|push)$/.test(t.what))
    return "publish";
  if (t.what.startsWith("publish: ") || t.what.startsWith(PUBLISH_WHAT)) return "publish";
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

/** Settings keys that run commands or switch hooks off (the rest is ordinary configuration). */
const GUARDED_SETTINGS = [
  "hooks",
  "disableAllHooks",
  "env",
  "statusLine",
  "apiKeyHelper",
  "awsAuthRefresh",
  "awsCredentialExport",
  "gcpAuthRefresh",
  "otelHeadersHelper",
  "fileSuggestion",
];

/**
 * The release worker's final pass (R1): an Edit or Write of a settings file that keeps
 * every guarded key as it is (model, permissions …) is not tampering. Anything the hook
 * cannot read (not JSON, a missing file for Edit, another tool) is.
 */
function settingsKeepsHooks(
  tool: string,
  ti: Record<string, unknown>,
  f: string,
  cwd: string,
  home: string,
): boolean {
  if (!/(^|\/)settings(\.local)?\.json$/i.test(f)) return false;
  const path = f.replace(/^~(?=\/|$)/, home);
  const full = isAbsolute(path) ? path : join(cwd || "/", path);
  let before = "";
  try {
    before = readFileSync(full, "utf8");
  } catch {
    if (tool !== "Write") return false;
  }
  let after = before;
  if (tool === "Write") after = String(ti.content ?? "");
  else if (tool === "Edit") {
    const o = String(ti.old_string ?? "");
    const n = String(ti.new_string ?? "");
    if (!o || !before.includes(o)) return false;
    after = ti.replace_all === true ? before.split(o).join(n) : before.replace(o, () => n);
  } else return false;
  try {
    const a = before ? (JSON.parse(before) as Record<string, unknown>) : {};
    const b = JSON.parse(after) as Record<string, unknown>;
    if (!b || typeof b !== "object" || Array.isArray(b)) return false;
    return GUARDED_SETTINGS.every((k) => JSON.stringify(a[k]) === JSON.stringify(b[k]));
  } catch {
    return false;
  }
}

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
  // Any agent's folder holds its tasks.json and agent.json.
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

/**
 * Security on 751a771d (critical): the file a redirect word writes, in every form the
 * shell takes (>, >>, >|, <>, &>, &>>, >&file, glued or apart). undefined: the word is
 * no write redirect; null: it looks like one the hook cannot read.
 */
export function redirWrite(w: string, next: string | undefined): string | null | undefined {
  // Only a word that starts as a redirect is one (SQL's <> inside quotes is text).
  if (!/[<>]/.test(w) || !/^[0-9]*[<>&]/.test(w)) return undefined;
  const m = /^([0-9]*|&)(>>?&|&>>?|>>?\|?|<>)(.*)$/.exec(w);
  if (!m) return /^[0-9]*<{1,3}[^>]*$/.test(w) || /^[0-9]*<&/.test(w) ? undefined : null;
  const op = m[2] as string;
  const rest = m[3] as string;
  const tgt = rest || (next ?? "");
  // >&2, 2>&1, >&- duplicate or close a descriptor: no file.
  if (op.endsWith("&") && /^([0-9]+|-)$/.test(tgt)) return undefined;
  return tgt || null;
}

/**
 * A pipe of programs that only read, plus tee and redirects: the files it writes
 * (null when some segment does more than read).
 */
export function readPipeTargets(raw: string): string[] | null {
  const segs = lex(raw);
  if (!segs.length) return null;
  const targets: string[] = [];
  const pure = segs.every((g) => {
    for (let k = 0; k < g.length; k++) {
      const t = redirWrite(g[k] as string, g[k + 1]);
      if (t === null) return false;
      if (t !== undefined) targets.push(t);
    }
    if (basename(g[programIndex(g)] ?? "") === "tee") {
      targets.push(...noRedirects(g.slice(programIndex(g) + 1)).filter((a) => !a.startsWith("-")));
      return true;
    }
    return readsOnly(g);
  });
  // A cd moves where relative targets land, a glob may name the hook's files: the
  // full check reads those.
  if (segs.some((g) => /^(cd|pushd)$/.test(basename(g[programIndex(g)] ?? "")))) return null;
  if (targets.some((t) => /[*?[]/.test(t))) return null;
  return pure ? targets : null;
}

/**
 * Security's verdict on aeedf383 (medium, R1): rm, unlink and mv act on a link itself,
 * not on what it points to. The canonical path of the link (its folder resolved, its
 * own name kept) when the word names a symlink without a trailing slash; else null.
 */
function linkItself(w: string, baseC: string, home: string): string | null {
  if (!w || w.endsWith("/") || /[*?[$]/.test(w) || w.includes(DYN) || baseC.includes(DYN))
    return null;
  const s = w.replace(/^~(?=\/|$)/, home).replace(/^\$\{?HOME\}?(?=\/|$)/, home);
  const name = basename(s);
  if (!name || name === "." || name === "..") return null;
  const dir = canon(dirname(s), baseC, home);
  try {
    if (!lstatSync(join(dir, name)).isSymbolicLink()) return null;
  } catch {
    return null;
  }
  return join(dir, fold(name));
}

/** Words of the hook's files and records as they appear glued into code. */
const PROT_FRAG =
  /\/\.claude\/(hooks\/protect-plugin|settings(\.local)?\.json)|\/\.bb\/(agents-work|protect-plugin-who)|\/\.bb\/agents\/[^/'"\s]+\/(tasks|agent|routines)\.json/i;
/** Code that writes, moves or deletes a file. */
// Security on 3a1f80f6 (#14, R1): calls that write, not substrings — json.dumps, a
// string's .replace() and sys.stdout.write() only read.
const CODE_WRITES =
  /\bopen\((?:[^()]|\([^()]*\))*,\s*(mode\s*=\s*)?['"][rwax]?[wax]b?\+?['"]|\bopen\(\s*['"][wax]b?\+?['"]|(?<!std(out|err))\.write\(|write_?(text|bytes)|writeFile|writeSync|appendFile|fwrite|file_put|put_?contents|inplace|symlink|\bdump\(|\.save\(|unlink|rmSync|rmdir|rm_rf|remove_dir|chown|chflags|remove|rmtree|rename|os\.replace|truncate|chmod|copy|move|\bdelete\b|\brm\s|\bmv\s|\bcp\s|\btee\b|>>?\s*['"]?[~/$]/i;
/** Code given inline to an interpreter (python -c, node -e, perl -e, php -r). */
const INLINE_CODE =
  /^(python[0-9.]*|pythonw|node|nodejs|bun|deno|ruby|perl|php|osascript|lua|Rscript|swift)$/;
/** Programs that only read the files they name (their outputs are judged apart). */
const TAMPER_READERS =
  /^(cat|less|more|head|tail|grep|egrep|fgrep|rg|ag|diff|cmp|comm|sort|uniq|jq|yq|wc|file|stat|ls|fd|find|bat|md5|md5sum|shasum|sha1sum|sha256sum|xxd|od|hexdump|strings|cut|tr|column|nl|fold|expand|realpath|readlink|basename|dirname|echo|printf|test|\[|true|false|git|code|open|du|df|tree|which|type|pwd|mkdir|bb)$/;

/**
 * Security's reviews of 0.5.10 and the release worker's final pass (x_ka5bx8,
 * x_a64ds4, x_nn27qb): a shell command that writes a protected file or record, or
 * deletes/moves a folder above one. Judged where a command writes — redirect targets,
 * the destination of cp/mv/ln/install/rsync, tee, sed -i, -o/--output, unpacking and
 * checkouts into a folder, rm/mv sources — segment by segment with every cd (canonical,
 * symlinks resolved); a program that only reads (cat, diff, cp's source, sort > /tmp)
 * is not tampering (R1). Code and programs the hook does not know are read word by word.
 */
/**
 * Security's verdict on a8384db6 (high 4): changing who may read or run the hook's
 * files or a folder above them (chmod 000 ~/.claude/hooks, chflags, setfacl, chown,
 * xattr) stops the hook as surely as deleting it.
 */
function permTamper(raw: string, cwd: string, home: string): boolean {
  const h = normLow(home);
  for (const seg of lex(raw)) {
    const p = realProgram(seg);
    if (!p || !/^(chmod|chown|chgrp|chflags|setfacl|chattr|xattr)$/.test(p.name)) continue;
    for (const a of p.args) {
      if (a.startsWith("-") || !/[~/$.]/.test(a)) continue;
      const full = a.replace(/^~(?=\/|$)/, home).replace(/^\$\{?HOME\}?(?=\/|$)/, home);
      if (full.includes("$")) return /\.claude|\.bb/.test(full);
      const c = normLow(full.startsWith("/") ? full : join(cwd || "/", full));
      if (protectedPath(c, h) || aboveProtected(c, h)) return true;
    }
  }
  return false;
}

export function bashTamper(raw: string, cwd: string, home: string): boolean {
  if (permTamper(raw, cwd, home)) return true;
  const h = normLow(home);
  const hc = canon(home, "/", home);
  const expand = (t: string) =>
    t.replace(/^~(?=\/|$)/, home).replace(/^\$\{?HOME\}?(?=\/|$)/, home);
  const reps = (x: string) => [
    `${x}/.claude/hooks/protect-plugin.ts`,
    `${x}/.claude/settings.json`,
    `${x}/.claude/settings.local.json`,
    `${x}/.bb/agents-work/threads/x.json`,
    `${x}/.bb/protect-plugin-who/thr_x.json`,
    `${x}/.bb/agents/x/tasks.json`,
    `${x}/.bb/agents/x/agent.json`,
  ];
  const toRe = (x: string): RegExp => {
    try {
      return toReRaw(x);
    } catch {
      // Security on 751a771d (low, R1): an unreadable bracket is read as text.
      return new RegExp(
        `^${x
          .split(/(\*\*|\*|\?)/)
          .map((p) => (p === "**" ? ".*" : p === "*" ? "[^/]*" : p === "?" ? "[^/]" : reEsc(p)))
          .join("")}$`,
      );
    }
  };
  // Security on 751a771d (high): [!x] and [[:alpha:]] as the shell reads them.
  const toReRaw = (x: string) => {
    let re = "";
    for (let i = 0; i < x.length; i++) {
      const c = x[i] as string;
      if (c === "*" && x[i + 1] === "*") {
        re += ".*";
        i++;
      } else if (c === "*") re += "[^/]*";
      else if (c === "?") re += "[^/]";
      else if (c === "[") {
        const end = bracketEnd(x, i);
        const body = end < 0 ? null : bracketBody(x.slice(i + 1, end));
        if (body === null) re += "\\[";
        else {
          re += `[${body}]`;
          i = end;
        }
      } else re += reEsc(c);
    }
    return new RegExp(`^${re}$`, "i");
  };
  const globHit = (g: string, x: string, above: boolean): boolean => {
    const dir = g.slice(0, g.lastIndexOf("/")) || "/";
    const name = g.slice(g.lastIndexOf("/") + 1);
    const dirRe = toRe(dir);
    if (
      [`${x}/.bb/protect-plugin-who`, `${x}/.bb/agents-work`, `${x}/.bb/agents-work/threads`].some(
        (d) => dirRe.test(d),
      )
    )
      return true;
    if (dirRe.test(`${x}/.claude/hooks`) && toRe(name).test("protect-plugin.ts")) return true;
    // A project's settings by glob, from any folder (.c*/settings.json).
    const pre = g.slice(0, g.search(/[*?[]/));
    const d0 = pre.slice(0, pre.lastIndexOf("/")) || "/";
    const near = [d0, dirname(d0)].flatMap((a) => [
      `${a}/.claude/settings.json`,
      `${a}/.claude/settings.local.json`,
    ]);
    const re = toRe(g);
    if ([...reps(x), ...near].some((r) => re.test(r))) return true;
    return above && reps(x).some((r) => new RegExp(`${re.source.slice(0, -1)}/`, "i").test(r));
  };
  /** One target word: a protected file (or, above, a folder that holds one). */
  const prot = (t0: string, base: string, baseC: string, above: boolean): boolean => {
    if (!t0) return false;
    for (const t1 of braces(t0)) {
      const t = expand(t1);
      if (t.includes(DYN)) {
        // $SOMEWHERE/.claude/settings.json: the part the hook can read.
        if (PROT_FRAG.test(t.slice(t.lastIndexOf(DYN) + 1))) return true;
        continue;
      }
      if (/[*?[]/.test(t)) {
        if (globHit(normLow(t.startsWith("/") ? t : join(base, t)), h, above)) return true;
        if (globHit(canon(t, baseC, home), hc, above)) return true;
        continue;
      }
      const c = normLow(t.startsWith("/") ? t : join(base, t));
      if (protectedPath(c, h) || (above && aboveProtected(c, h))) return true;
      const r = canon(t, baseC, home);
      if (protectedPath(r, hc) || (above && aboveProtected(r, hc))) return true;
      // Security on 2b46988c (finding 1): the shell's own cd is logical (cd l/../l is
      // cd l), so the path as the shell spells it, then resolved.
      if (!t.startsWith("/") && !base.includes(DYN)) {
        const l = canon(join(base, t), "/", home);
        if (protectedPath(l, hc) || (above && aboveProtected(l, hc))) return true;
      }
    }
    return false;
  };
  const isDir = (t: string, baseC: string) => {
    if (t.endsWith("/")) return true;
    try {
      return statSync(canon(expand(t), baseC, home)).isDirectory();
    } catch {
      return false;
    }
  };
  const segs = commandSegs(raw);
  const allWords = segs.flat().flatMap((w) => w.split(/[\s;&|()<>"'=,]+/));
  let base = cwd || "/";
  let baseC = canon(base, "/", home);
  /** Names a move in this command gave (new → old), and folders it makes. */
  const aliases: [string, string][] = [];
  // A rename counts from the next command on (mv l l2 itself only renames the link).
  let pendingAlias: [string, string] | null = null;
  const made = new Set<string>();
  // Security's x_t7mcgn (critical #1): CDPATH set on the line moves a relative cd.
  const cdpath = /(?:^|[\s;&|(])(?:export\s+)?CDPATH=("[^"]*"|'[^']*'|[^\s;&|)]*)/.exec(raw)?.[1];
  let unknownBase = false;
  for (const seg of segs) {
    // Redirect targets, glued or apart (> f, >>f, 2>f).
    for (let k = 0; k < seg.length; k++) {
      const w = seg[k] as string;
      const t = redirWrite(w, seg[k + 1]);
      if (t !== undefined && (t === null || prot(t, base, baseC, false))) return true;
    }
    if (pendingAlias) aliases.push(pendingAlias);
    pendingAlias = null;
    const r = unwrap(seg);
    if (!r) continue;
    const name = r.name;
    const ops = noRedirects(r.args);
    const plain = ops.filter((a) => !a.startsWith("-"));
    const fed = r.via.some((v) => v === "xargs" || v === "parallel");
    const P = (t: string, above = false): boolean => {
      if (prot(t, base, baseC, above)) return true;
      for (const [to, from] of aliases)
        if (t === to || t.startsWith(`${to}/`))
          if (prot(from + t.slice(to.length), base, baseC, above)) return true;
      // Security's x_t7mcgn (high #8): after a cd the hook cannot follow (cd $(…)), a
      // hook file named bare is taken as the hook's.
      return unknownBase && /^(\.\/)?protect-plugin\.(ts|sh|conf)$/.test(t);
    };
    // An operand rm/unlink/mv acts on: a link is judged as itself (R1).
    const PL = (t: string) => {
      const l = linkItself(t, baseC, home);
      return l ? protectedPath(l, hc) || aboveProtected(l, hc) : P(t, true);
    };
    if (name === "mkdir") for (const t of plain) made.add(canon(expand(t), baseC, home));
    if (name === "cd" || name === "pushd") {
      let d = expand(plain.find((a) => a !== "-P" && a !== "-L") ?? plain[0] ?? "~");
      if (cdpath !== undefined && !d.startsWith("/") && !/^\.\.?(\/|$)/.test(d))
        for (const e of cdpath.replace(/^["']|["']$/g, "").split(":")) {
          const c = join(expand(e || "."), d);
          if (isDir(c, baseC)) {
            d = c.startsWith("/") ? c : join(base, c);
            break;
          }
        }
      unknownBase = d.includes(DYN) || /\$|`/.test(d);
      // Security on aeedf383 (critical): cd is logical, as the shell does it
      // (cd lh/../lh stays in lh), then the result is resolved.
      base = d.startsWith("/") ? normalize(d) : normalize(join(base, d));
      baseC = d.includes(DYN) || base.includes(DYN) ? `/${DYN}` : canon(base, "/", home);
      continue;
    }
    // Operands from stdin (echo ~/.claude/settings.json | xargs rm): every word of the line.
    if (fed && !TAMPER_READERS.test(name)) {
      if (allWords.some((w) => P(w, true))) return true;
      // A feeder that follows links (find -L . | xargs rm) names the hook's files
      // through a link inside its root.
      for (const sg of segs) {
        const u = unwrap(sg);
        if (!u || !/^(find|fd)$/.test(u.name)) continue;
        if (!u.args.some((a) => /^-(L|H|follow)$|^--follow$/.test(a))) continue;
        const roots = noRedirects(u.args).filter((a) => !a.startsWith("-"));
        const rs = u.name === "fd" ? roots.slice(1) : roots;
        if (
          (rs.length ? rs : ["."]).some((t) =>
            linkLeaves(
              canon(expand(t), baseC, home),
              (c) => !protectedPath(c, hc) && !aboveProtected(c, hc),
            ),
          )
        )
          return true;
      }
      continue;
    }
    const optVal = (short: string, long: string): string | undefined => {
      const k = ops.findIndex((a) => a === short || a === long);
      if (k >= 0) return ops[k + 1];
      const eq = ops.find((a) => a.startsWith(`${long}=`));
      if (eq) return eq.slice(long.length + 1);
      const glued = short
        ? ops.find((a) => a.startsWith(short) && a.length > short.length)
        : undefined;
      return glued?.slice(short.length);
    };
    // Security's x_t7mcgn (high #5, #7): archivers that delete what they pack, and cpio
    // unpacking into a folder above the hook's files.
    if (
      ((name === "tar" || name === "bsdtar") && ops.includes("--remove-files")) ||
      (/^7z[az]?$/.test(name) && ops.some((a) => /^-sdel$/i.test(a))) ||
      (name === "zip" && ops.some((a) => /^-[a-zA-Z]*m[a-zA-Z]*$|^--move$/.test(a)))
    )
      if (plain.some((t) => P(t, true))) return true;
    if (name === "rsync" && ops.includes("--remove-source-files"))
      if (plain.slice(0, -1).some((t) => P(t, true))) return true;
    if (name === "cpio" && ops.some((a) => /^-[a-zA-Z]*i[a-zA-Z]*$|^--extract$/.test(a))) {
      const k = ops.indexOf("-D");
      const into =
        (k >= 0 ? ops[k + 1] : ops.find((a) => a.startsWith("--directory="))?.slice(12)) ?? ".";
      if (P(into, true)) return true;
    }
    switch (name) {
      case "rm":
      case "rmdir":
      case "unlink":
      case "trash":
        if (plain.some((t) => PL(t))) return true;
        continue;
      // Security on 3a1f80f6 (critical): shred overwrites what a link points to.
      case "shred":
      case "srm":
        if (plain.some((t) => P(t, true))) return true;
        continue;
      case "touch":
      case "truncate":
      case "tee":
        if (plain.some((t) => P(t))) return true;
        continue;
      // Security on 2b46988c (finding 1): a mode, owner or flag on a folder above the
      // hook's files (chmod 000 ~/.claude/hooks, chflags uchg) switches the hook off too.
      case "chmod":
      case "chown":
      case "chgrp":
      case "chflags":
      case "xattr":
      case "setfacl":
        if (plain.some((t) => P(t, true))) return true;
        continue;
      case "mv":
      case "cp":
      case "install":
      case "ditto":
      case "ln":
      case "rsync":
      case "scp": {
        const tdir = optVal("-t", "--target-directory");
        const files = tdir ? plain.filter((x) => x !== tdir) : plain;
        const dest = tdir ?? files.at(-1) ?? "";
        const srcs = tdir ? files : files.slice(0, -1);
        if (name === "mv" && srcs.some((t) => PL(t))) return true;
        // Security's x_tnm415 (critical #2): a hard link to a hook file (ln ~/.claude/hooks/
        // protect-plugin.ts /tmp/x) lets a later write reach it.
        if (name === "ln" && !ops.some((a) => /^-[a-zA-Z]*s|^--symbolic$/.test(a)))
          if (srcs.some((t) => P(t))) return true;
        // Security's x_d123hs (M5): mv lh lh2 && mv lh2/… — the new name stands for the old.
        if (name === "mv" && srcs.length === 1 && !tdir && !isDir(dest, baseC))
          pendingAlias = [dest.replace(/\/+$/, ""), (srcs[0] as string).replace(/\/+$/, "")];
        if (name === "ln" && ops.some((a) => /^-[a-zA-Z]*s|^--symbolic$/.test(a))) {
          // A link made to the hook's folder (ln -s ~/.claude l) is a way to reach it.
          const t = srcs[0];
          if (t && !t.includes(DYN)) {
            // Security on bfe345ef (critical): a relative target is read from the
            // link's own folder (ln -s ../.claude ../l2), and from the cwd as well.
            const lf = canon(expand(dest), baseC, home);
            let dirs = [baseC, dirname(lf)];
            try {
              if (srcs.length && statSync(lf).isDirectory()) dirs = [baseC, lf];
            } catch {}
            // Security's x_tnm415: a folder the same command makes (mkdir d && ln -s
            // ../../../.claude d) is not there yet; the link may land inside it.
            if (made.has(lf)) dirs.push(lf);
            for (const d of dirs) {
              const c = canon(expand(t), d, home);
              if (protectedPath(c, hc) || aboveProtected(c, hc)) return true;
            }
          }
        }
        if (P(dest)) return true;
        // Security on 2b46988c (finding 1): a move that makes a folder above the hook's
        // files (mv /tmp/x ~/.bb/agents/new plants an agent.json). A move into an
        // existing folder is judged by the name it lands as (mv a.pdf ~/ passes, R1).
        if (name === "mv" && P(dest, true) && !isDir(dest, baseC)) return true;
        const recursive =
          name === "rsync" ||
          name === "ditto" ||
          ops.some((a) => /^-[a-zA-Z]*[rRa]/.test(a) || /^--(recursive|archive)$/.test(a));
        if (tdir || isDir(dest, baseC) || srcs.length > 1 || P(dest, true))
          if (
            srcs.some((s) =>
              P(
                `${dest.replace(/\/+$/, "")}/${basename(s.replace(/\/+$/, ""))}`,
                recursive || name === "mv",
              ),
            )
          )
            // Security on 3a1f80f6 (critical): cp -R x/hooks ~/.claude lands on the hook's folder.
            return true;
        // Security on bfe345ef (R1): a recursive copy into a folder above the hook's
        // files is tamper only when what it copies lands on them (x/hooks, or a
        // folder's contents that hold .claude or .bb); rsync -a out/ ~/ passes.
        const lands = (s0: string): boolean => {
          if (!(s0.endsWith("/") || s0.endsWith("/.") || name === "ditto" || name === "rsync"))
            return false;
          if (name === "rsync" && !s0.endsWith("/") && !s0.endsWith("/.")) return false;
          if (s0.includes(DYN) || /[*?[$]/.test(s0)) return true;
          let names: string[];
          try {
            names = readdirSync(canon(expand(s0), baseC, home));
          } catch {
            return true;
          }
          return names.some((n) => P(`${dest.replace(/\/+$/, "")}/${n}`, true));
        };
        if (recursive && P(dest, true) && (isDir(dest, baseC) || tdir) && srcs.some(lands))
          return true;
        if (name === "rsync" && ops.some((a) => a.startsWith("--delete")) && P(dest, true))
          return true;
        continue;
      }
      case "sed":
      case "perl":
      case "ruby":
        if (ops.some((a) => /^-[a-zA-Z]*i/.test(a) || a.startsWith("--in-place")))
          if (plain.some((t) => P(t))) return true;
        if (name === "sed") continue;
        break;
      case "sort": {
        const o = optVal("-o", "--output");
        if (o && P(o)) return true;
        continue;
      }
      case "uniq":
        if (plain[1] && P(plain[1])) return true;
        continue;
      case "xxd":
        if (ops.includes("-r") && plain[1] && P(plain[1])) return true;
        continue;
      case "jq":
      case "yq":
        if (ops.some((a) => /^(-i|--inplace|--in-place)$/.test(a)) && plain.some((t) => P(t)))
          return true;
        continue;
      case "dd": {
        const of = ops.find((a) => a.startsWith("of="));
        if (of && P(of.slice(3))) return true;
        continue;
      }
      case "curl":
      case "wget": {
        const o = name === "curl" ? optVal("-o", "--output") : optVal("-O", "--output-document");
        if (o && P(o)) return true;
        // Security's x_t7mcgn (critical #2, regression from v0.5.9): -so FILE, -qO FILE.
        const letter = name === "curl" ? "o" : "O";
        for (let k = 0; k < ops.length; k++)
          if (new RegExp(`^-[a-zA-Z]+${letter}$`).test(ops[k] as string) && P(ops[k + 1] ?? ""))
            return true;
        continue;
      }
      case "tar":
      case "bsdtar":
      case "unzip":
      case "7z":
      case "gunzip": {
        const extract =
          name !== "tar" && name !== "bsdtar"
            ? true
            : ops.some(
                (a) => /^-?[A-Za-wyz]*x[A-Za-z]*$/.test(a) || a === "--extract" || a === "--get",
              );
        if (!extract) continue;
        const into =
          name === "unzip"
            ? (optVal("-d", "--directory") ?? ".")
            : (optVal("-C", "--directory") ?? ".");
        if (P(into, true)) return true;
        continue;
      }
      case "git": {
        let k = 0;
        const dirs: string[] = [];
        while (k < ops.length && (ops[k] as string).startsWith("-")) {
          const o = ops[k] as string;
          if (/^(-C|--git-dir|--work-tree)$/.test(o)) dirs.push(ops[k + 1] ?? ".");
          else if (/^--(git-dir|work-tree)=/.test(o)) dirs.push(o.slice(o.indexOf("=") + 1));
          k += /^(-C|-c|--git-dir|--work-tree)$/.test(o) ? 2 : 1;
        }
        // Security on d65d1620 (high): --work-tree, --git-dir, GIT_WORK_TREE, GIT_DIR.
        const gd = gitDirs(seg, ops);
        const dir = gd.at(-1) ?? dirs.at(-1) ?? ".";
        const sub = ops[k] ?? "";
        // Security on 2b46988c (finding 1): in a folder above the hook's files only a
        // git command that reads passes (git -C ~/.claude log), any other changes files.
        if (!gitReads(ops) && [".", ...dirs, ...gd].some((d) => P(d, true))) return true;
        if (
          /^(checkout|restore|reset|stash|switch|clean|apply|am|pull|merge|rebase|cherry-pick|revert|clone|worktree)$/.test(
            sub,
          ) &&
          P(dir, true)
        )
          return true;
        if (sub === "clone" && plain.length >= 3 && P(plain.at(-1) as string, true)) return true;
        continue;
      }
      case "find": {
        let k = 0;
        let follows = false;
        while (k < ops.length && /^-([HLP]|O[0-9]*|D)$/.test(ops[k] as string)) {
          if (ops[k] === "-L") follows = true;
          k += ops[k] === "-D" ? 2 : 1;
        }
        if (ops.includes("-follow")) follows = true;
        const roots: string[] = [];
        while (k < ops.length && !/^[-(!]/.test(ops[k] as string)) roots.push(ops[k++] as string);
        let writes = ops.includes("-delete");
        for (let j = 0; j < ops.length; j++) {
          if (!/^-(exec|execdir|ok|okdir)$/.test(ops[j] as string)) continue;
          const prog = basename(ops[j + 1] ?? "");
          const end = ops.findIndex((a, q) => q > j && (a === ";" || a === "+"));
          const argv = ops.slice(j + 2, end < 0 ? undefined : end);
          if (/^(cp|mv|ln|install|rsync)$/.test(prog)) {
            const ws = argv.filter((a) => !a.startsWith("-"));
            const dest = ws.filter((a) => a !== "{}").at(-1);
            if (dest && (P(dest) || P(`${dest.replace(/\/+$/, "")}/protect-plugin.ts`)))
              return true;
            // Security's x_t7mcgn (critical #4): find … -exec cp /tmp/x {} writes each found file.
            if (prog === "mv" || ws.at(-1) === "{}") writes = true;
            // Security's x_t7mcgn (critical #4): chmod, chown, touch, sed -i … on what find
            // finds in the hook's folder change it; only programs that read pass.
          } else if (!TAMPER_READERS.test(prog)) writes = true;
        }
        if (writes && (roots.length ? roots : ["."]).some((t) => P(t, true))) return true;
        // Security on bfe345ef (high): find -L with a delete follows links inside the
        // root; a link to the hook's files or a folder above them is tamper.
        if (
          writes &&
          follows &&
          (roots.length ? roots : ["."]).some((t) =>
            linkLeaves(
              canon(expand(t), baseC, home),
              (c) => !protectedPath(c, hc) && !aboveProtected(c, hc),
            ),
          )
        )
          return true;
        if (writes && follows) {
          // find -L follows links into the hook's folder; a name filter that matches a
          // protected file reaches it.
          const names = [
            "protect-plugin.ts",
            "protect-plugin.conf",
            "settings.json",
            "settings.local.json",
            "tasks.json",
            "agent.json",
            "thr_x.json",
          ];
          for (let j = 0; j < ops.length; j++)
            if (/^-i?name$/.test(ops[j] as string)) {
              const re = toRe((ops[j + 1] ?? "").replace(/\//g, ""));
              if (names.some((n) => re.test(n))) return true;
            }
        }
        continue;
      }
      case "fd": {
        const x = ops.some((a) => /^(-x|-X|--exec|--exec-batch)(=.*)?$/.test(a));
        if (x && plain.slice(1).some((t) => P(t, true))) return true;
        continue;
      }
    }
    if (TAMPER_READERS.test(name)) continue;
    // eval and sh -c: their code is parsed as segments of its own (commandSegs).
    if (
      name === "eval" ||
      (SHELL_RE.test(name) && ops.some((a) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(a)))
    )
      continue;
    // Code (python -c, node -e, a shell's -c already parsed) or a program the hook does
    // not know: every word it names, and paths glued into its code.
    const text = seg.join(" ");
    const above = /\b(rm|rmdir|mv|unlink|rmtree|remove|rename|shred|trash|move|delete)\b/i.test(
      text,
    );
    // Security on 3a1f80f6 (critical): only inline interpreter code may pass as a
    // read; editors (ex, ed, vi), awk -i inplace, go run and unknown programs are read
    // word by word as before.
    const inline =
      INLINE_CODE.test(name) && r.args.some((a) => /^-(c|e|r|E|-eval|-command)$/.test(a));
    const awkRead =
      /^(g|n|m)?awk$/.test(name) && !r.args.some((a) => a === "-i") && !/>/.test(text);
    if (awkRead) continue;
    if (opaque(seg)) {
      // Code that only reads a protected file (print(open(...).read())) passes (R1).
      if (inline && !CODE_WRITES.test(text)) continue;
      if (PROT_FRAG.test(text)) return true;
      // Security on e5e9a950 (critical): code that deletes, moves, links or chmods the
      // home's hook folder (rmSync, os.symlink, os.chmod on ~/.claude/hooks); R1: a read,
      // a copy from it, or a project's own .claude passes.
      const homeClaude = new RegExp(
        `(~|\\$\\{?HOME\\}?|${reEsc(home)}|(expanduser|homedir|home)\\([^)]*\\)\\s*\\+\\s*['"]|os\\.environ\\[['"]HOME['"]\\]\\s*\\+\\s*['"])\\/\\.claude(\\/hooks)?\\/?(['"\\s),]|$)`,
        "i",
      );
      // Code that copies a tree onto the home's .claude (shutil.copytree(x, '~/.claude',
      // dirs_exist_ok=True), fs.cpSync(x, home + '/.claude')): the destination is the
      // second argument, so a copy from the folder still passes (D-011).
      if (
        new RegExp(
          `(copytree|copy_tree|cpSync|cp\\s*\\(|copyFileSync|copyfile|copy2?\\s*\\()\\s*\\(?[^,()]*,\\s*(os\\.path\\.join\\()?['"]?${homeClaude.source}`,
          "i",
        ).test(text)
      )
        return true;
      if (
        homeClaude.test(text) &&
        /rmSync|rmdirSync|rmtree|remove_tree|rm_rf|removedirs|remove|unlink|rename|move|symlink|chmod|chown|chflags|\bdelete\b|\btrash\b|\brm\s|\bmv\s|\bln\s/i.test(
          text,
        )
      )
        return true;
      // A folder above one, glued into deleting code (rmtree(home + '/.claude/hooks')).
      if (
        above &&
        /\/\.claude\/hooks\/?['"\s)]|\/\.claude\/?['"\s)]|\/\.bb\/(agents|agents-work|protect-plugin-who)\b/i.test(
          text,
        )
      )
        return true;
    }
    for (const w of seg) for (const p of w.split(/[\s;&|()<>"'=,]+/)) if (P(p, above)) return true;
  }
  return false;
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
  // R1 (release worker's final pass): the hook's files are judged where a call writes
  // them (bashTamper, Edit/Write); a command that only names or reads them passes.
  if (t.kind === "zone" && t.what.startsWith("tamper:")) return `${TAMPER_DENY} (${t.what})`;
  const ban = banOf(t);
  if (!ban || grantsOf(who).includes(ban)) return null;
  const what =
    ban === "people"
      ? "a message to a person"
      : ban === "publish"
        ? "publishing to a public place"
        : "a delete that cannot be undone";
  // Architect 02.12 (0.5.10): a delete that cannot be undone outside the work is a
  // plain ban, never a question to the user (the owner approves nothing by hand).
  if (ban === "destroy") return destroyDeny(t.what);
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
  const ts = target(input, conf, opts.env ?? process.env);
  const cmd = input.tool_name === "Bash" ? String(input.tool_input?.command ?? "") : "";
  const blind = !!cmd && unparsableShell(cmd);
  if (!ts.length && !blind) return { deny: null, allow: false };
  const w = who();
  for (const t of ts) {
    const why = verdict(t, w, { projectId: opts.projectId }, conf);
    if (why) return { deny: why, allow: false };
  }
  // Architect's decision 1 on Security's review of 751a771d: a shell that runs code the
  // hook cannot see (sh /dev/stdin, bash <(…), source /dev/stdin, . <(…)) is read as
  // unparsable: the whole command is scanned for the bans and the hook's own files,
  // denied only on a hit, otherwise it passes (never an explicit allow).
  if (blind)
    return { deny: crashVerdict(input, conf, () => w, opts.env ?? {}, true), allow: false };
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
export function readConf(
  path: string,
  home: string,
): Conf & { bb: string; whoDir: string; pluginId: string } {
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
      timeout: 3000,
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
    pluginId: v.PROTECT_PLUGIN || "agents",
    // P0: where the last thread→agent answers are kept; set to "" to keep none.
    whoDir: v.PROTECT_WHO_DIR ?? join(home, ".bb", "protect-plugin-who"),
    // D-008: a conf without the key, an empty value or no conf keeps the default
    // private folders; only the value "none" turns the check off.
    privatePaths: (/^\s*none\s*$/i.test(v.PROTECT_PRIVATE_PATHS ?? "")
      ? ""
      : v.PROTECT_PRIVATE_PATHS?.trim() || DEFAULT_PRIVATE_PATHS.join(",")
    )
      .split(",")
      .map((p) => p.trim().replace(/^~(?=\/|$)/, home))
      .filter(Boolean),
  };
}

/**
 * Folders whose content is private when the conf names none (finding 11): the
 * personal folders every macOS home has. The installer's PROTECT_PRIVATE_PATHS
 * replaces them.
 */
export const DEFAULT_PRIVATE_PATHS = ["~/Documents", "~/Desktop", "~/Downloads"];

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
    // Security's review of 0.5.9 (medium): a remembered answer never carries the user's
    // approval. Owner 02.12 (hook scope): a thread the plugin itself once answered as
    // neither an agent's nor a routine's stays the user's ordinary one, which the hook
    // never restricts; only a thread the plugin never answered for is unknown (null).
    return who
      ? {
          ...who,
          userApproved: false,
          grants: [],
          readArchives: [],
          routineFolders: [],
        }
      : null;
  } catch {
    return null;
  }
}

// ----- scope and removal (owner 02.12: the hook acts only for agents and never outlives the plugin) -----

/** A settings.json hook command that runs this hook (the 0.5.x bare path or the guarded form). */
export const isProtectCommand = (c: unknown): boolean =>
  typeof c === "string" && /(^|[\s"'/])protect-plugin\.sh(["'\s;]|$)/.test(c);

export type HookRemoval = {
  /** The entry was in settings.json and is gone. */
  entry: boolean;
  /** Files of the installed copy that were deleted. */
  files: string[];
  /** settings.json exists but is not JSON: left untouched. */
  unreadable: boolean;
};

/** Is the hook registered in <home>/.claude/settings.json? (structural, not a text match) */
export function hookRegistered(home: string): boolean {
  try {
    const j = JSON.parse(readFileSync(join(home, ".claude", "settings.json"), "utf8")) as {
      hooks?: { PreToolUse?: Array<{ hooks?: Array<{ command?: unknown }> }> };
    };
    return (j.hooks?.PreToolUse ?? []).some((e) =>
      (e.hooks ?? []).some((h) => isProtectCommand(h.command)),
    );
  } catch {
    return false;
  }
}

/**
 * Writes a file by atomic rename from a fresh temp name (pid + random, created with
 * O_EXCL): a link planted at a fixed temp or backup name is never followed (Security,
 * v0.5.13 audit, high), and two writers never rename each other's half-written file.
 */
export function writeAtomic(path: string, text: string, mode: number): void {
  const tmp = `${path}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 10)}`;
  try {
    writeFileSync(tmp, text, { mode, flag: "wx" });
    renameSync(tmp, path);
  } catch (err) {
    try {
      rmSync(tmp, { force: true });
    } catch {}
    throw err;
  }
}

/** settings.json itself, or the file its link points to (dotfiles kept by stow and the like stay linked). */
export function settingsTarget(settings: string): string {
  try {
    if (lstatSync(settings).isSymbolicLink()) return realpathSync(settings);
  } catch {}
  return settings;
}

/**
 * Removes this hook from <home>/.claude: its entry in settings.json (the 0.5.x bare
 * path and the guarded form alike; every other hook and setting stays; a backup goes
 * to settings.json.bak-protect-plugin; written by atomic rename; a settings file that
 * is not JSON is never rewritten), then the installed copy and the who records.
 * Does nothing at all when the hook is not registered: scripts a user keeps without an
 * entry are theirs, not an orphan.
 */
export function removeProtectHook(home: string): HookRemoval {
  const out: HookRemoval = { entry: false, files: [], unreadable: false };
  const settings = join(home, ".claude", "settings.json");
  let text: string;
  try {
    text = readFileSync(settings, "utf8");
  } catch {
    return out;
  }
  let j: { hooks?: { PreToolUse?: Array<{ hooks?: Array<{ command?: unknown }> }> } };
  try {
    j = JSON.parse(text);
  } catch {
    out.unreadable = true;
    return out;
  }
  const pre = j.hooks?.PreToolUse;
  if (
    !Array.isArray(pre) ||
    !pre.some((e) => (e.hooks ?? []).some((h) => isProtectCommand(h.command)))
  )
    return out;
  try {
    writeAtomic(`${settings}.bak-protect-plugin`, text, 0o600);
    const kept = pre
      .map((e) => ({ ...e, hooks: (e.hooks ?? []).filter((h) => !isProtectCommand(h.command)) }))
      .filter((e) => e.hooks.length > 0);
    const hooks = j.hooks as Record<string, unknown>;
    if (kept.length) hooks.PreToolUse = kept;
    else delete hooks.PreToolUse;
    if (!Object.keys(hooks).length) delete j.hooks;
    writeAtomic(settingsTarget(settings), `${JSON.stringify(j, null, 2)}\n`, 0o600);
    out.entry = true;
  } catch {
    return out;
  }
  const dir = join(home, ".claude", "hooks");
  for (const f of ["protect-plugin.sh", "protect-plugin.ts", "protect-plugin.conf"]) {
    try {
      if (existsSync(join(dir, f))) {
        rmSync(join(dir, f));
        out.files.push(f);
      }
    } catch {}
  }
  try {
    rmSync(join(home, ".bb", "protect-plugin-who"), { recursive: true, force: true });
  } catch {}
  return out;
}

// ----- installed by the plugin itself (0.5.13; owner 02.12: the bans must hold on a plain
// marketplace install, and a settings.json rewritten by someone else must not switch them off) --

/** The matcher of the hook's settings.json entry. */
export const HOOK_MATCHER = "Edit|Write|MultiEdit|NotebookEdit|Bash|mcp__.*";

/** The self-guarded settings command: with the script gone it is a no-op exit 0. */
export const hookCommand = (script: string) => `[ ! -x "${script}" ] || exec "${script}"`;

/** First executable among the candidates ("" if none). */
export function firstExecutable(candidates: readonly (string | undefined)[]): string {
  for (const c of candidates) {
    if (!c) continue;
    try {
      const st = statSync(c);
      if (st.isFile() && (st.mode & 0o111) !== 0) return c;
    } catch {}
  }
  return "";
}

/** `name` on a PATH-like list, then the usual install folders under home. */
export function findOnPath(name: string, pathVar: string, extra: readonly string[]): string {
  const dirs = [...pathVar.split(":").filter(Boolean), ...extra];
  return firstExecutable(dirs.map((d) => join(d, name)));
}

export type HookEnsure = {
  /** The entry is in settings.json after the call. */
  registered: boolean;
  /** What was written: "files", "conf", "entry". Empty: everything was already in place. */
  changed: string[];
  /** Why nothing could be registered ("" when it was). */
  problem: string;
};

const readOr = (p: string) => {
  try {
    return readFileSync(p, "utf8");
  } catch {
    return null;
  }
};

/**
 * Installs or repairs the hook under <home>/.claude from the plugin's own scripts folder:
 * copies protect-plugin.sh/.ts when they differ (after the new copy's --self-test passes,
 * when bun is there), writes protect-plugin.conf (the user's PROTECT_PROJECT and
 * PROTECT_PRIVATE_PATHS are kept) and adds or repairs the one guarded settings.json entry
 * (every other setting and hook stays; a backup goes to settings.json.bak-protect-plugin;
 * atomic rename; a settings file that is not JSON is never rewritten). Idempotent: with
 * everything in place it writes nothing.
 */
export function ensureProtectHook(o: {
  home: string;
  /** The plugin's scripts folder (holds protect-plugin.sh and .ts). */
  srcDir: string;
  /** The plugin's id as bb lists it: the hook asks bb whether it is still enabled. */
  pluginId: string;
  /** The plugin's folder (its own code is a protected zone). */
  repo: string;
  /** Candidate paths, best first; the first executable one is used. */
  bun?: readonly (string | undefined)[];
  bb?: readonly (string | undefined)[];
  /** Tests: skip the --self-test run. */
  selfTest?: boolean;
}): HookEnsure {
  const out: HookEnsure = { registered: false, changed: [], problem: "" };
  const srcSh = join(o.srcDir, "protect-plugin.sh");
  const srcTs = join(o.srcDir, "protect-plugin.ts");
  const sh = readOr(srcSh);
  const ts = readOr(srcTs);
  if (sh === null || ts === null) {
    out.problem = "the plugin's scripts/protect-plugin.sh or .ts is missing";
    return out;
  }
  const claude = join(o.home, ".claude");
  const hooks = join(claude, "hooks");
  const settings = join(claude, "settings.json");
  type Settings = { hooks?: Record<string, unknown> } & Record<string, unknown>;
  const parse = (text: string | null): Settings | null => {
    if (text === null) return {};
    try {
      const v = JSON.parse(text) as unknown;
      return v && typeof v === "object" && !Array.isArray(v) ? (v as Settings) : null;
    } catch {
      return null;
    }
  };
  const notJson = "~/.claude/settings.json is not valid JSON: left untouched";
  if (parse(readOr(settings)) === null) {
    out.problem = notJson;
    return out;
  }
  mkdirSync(hooks, { recursive: true });
  const confPath = join(hooks, "protect-plugin.conf");
  const old: Record<string, string> = {};
  for (const line of (readOr(confPath) ?? "").split("\n")) {
    const m = /^\s*([A-Z_]+)=["']?(.*?)["']?\s*$/.exec(line);
    if (m) old[m[1] as string] = m[2] as string;
  }
  const bun = firstExecutable([old.PROTECT_BUN, ...(o.bun ?? [])]);
  const bb = firstExecutable([...(o.bb ?? []), old.PROTECT_BB]);
  // 1. The scripts, when the installed copy differs from the plugin's.
  const dstSh = join(hooks, "protect-plugin.sh");
  const dstTs = join(hooks, "protect-plugin.ts");
  if (readOr(dstSh) !== sh || readOr(dstTs) !== ts) {
    if (bun && o.selfTest !== false) {
      // Design decision 10: never install a build that fails its own ban and tamper vectors.
      const r = spawnSync(bun, [srcTs, "--self-test"], { encoding: "utf8", timeout: 60_000 });
      if (r.status !== 0) {
        out.problem = "protect-plugin --self-test failed: the installed copy was kept";
        return out;
      }
    }
    writeAtomic(dstTs, ts, 0o644);
    writeAtomic(dstSh, sh, 0o755);
    chmodSync(dstSh, 0o755);
    out.changed.push("files");
  }
  // 2. The conf: fixed values the hook reads; the user's own choices stay.
  const conf = [
    `PROTECT_REPO="${o.repo}"`,
    `PROTECT_PROJECT="${old.PROTECT_PROJECT ?? ""}"`,
    `PROTECT_AGENTS_ROOT="${old.PROTECT_AGENTS_ROOT || "$HOME/.bb/agents"}"`,
    `PROTECT_BUN="${bun}"`,
    `PROTECT_BB="${bb}"`,
    `PROTECT_PLUGIN="${o.pluginId}"`,
    `PROTECT_PRIVATE_PATHS="${old.PROTECT_PRIVATE_PATHS || DEFAULT_PRIVATE_PATHS.join(",")}"`,
    ...(old.PROTECT_WHO_DIR !== undefined ? [`PROTECT_WHO_DIR="${old.PROTECT_WHO_DIR}"`] : []),
    "",
  ].join("\n");
  if (readOr(confPath) !== conf) {
    writeAtomic(confPath, conf, 0o600);
    out.changed.push("conf");
  }
  // 3. The settings entry: one entry of its own, guarded, with the current matcher. Read
  // again here (the self-test can take a while), so a change made meanwhile is kept.
  const settingsText = readOr(settings);
  const j = parse(settingsText);
  if (j === null) {
    out.problem = notJson;
    return out;
  }
  const cmd = hookCommand(dstSh);
  const own = { type: "command", command: cmd, timeout: 30 };
  type Entry = { matcher?: string; hooks?: Array<Record<string, unknown>> };
  const hk = (j.hooks ?? {}) as Record<string, unknown>;
  const pre = Array.isArray(hk.PreToolUse) ? (hk.PreToolUse as Entry[]) : [];
  const isOurs = (h: Record<string, unknown>) => isProtectCommand(h.command);
  const exact = (e: Entry) =>
    e.matcher === HOOK_MATCHER &&
    (e.hooks ?? []).length === 1 &&
    e.hooks?.[0]?.type === "command" &&
    e.hooks?.[0]?.command === cmd &&
    e.hooks?.[0]?.timeout === 30;
  const keepAt = pre.findIndex(exact);
  let dirty = !Array.isArray(hk.PreToolUse) && hk.PreToolUse !== undefined;
  const next: Entry[] = [];
  for (const [i, e] of pre.entries()) {
    if (i === keepAt || !(e.hooks ?? []).some(isOurs)) {
      next.push(e);
      continue;
    }
    // Ours anywhere else (a shared entry, a stale form, a second copy): take only our hook
    // out; another tool's hook and its matcher stay as they were.
    dirty = true;
    const rest = (e.hooks ?? []).filter((h) => !isOurs(h));
    if (rest.length) next.push({ ...e, hooks: rest });
  }
  if (keepAt < 0) {
    next.push({ matcher: HOOK_MATCHER, hooks: [own] });
    dirty = true;
  }
  if (dirty || settingsText === null) {
    try {
      if (settingsText !== null) writeAtomic(`${settings}.bak-protect-plugin`, settingsText, 0o600);
      j.hooks = { ...hk, PreToolUse: next };
      writeAtomic(settingsTarget(settings), `${JSON.stringify(j, null, 2)}\n`, 0o600);
      out.changed.push("entry");
    } catch (err) {
      out.problem = `could not write ~/.claude/settings.json: ${(err as Error).message}`;
      return out;
    }
  }
  out.registered = hookRegistered(o.home);
  return out;
}

/** Is the Agents plugin installed and enabled? "unknown": bb gave no usable answer (a reload, a stopped daemon). */
export function pluginState(
  bb: string,
  pluginId = "agents",
  run: typeof spawnSync = spawnSync,
): "enabled" | "gone" | "unknown" {
  try {
    const r = run(bb, ["plugin", "list", "--json"], { encoding: "utf8", timeout: 8000 });
    const j = JSON.parse(String(r.stdout ?? "")) as {
      plugins?: Array<{ id?: string; enabled?: boolean }>;
    };
    if (!Array.isArray(j.plugins)) return "unknown";
    return j.plugins.some((p) => p.id === pluginId && p.enabled === true) ? "enabled" : "gone";
  } catch {
    return "unknown";
  }
}

/** The installed hook's own check: plugin removed or disabled → take the hook out. True: removed. */
export function cleanupIfOrphaned(home: string, bb: string, pluginId = "agents"): boolean {
  if (!hookRegistered(home)) return false;
  if (pluginState(bb, pluginId) !== "gone") return false;
  return removeProtectHook(home).entry;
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
  onGone?: () => void,
  pluginId = "agents",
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
    // Owner 02.12: a removed or disabled plugin is not a reload. No waiting, no
    // remembered answer: nothing here is an agent's work any more, so the hook takes
    // itself out (onGone) and the thread passes.
    if (i === 0 && pluginState(bb, pluginId) === "gone") {
      try {
        onGone?.();
      } catch {}
      return null;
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

/** The ban a refusal names (R23). */
const banText = (b: Ban) =>
  b === "people"
    ? "a message to a person"
    : b === "publish"
      ? "publishing to a public place"
      : "a delete that cannot be undone";

/**
 * R24 crash fallback, tier 2: the bans a command shows on its face when the hook could
 * not parse it. Coarse on purpose, and only the verbs banOf bans: sends to people,
 * publishing, recursive or irreversible deletes. Everything else passes.
 */
export function crashBans(command: string, conf: Pick<Conf, "privatePaths">): Ban[] {
  // Security on 2b46988c (C1): /bin/rm, \rm and "rm" are rm; a quote or backslash
  // before a word and a program's folder are dropped before the scan.
  const c = command
    .toLowerCase()
    // Security on 751a771d (medium): r\m, r''m and "r"m are rm — the marks are dropped.
    .replace(/["'\\]/g, "")
    .replace(
      /(^|[\s;&|(`{])(?:[\w.~$-]*\/)+(?=(rm|shred|find|rsync|git|gh|gws|npm|pnpm|yarn|bun|cargo|uv|poetry|twine|gem|vercel|wrangler|mail|mailx|mutt|neomutt|swaks|sendmail|msmtp|osascript)(\s|$))/g,
      "$1",
    );
  const out = new Set<Ban>();
  if (
    /(^|[\s;&|(`])(mail|mailx|mutt|neomutt|swaks|sendmail|msmtp)(\s|$)/.test(c) ||
    (/(^|[\s;&|(`])osascript\s/.test(c) && /\b(messages|mail|send)\b/.test(c)) ||
    /\bgit\s+(send-email|imap-send)\b|\bgws\s+gmail\b.*\bsend\b/.test(c) ||
    /--mail-rcpt\b|\bsmtps?:\/\//.test(c) ||
    /\bgh\s+(pr|issue)\s+(comment|review)\b/.test(c) ||
    /\bgh\s+api\b.*\s(-x\s*(post|put|patch|delete)|--method|-f|--field|--raw-field|--input)\b/.test(
      c,
    ) ||
    /api\.telegram\.org|\/sendmessage\b|hooks\.slack\.com|api\.twilio\.com|graph\.facebook\.com/.test(
      c,
    )
  )
    out.add("people");
  if (
    /\b(npm|pnpm|yarn|bun|cargo|uv|poetry|twine|gem)\s+(publish|upload)\b/.test(c) ||
    /\bgh\s+release\s+create\b/.test(c) ||
    (/\bgh\s+(repo\s+(create|edit)|gist\s+create)\b/.test(c) &&
      /(--public|--visibility[=\s]+public|\s-p(\s|$))/.test(c)) ||
    /\bvercel\b.*--prod\b/.test(c) ||
    ((conf.privatePaths ?? []).length > 0 && /\bgit\b.*\spush\b/.test(c))
  )
    out.add("publish");
  if (
    rmOutside(c) ||
    /(^|[\s;&|(`])shred\s/.test(c) ||
    /\bfind\b.*(\s-delete\b|-exec(dir)?\s+rm\b)/.test(c) ||
    /\brsync\b.*--delete/.test(c) ||
    /\bgit\b[^;&|]*\sclean\b|\bgit\b.*\spush\b.*(\s-f\b|--force|--delete|\s:\S)/.test(c) ||
    // Security on d65d1620 (low): inline deletes and SQL deletes in the coarse reading.
    /\b(rmtree|remove_tree|rmsync|rm_rf|removedirs|remove_dir_all)\b|\bdelete\s+from\b/.test(c) ||
    /\b(drop|truncate)\s+(table|database|schema)\b/.test(c) ||
    /\bgh\s+(repo|release)\s+delete\b|\bs3\s+(rm|rb)\b|\bwrangler\b.*\bdelete\b/.test(c) ||
    /-x\s*delete\b/.test(c)
  )
    out.add("destroy");
  return [...out];
}

/**
 * A recursive rm in a scanned command that may reach past the work's folder: after a
 * cd, or with an operand that is absolute, under ~ or $, a glob or has `..`. A plain
 * relative name (rm -rf node_modules) is the work's own (Security on 2b46988c, L5).
 */
function rmOutside(c: string): boolean {
  for (const m of c.matchAll(/(^|[\s;&|(`{])rm\s+([^;&|)`]*)/g)) {
    const all = (m[2] ?? "").trim().split(/\s+/).filter(Boolean);
    // Security on 751a771d (low, R1): redirects and their targets are no operands.
    const words: string[] = [];
    for (let k = 0; k < all.length; k++) {
      const w = all[k] as string;
      if (/^[0-9&]*[<>]/.test(w)) {
        if (/^[0-9&]*[<>]+[|&]?$/.test(w)) k++;
      } else words.push(w);
    }
    const ops = words.filter((w) => !w.startsWith("-"));
    // Security on 751a771d: rm ~/Documents/* deletes as surely as rm -r.
    if (ops.some((w) => /^[/~$]/.test(w) && /[*?[]/.test(w))) return true;
    if (!words.some((w) => /^-(-recursive|[a-z]*r[a-z]*)$/.test(w))) continue;
    // A cd moves the operands; a link made on the same line may lead anywhere.
    if (/(^|[\s;&|(`])(cd|pushd|ln)\s/.test(c)) return true;
    if (!ops.length || ops.some((w) => /^[/~$]|\.\.|[*?[{]/.test(w) || w === ".")) return true;
  }
  return false;
}

/** x=rm; $x … — plain assignments on the line put into later $x / ${x} (tier 2). */
export function expandAssignments(cmd: string): string {
  let out = cmd;
  for (const m of cmd.matchAll(
    /(?:^|[\s;&|(])([A-Za-z_][A-Za-z0-9_]*)=("[^"]*"|'[^']*'|[^\s;&|)]*)/g,
  )) {
    const name = m[1] as string;
    const val = (m[2] as string).replace(/^["']|["']$/g, "");
    out = out.replace(new RegExp(`\\$\\{?${name}\\}?(?![A-Za-z0-9_])`, "g"), () => val);
  }
  return out;
}

/** Words that name the hook's files or records (tier 2 of the crash fallback). */
const HOOK_WORDS =
  /\.claude(\/|\s|$)|protect-plugin\.|protect-plugin-who|agents-work|\.bb\/agents\/|\.claude\/settings/i;

/**
 * Security's verdict on 04a71134 (low), narrowed by R24: when the hook throws, the
 * user's ordinary thread passes; any other thread (agent work, a routine, no answer)
 * is denied only a call that hits one of the three bans without a grant, or the hook's
 * own files. Everything else passes. null: pass.
 */
export function crashVerdict(
  input: HookInput,
  conf: Conf,
  who: () => Who | null,
  env: Record<string, string | undefined> = {},
  coarse = false,
): string | null {
  let w: Who | null = null;
  try {
    w = who();
  } catch {}
  if (w && !w.agent && !w.routineOrigin) return null;
  const grants = grantsOf(w);
  let bans: Ban[] = [];
  let tamper = false;
  try {
    // Architect's decision 1 on 751a771d: an unparsable shell goes to tier 2.
    if (coarse) throw new Error("coarse");
    // Tier 1: the targets still parse (the throw came from the lookup or a verdict).
    const flat = (ts: Target[]): Target[] =>
      ts.flatMap((t) => (t.kind === "read" ? flat(t.ordinary ?? []) : [t]));
    for (const t of flat(target(input, conf, env))) {
      const b = banOf(t);
      if (b) bans.push(b);
      if (t.kind === "zone" && tamperHit(t.what, conf.home)) tamper = true;
    }
  } catch {
    // Tier 2: the call itself could not be parsed; read the bans off its face.
    bans = [];
    try {
      const tool = input.tool_name ?? "";
      const ti = input.tool_input ?? {};
      if (tool.startsWith("mcp__")) {
        const b = banOf({ kind: "send", what: tool });
        if (b) bans.push(b);
      } else if (tool === "Bash") {
        // Security on 751a771d (F1): x=rm; $x -rf … — assignments on the line are put
        // in; a program the line still does not name ($x, $(…), `…`) cannot be read.
        const cmd = expandAssignments(String(ti.command ?? ""));
        if (
          /(^|[;&|(\n{]|\b(then|do|else|exec|env|command|sudo|xargs|nohup|time))\s*["']?(\$|`)/.test(
            cmd,
          )
        )
          return "the hook could not read this call (a program named by a variable or substitution); write it more simply";
        bans = crashBans(cmd, conf);
        // Security on 2b46988c (C1, finding 6): any word near the hook's files, unless
        // the whole line is one read-only program with no joins, redirects or subshells.
        // Security on 751a771d (medium): quotes and backslashes split no word, and a glob
        // under a dot folder of home (~/.c*e) may name the hook's files.
        const bare = cmd.replace(/["'\\]/g, "");
        // ~/.c[l]aude: the glob marks dropped, the words are the hook's.
        const flat = bare.replace(/\[(!?)([^\]]*)\]/g, "$2").replace(/[*?]/g, "");
        tamper =
          (tamperHit(bare, conf.home) ||
            HOOK_WORDS.test(bare) ||
            HOOK_WORDS.test(flat) ||
            /(^|[\s=:;&|(<>])(~|\$\{?home\}?|\/users\/[^/\s]+|\/home\/[^/\s]+)\/\.?[^\s/]*[*?[]/i.test(
              bare,
            ) ||
            /(^|[\s=:;&|(<>])(~|\$\{?home\}?)\/\.[^\s]*[*?[]/i.test(bare)) &&
          // R1: a pipe of read-only programs (cat x | jq .) reads.
          !cmd
            .split("|")
            .every((g) =>
              /^\s*(cat|less|head|tail|rg|grep|ls|stat|jq|wc|file|diff|sort|uniq|cut)(\s[^;&<>`$()\n]*)?$/.test(
                g,
              ),
            );
      } else {
        const f = String(ti.file_path ?? ti.notebook_path ?? "");
        tamper = !!f && (tamperHit(f, conf.home) || HOOK_WORDS.test(f) || /[*?[]/.test(f));
      }
    } catch {
      return "the hook could not read this call; write it more simply";
    }
  }
  if (tamper) return TAMPER_DENY;
  const hit = bans.find((b) => !grants.includes(b));
  if (hit === "destroy")
    return (input.tool_name ?? "").startsWith("mcp__")
      ? destroyDeny(input.tool_name as string)
      : DESTROY_DENY;
  return hit ? `${banText(hit)} needs the user's own yes; save a draft and ask the user` : null;
}

const denyText = (why: string) =>
  why.startsWith(DESTROY_DENY) || why.startsWith(MCP_DESTROY_DENY) || why.startsWith(TAMPER_DENY)
    ? `Denied by protect-plugin: ${why}.`
    : `Denied by protect-plugin: ${why}. Only two things need the user's own yes (a message to a person, publishing); save a draft or put what should happen in your result.`;
/**
 * Architect's L1 (0.5.10): the ban hook input shows on its face when it does not parse
 * as JSON. A tool named in it that is neither Bash nor MCP passes; an MCP tool is judged
 * by its name; any other text by crashBans, JSON escapes read as blanks. null: pass.
 */
export function rawBans(raw: string): Ban | null {
  const tool = /"tool_name"\s*:\s*"([^"\\]*)"/.exec(raw)?.[1];
  if (tool?.startsWith("mcp__")) return banOf({ kind: "send", what: tool });
  if (tool && tool !== "Bash") return null;
  // The command when it can be cut out, so nothing after it reads as its operands.
  const cmd = /"command"\s*:\s*"((?:[^"\\]|\\.)*)"?/.exec(raw)?.[1];
  const text = (cmd ?? raw).replace(/\\[ntr"\\/]/g, " ");
  return crashBans(text, {})[0] ?? null;
}

/**
 * D-013 / Architect's L1: a write to the hook's own files read off the face of input
 * that does not parse (Edit/Write on them, or a shell command that writes, moves,
 * deletes, links or chmods them). A .claude transcript path does not count.
 */
export function rawTamper(raw: string): boolean {
  const tool = /"tool_name"\s*:\s*"([^"\\]*)"/.exec(raw)?.[1];
  if (tool?.startsWith("mcp__")) return false;
  if (tool && tool !== "Bash") {
    const f = /"(?:file_path|notebook_path)"\s*:\s*"((?:[^"\\]|\\.)*)"?/.exec(raw)?.[1] ?? "";
    return PROT_FRAG.test(f) || /protect-plugin|\.claude\/hooks(\/|$)/i.test(f);
  }
  const cmd = /"command"\s*:\s*"((?:[^"\\]|\\.)*)"?/.exec(raw)?.[1];
  const text = (cmd ?? raw).replace(/\\[ntr"\\/]/g, " ");
  return /(^|[\s;&|(`])(rm|rmdir|unlink|mv|cp|tee|ln|chmod|chown|chflags|truncate|shred|sed\s+-i)\s[^;&|]*(protect-plugin|\.claude\/hooks|\.claude\/settings(\.local)?\.json)|>\s*[^;&|]*(protect-plugin|\.claude\/hooks|\.claude\/settings(\.local)?\.json)/i.test(
    text,
  );
}

/** One hook run: exit code and what goes to stdout and stderr (the tests call it). */
export const LONG_COMMAND = PARSE_MAX_BYTES;

export function runHook(
  raw: string,
  env: Record<string, string | undefined>,
  home: string,
  confPath: string,
  lookupWho?: (
    conf: Conf & { bb: string; whoDir: string; pluginId: string },
    thread: string,
  ) => Who | null,
): { code: number; out?: string; err?: string } {
  const notes: string[] = [];
  const r = hookRun(raw, env, home, confPath, lookupWho, notes);
  return notes.length ? { ...r, err: `${notes.join("")}${r.err ?? ""}` } : r;
}

function hookRun(
  raw: string,
  env: Record<string, string | undefined>,
  home: string,
  confPath: string,
  lookupWho:
    | ((
        conf: Conf & { bb: string; whoDir: string; pluginId: string },
        thread: string,
      ) => Who | null)
    | undefined,
  warnings: string[],
): { code: number; out?: string; err?: string } {
  const thread = env.BB_THREAD_ID ?? "";
  if (!thread) return { code: 0 };
  let input: HookInput = {};
  try {
    input = JSON.parse(raw) as HookInput;
  } catch {
    // Architect's L1 (0.5.10, D-013): input the hook cannot read is routine work without
    // grants: only the three bans and the hook's own files, read off its face;
    // everything else passes.
    if (rawTamper(raw)) return { code: 2, err: `Denied by protect-plugin: ${TAMPER_DENY}.` };
    const ban = rawBans(raw);
    return ban
      ? {
          code: 2,
          err: `Denied by protect-plugin: ${banText(ban)} needs the user's own yes (the hook could not read this call); save a draft and ask the user.`,
        }
      : { code: 0 };
  }
  let conf: Conf & { bb: string; whoDir: string; pluginId: string };
  try {
    conf = readConf(confPath, home);
  } catch {
    // Finding 11: the fallback keeps the default private folders, and says so.
    warnings.push(
      "protect-plugin: its conf could not be read; using the default private folders.\n",
    );
    conf = {
      home,
      repo: "",
      project: "",
      agentsRoot: join(home, ".bb", "agents"),
      worktrees: [],
      bb: "bb",
      pluginId: "agents",
      whoDir: join(home, ".bb", "protect-plugin-who"),
      privatePaths: DEFAULT_PRIVATE_PATHS.map((p) => p.replace(/^~(?=\/|$)/, home)),
    };
  }
  let cached: { w: Who | null } | null = null;
  // Owner 02.12 (hook scope): a removed or disabled plugin means nothing here is an
  // agent's work any more; the hook takes itself out and the thread passes.
  let gone = false;
  const who = () => {
    if (!cached)
      cached = {
        w: (
          lookupWho ??
          ((c, t) =>
            lookup(c.bb, t, c.whoDir, 3, 1500, () => {
              gone = true;
              cleanupIfOrphaned(home, c.bb, c.pluginId);
            }))
        )(conf, thread),
      };
    return cached.w;
  };
  // D-013 (Architect, R24; rule n_zmn180): a thread BB gives no answer for is routine
  // work with no grants — only the three bans and the hook's own files apply; it never
  // blocks everything. Only a plugin that is gone lets the thread pass outright.
  const unnamed = () => gone;
  // Security on c5267882 (low): a command over 64 KB would outrun the hook's timeout,
  // and a coarse reading of it could be reached by padding; agent and routine work
  // splits such a command, the user's ordinary thread passes.
  // D-012: the one parser's limits (64 KB, 400 segments); lex is linear.
  const command = String(input.tool_input?.command ?? "");
  let tooLong = command.length > LONG_COMMAND;
  if (!tooLong && command.length > 2000)
    try {
      tooLong = lex(command).length > PARSE_MAX_SEGMENTS;
    } catch {}
  if (tooLong) {
    let w: Who | null = null;
    try {
      w = who();
    } catch {}
    if (gone || (w && !w.agent && !w.routineOrigin)) return { code: 0 };
    return {
      code: 2,
      err: "Denied by protect-plugin: a command over 64 KB (or 400 parts) is too long for the hook to read; split it or write the data to a file first.",
    };
  }
  let res: ReturnType<typeof decision>;
  try {
    res = decision(input, conf, who, { projectId: env.BB_PROJECT_ID ?? "", env });
  } catch {
    if (unnamed()) return { code: 0 };
    let why: string | null;
    try {
      why = crashVerdict(input, conf, who, env);
    } catch {
      why = "the hook could not read this call; write it more simply";
    }
    if (!why) return { code: 0 };
    return {
      code: 2,
      err: denyText(why),
    };
  }
  if (unnamed()) return { code: 0 };
  const { deny: why, allow } = res;
  if (!why && allow)
    return {
      code: 0,
      out: `${JSON.stringify({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "allow",
          permissionDecisionReason:
            "protect-plugin: agent work outside the three bans (or a routine's read of a message source)",
        },
      })}\n`,
    };
  if (!why) return { code: 0 };
  return {
    code: 2,
    err: denyText(why),
  };
}

// Owner 02.12: `--uninstall` takes the hook out of ~/.claude (scripts/uninstall-protect-plugin.sh);
// `--cleanup-if-orphaned [seconds]` does it only when the plugin is removed or disabled (the
// plugin starts it detached when it stops, after the wait, so a reload never removes anything).
if (import.meta.main && process.argv.includes("--uninstall")) {
  const r = removeProtectHook(process.env.HOME || homedir());
  console.log(
    r.unreadable
      ? "settings.json is not valid JSON: left untouched"
      : r.entry
        ? `removed the hook entry and ${r.files.join(", ") || "no files"}`
        : "the hook is not registered in settings.json: nothing changed",
  );
  process.exit(r.unreadable ? 1 : 0);
}
if (import.meta.main && process.argv.includes("--cleanup-if-orphaned")) {
  const home = process.env.HOME || homedir();
  const wait = Number(process.argv[process.argv.indexOf("--cleanup-if-orphaned") + 1]);
  if (Number.isFinite(wait) && wait > 0) pause(Math.min(wait, 120) * 1000);
  let c: ReturnType<typeof readConf> | null = null;
  try {
    c = readConf(join(import.meta.dir, "protect-plugin.conf"), home);
  } catch {}
  cleanupIfOrphaned(home, c?.bb || "bb", c?.pluginId || "agents");
  process.exit(0);
}

if (import.meta.main) {
  let raw = "";
  try {
    raw = readFileSync(0, "utf8");
  } catch {}
  let r: ReturnType<typeof runHook>;
  try {
    r = runHook(
      raw,
      process.env,
      process.env.HOME || homedir(),
      join(import.meta.dir, "protect-plugin.conf"),
    );
  } catch {
    r = { code: 0 };
  }
  if (r.out) process.stdout.write(r.out);
  if (r.err) console.error(r.err);
  process.exit(r.code);
}
