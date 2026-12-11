// A shell command that only reads: a provider's approval card for it in a
// worker that runs in auto mode is approved by the plugin itself.
//
// Agents and their workers run
// in auto mode and an approval prompt is a bug. Antigravity's own "auto" mode
// still asks before commands it cannot classify (find over paths outside the
// workspace, `… | sort`), and each such card woke the agent's front desk
//. This check is narrow on
// purpose: a pipeline of known read-only programs, no command substitution,
// no chaining, no writing redirection, no flags that write or run commands.

/** Programs that only read, with the flags that would make them write or run something. */
const READERS: Record<string, RegExp | null> = {
  ls: null,
  cat: null,
  head: null,
  tail: /^-[a-zA-Z]*[fF]|^--follow/,
  wc: null,
  sort: /^-[a-zA-Z]*o|^--output|^--compress-program/,
  uniq: null,
  cut: null,
  tr: null,
  nl: null,
  file: null,
  stat: null,
  du: null,
  pwd: null,
  basename: null,
  dirname: null,
  realpath: null,
  echo: null,
  printf: null,
  diff: null,
  comm: null,
  tree: /^-[a-zA-Z]*o|^--output/,
  grep: null,
  egrep: null,
  fgrep: null,
  rg: /^--pre|^--search-zip|^-[a-zA-Z]*z/,
  fd: /^-[a-zA-Z]*[xX]|^--exec/,
  find: /^-(exec|execdir|ok|okdir|delete|fprint|fprint0|fprintf|fls)/,
  jq: /^--(rawfile|slurpfile)/,
  git: null,
};

/** git subcommands that only read. */
const GIT_READS = new Set([
  "log",
  "show",
  "diff",
  "status",
  "rev-parse",
  "ls-files",
  "blame",
  "grep",
  "describe",
  "shortlog",
  "cat-file",
  "ls-tree",
  "merge-base",
]);

/** Words of a command, quotes removed; null when the line is not simple enough to judge. */
function words(segment: string): string[] | null {
  const out: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  let has = false;
  let escaped = false;
  for (const ch of segment) {
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (escaped) {
      escaped = false;
      cur += ch;
      continue;
    }
    if (ch === "\\") {
      // An escaped character (find's \( and \)) is a plain character.
      escaped = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      has = true;
      continue;
    }
    if (ch === " " || ch === "\t") {
      if (has || cur) out.push(cur);
      cur = "";
      has = false;
      continue;
    }
    cur += ch;
  }
  if (quote) return null;
  if (has || cur) out.push(cur);
  return out;
}

/** Splits on single pipes outside quotes; null on anything else that chains or substitutes. */
function pipeline(command: string): string[] | null {
  const parts: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i] as string;
    if (quote === "'") {
      if (ch === "'") quote = null;
      cur += ch;
      continue;
    }
    if (quote === '"') {
      // Double quotes still expand $… and `…`; a backslash there (\") is refused
      // outright, so the check never reads quotes differently from the shell.
      if (ch === "$" || ch === "`" || ch === "\\") return null;
      if (ch === '"') quote = null;
      cur += ch;
      continue;
    }
    if (ch === "\\") {
      // Only \( and \) (find's grouping) and an escaped space or quote.
      const next = command[i + 1] ?? "";
      if (!"() '\"".includes(next) || !next) return null;
      cur += ch + next;
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === "|") {
      if (command[i + 1] === "|") return null;
      parts.push(cur);
      cur = "";
      continue;
    }
    if (";&`$\n\r(){}<".includes(ch)) return null;
    // An unquoted glob or ~ expands to paths the check never sees.
    if ("*?[~".includes(ch)) return null;
    if (ch === ">") {
      // Only throwing output away: 2>/dev/null, >/dev/null, 2>&1 is not allowed (& above).
      const rest = command.slice(i + 1).replace(/^\s*/, "");
      if (!rest.startsWith("/dev/null")) return null;
      const before = cur.trimEnd();
      cur = before.endsWith("2") ? before.slice(0, -1) : before;
      i = command.indexOf("/dev/null", i) + "/dev/null".length - 1;
      continue;
    }
    cur += ch;
  }
  if (quote) return null;
  parts.push(cur);
  return parts;
}

/** Paths that hold secrets: reading them still goes to the card. */
const SECRET =
  /(^|[/~\s'"])\.(ssh|aws|gnupg|netrc|docker|kube|config\/gh|npmrc|pypirc)\b|\.env\b|id_(rsa|ed25519|ecdsa)|credentials|keychain|1password|\.pem\b|\.key\b|secrets?\b|token/i;

/**
 * AGT-513: folders, file names and words of a full path that hold keys,
 * credentials or tokens. A front desk's read of one is refused, so a secret
 * does not enter its context and thread log.
 */
const SECRET_DIR = /\/(\.(ssh|aws|gnupg|kube|docker|azure)|\.config\/(gcloud|gh)|keychains)(\/|$)/i;
const SECRET_FILE =
  /^(\.(netrc|npmrc|pypirc|envrc)|\.env\..*|.*\.(env|pem|key|p12|pfx)|id_(rsa|ed25519|ecdsa).*|oauth_creds.*|auth\.json)$/i;
const SECRET_WORD = /credential|secret|token|keychain|1password/i;

export function secretPath(path: string): boolean {
  const name = path.slice(path.lastIndexOf("/") + 1);
  if (SECRET_DIR.test(path) || SECRET_FILE.test(name)) return true;
  // A skill's instructions are not a secret, whatever its folder is called.
  return name !== "SKILL.md" && SECRET_WORD.test(path);
}

/** Splits on `&&` outside quotes; null when a part is empty. */
function splitAnd(text: string): string[] | null {
  const parts: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] as string;
    if (quote) {
      if (ch === quote) quote = null;
      cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') quote = ch;
    if (ch === "&" && text[i + 1] === "&") {
      parts.push(cur.trim());
      cur = "";
      i++;
      continue;
    }
    cur += ch;
  }
  parts.push(cur.trim());
  return parts.every((p) => p.length > 0) ? parts : null;
}

/** A hidden file or folder (~/.ssh, ~/.config …) other than a repository's .git, .github or .dev. */
const HIDDEN = /(^|[\s/'"=])\.(?!(git|github|dev)([/\s'"]|$))[A-Za-z0-9_]/;

/** True when every program of the pipeline only reads. */
export function readOnlyCommand(command: string): boolean {
  const text = command.trim();
  if (!text || text.length > 2000 || SECRET.test(text) || HIDDEN.test(text)) return false;
  // `a && b`: every part must read only; `cd <dir>` may lead.
  const steps = splitAnd(text);
  if (!steps) return false;
  if (steps.length > 1) {
    const [first, ...rest] = steps as [string, ...string[]];
    const cd = /^cd\s+('[^']*'|"[^"$`]*"|[^\s;&|$`'"]+)$/.test(first);
    return (cd || readOnlyCommand(first)) && rest.every((r) => readOnlyCommand(r));
  }
  const parts = pipeline(text);
  if (!parts) return false;
  for (const part of parts) {
    const w = words(part.trim());
    if (!w?.length) return false;
    // `cd dir && …` is chaining and was refused above; a leading VAR=x is not allowed.
    const [prog, ...args] = w as [string, ...string[]];
    if (!(prog in READERS)) return false;
    const bad = READERS[prog];
    if (bad && args.some((a) => bad.test(a))) return false;
    // uniq IN OUT and comm/diff with -o-like forms write: one input file at most for uniq.
    if (prog === "uniq" && args.filter((a) => a === "-" || !a.startsWith("-")).length > 1)
      return false;
    if (prog === "git") {
      // git -C <dir> <sub> …; no other global options.
      let rest = args;
      while (rest[0] === "-C" || rest[0] === "--no-pager")
        rest = rest.slice(rest[0] === "-C" ? 2 : 1);
      const sub = rest[0];
      if (!sub || !GIT_READS.has(sub)) return false;
      if (rest.some((a) => /^--(output|ext-diff|textconv|open-files-in-pager)|^-O/.test(a)))
        return false;
    }
  }
  return true;
}

/** A provider's own file-read tool, as Antigravity names it (its card carries only the file's name). */
export const READ_TOOLS =
  /^(read|read_file|view_file|list_dir|list_directory|grep|grep_search|find_by_name|glob|search|codebase_search|ls)$/;

/** True for a tool card that only reads files, on a path that holds no secret. */
export function readOnlyTool(tool: string, detail: unknown): boolean {
  if (!READ_TOOLS.test(tool)) return false;
  return !SECRET.test(JSON.stringify(detail ?? ""));
}
