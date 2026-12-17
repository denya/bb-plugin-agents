// AGT-270 (owner 10.12, PRINCIPLES proposal #20): a technical step never waits for a
// model's approval. Only the three bans need the user's own yes: a message to a person
// (payments and orders included), private data in a public place, and deleting the
// user's data. SPEC v4 (D-092): this module reads commands and tool names by their
// structure (a shell command on an approval card, a `backticked` command in any text);
// free text is read by one narrow model call (lib/banCheck.ts), never by word lists
// here. When in doubt about a delete, or when a card cannot be read, it says ban.

import type { ApprovalDetail } from "./approvalFormat.ts";
import type { Grant } from "./grants.ts";
import {
  anyOf,
  bracesUp,
  type Dir,
  type Folder,
  inOrder,
  inRoot,
  isPipe,
  linksIn,
  Moves,
  onSuccess,
  ROOTS,
  rooted,
  throughLink,
  UNKNOWN_DIR,
} from "./shellFolder.ts";
import { type Heredoc, type Part, parseShell, substitutions, type Word } from "./shellParse.ts";

const uniq = (g: Grant[]): Grant[] => [...new Set(g)];

const TEMP_ROOTS = ["/tmp/", "/private/tmp/", "/var/folders/", "/private/var/folders/"];
const isTemp = (p: string) => TEMP_ROOTS.some((r) => p.startsWith(r) && p.length > r.length);

/**
 * A folder that is the work's own: a temp folder, a git worktree or a thread's storage.
 * An agent's home folder or the user's checkout is not: it holds the user's files.
 */
export function ownFolder(cwd: string | null): boolean {
  if (!cwd) return false;
  const p = cwd.replace(/\/+$/, "");
  return isTemp(`${p}/`) || /\/worktrees\/[^/]+/.test(p) || /\/thread-storage\/[^/]+/.test(p);
}

/** Build output, caches and logs: the work's own wherever they sit. */
const OWN_NAME =
  /^(\.\/)?(node_modules|dist|build|out|target|coverage|tmp|temp|\.tmp|\.cache|\.turbo|\.next|\.parcel-cache|__pycache__|\.pytest_cache|\.mypy_cache|\.venv|venv)(\/.*)?$|\.(log|pyc|tmp)$/;

/** A source file in the repository: git keeps it (Security's review of c851a1c8, medium 8). */
const CODE_FILE =
  /^(?!.*\/\.\.\/)[\w./-]+\.(ts|tsx|js|jsx|mjs|cjs|py|sh|rb|go|rs|swift|kt|css|scss)$/;

const unquote = (s: string) => s.replace(/^['"]|['"]$/g, "");

/** `{src,a.json}`: each name in the braces is written out, with no pattern beside them. */
const plainBraces = (part: string): boolean =>
  /^[\w.-]*\{[\w-][\w.-]*(,[\w-][\w.-]*)*\}[\w.-]*$/.test(part) && !part.includes("..");

/** `p` is the work's own folder or inside it (AGT-559); a `..` anywhere says no. */
const inWork = (p: string, work: string | null): boolean =>
  !!work &&
  work.startsWith("/") &&
  !p.split("/").includes("..") &&
  // `.*` can stand for the folder above, and so can braces that hold more than plain names.
  !/\/\.[*?[]/.test(p) &&
  p.split("/").every((x) => !/[{}]/.test(x) || plainBraces(x)) &&
  (p === work || p.startsWith(`${work}/`));

/**
 * A delete target that is provably the work's own. `work`: the task's own work folder
 * (full path, from the task's record, never from a card's text; AGT-559).
 */
export function ownPath(
  raw: string,
  cwd: string | null,
  cwdOwn = ownFolder(cwd),
  work: string | null = null,
): boolean {
  const p = unquote(raw.trim());
  if (!p) return true;
  // `/tmp/a/{..,b}` is also the folder above.
  if (/\{[^}]*\.\.[/,}]/.test(p) && !/^[^{]*\{\w+\.\.\w+\}[^{]*$/.test(p)) return false;
  if (p.split("/").some(bracesUp)) return false;
  const root = rooted(p);
  if (root) return inRoot(root.name, root.rest);
  if (/[$`~]/.test(p) || p.split("/").includes("..")) return false;
  if (!p.startsWith("/")) {
    // The whole folder itself (`.`, `*`) is never provably the work's.
    if (/^(\.\/?)?\*?$/.test(p)) return false;
    if (cwd && rooted(cwd)) return ownPath(`${cwd}/${p}`, null);
    return cwdOwn || OWN_NAME.test(p) || CODE_FILE.test(p) || /(^|\/)worktrees\/[^/]+/.test(p);
  }
  if (inWork(p, work)) return true;
  if (isTemp(p) || /\/(worktrees|thread-storage)\/[^/]+\/./.test(p)) return true;
  const home = cwd?.replace(/\/+$/, "");
  if (!home || home.length <= 1 || !p.startsWith(`${home}/`)) return false;
  return cwdOwn || OWN_NAME.test(p.slice(home.length + 1));
}

/** `eval`, `source`, `.`: text becomes commands of this very shell. */
const RUNS_TEXT = /(?<![\w./-])(eval|source)(?![\w./-])|(^|[;&|\s])\.\s/;

/** A value that is a plain word or path: nothing in it expands, hides or climbs. */
function plainValue(value: string): boolean {
  const root = rooted(value);
  const path = root ? root.rest : value;
  return (
    (/^[\w@%+:,=./-]*[\w@%+:,=-]$/.test(path) || (!!root && !path)) &&
    !path.split("/").includes("..")
  );
}

/** `${name%%pattern}` and its kin, for a pattern of plain text, `*` and `?`; null when not known. */
function trimmed(value: string, op: string, pattern: string): string | null {
  if (!/^[\w@%+:,=./*?-]+$/.test(pattern)) return null;
  const text = pattern.replace(/[+.]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  const whole = new RegExp(`^${text}$`);
  const cuts = [...Array(value.length + 1).keys()];
  // The longest cut for `%%` and `##`, the shortest for `%` and `#`.
  const front = op.startsWith("#");
  if (front === (op.length === 2)) cuts.reverse();
  const at = cuts.find((i) => whole.test(front ? value.slice(0, i) : value.slice(i)));
  return at === undefined ? value : front ? value.slice(at) : value.slice(0, at);
}

/**
 * The command without the heredocs given to another program: that program is a child and
 * cannot set this shell's variables or folder, so `os.environ['TMPDIR']` in a Python text
 * is no assignment. A text in which the shell expands something, one inside `$( )`, and
 * every text of a command that runs text in this shell (`eval`, `source`, `.`) stay.
 */
function shellText(command: string, parts: Part[]): string {
  const texts: Heredoc[] = [];
  const collect = (list: Part[]) => {
    for (const p of list) {
      texts.push(...p.heredocs.filter((d) => d.at >= 0 && (d.quoted || !/[$`]/.test(d.body))));
      if (p.group) collect(p.group.parts);
    }
  };
  collect(parts);
  let out = command;
  for (const d of texts.sort((a, b) => b.at - a.at))
    out = out.slice(0, d.at) + out.slice(d.at + d.body.length);
  return RUNS_TEXT.test(out) || runsText(parts) ? command : out;
}

/** The words `echo` prints to the screen: a name in them sets nothing. */
function printedIn(list: Part[]): string[] {
  return list.flatMap((p) => [
    ...(launched(p.words.map((w) => w.t))[0] === "echo" && !isPipe(p.after)
      ? p.words.map((w) => w.t)
      : []),
    ...(p.group ? printedIn(p.group.parts) : []),
  ]);
}

/** Some part runs a text in this very shell, so what it sets is not on the page. */
function runsText(list: Part[]): boolean {
  return list.some((p) => {
    const cmd = base(launched(p.words.map((w) => w.t))[0]);
    return (
      /^(eval|source|\.)$/.test(cmd) ||
      // `export $(cat .env)`: the names it sets are in a text.
      (/^(export|declare|typeset|local|readonly)$/.test(cmd) && p.inner.length > 0) ||
      p.inner.some(runsText) ||
      (!!p.group && runsText(p.group.parts))
    );
  });
}

/**
 * AGT-559: the variables a command sets itself to a plain path (`R=$TMPDIR/replay`),
 * so `rm -rf $R` is read as the path it deletes. Fails closed: a value with anything
 * but a full path or `$TMPDIR/<name>`, a name written twice (`for R in`, `read R`), an
 * assignment in a block, a pipe, a heredoc or a comment, or one that may not have run
 * leaves the variable unknown, and the delete goes to the user.
 */
class ShellVars {
  private vars = new Map<string, { value: string; chained: boolean }>();
  private plain: boolean;
  /** The folders given by name that this command never sets. */
  readonly roots: ReadonlySet<string>;
  /** `shell`: the command without the texts that cannot set its variables (shellText). */
  constructor(
    private readonly command: string,
    private readonly shell: string,
    given: ReadonlySet<string>,
    /** What the command only prints: a name there is not set. */
    private readonly printed: readonly string[] = [],
  ) {
    this.plain = !RUNS_TEXT.test(shell);
    this.roots = new Set([...given].filter((n) => this.writes(n) === 0));
  }
  /** What a subshell or a function sees: its own changes stay inside. */
  copy(): ShellVars {
    const c = new ShellVars(this.command, this.shell, this.roots, this.printed);
    c.vars = new Map(this.vars);
    c.plain = this.plain;
    return c;
  }
  /** Assignments in a `{ }` block may not have run: none of them counts from here. */
  block(): void {
    this.plain = false;
  }
  /** How often a name stands bare (not `$NAME`, `${NAME` or the option `-n`), or is set by `${NAME:=…}`. */
  private writes(name: string): number {
    const bare = `(?<![\\w$-])(?<!\\$\\{)${name}(?!\\w)|(?<=-)${name}=`;
    const set = `|\\$\\{${name}:?=|-v${name}(?!\\w)`;
    const count = (text: string, re: string) => [...text.matchAll(new RegExp(re, "g"))].length;
    return count(this.shell, bare + set) - this.printed.reduce((n, t) => n + count(t, bare), 0);
  }
  /**
   * One round of `for name in …`: `name` is `value`, and what the round sets is gone after
   * it. False when the name may be something else.
   */
  round(name: string, value: string, run: () => void): void {
    const { vars, plain } = this;
    this.vars = new Map(vars).set(name, { value, chained: false });
    run();
    this.vars = vars;
    this.plain = plain;
  }
  /** Set one time, or each time to the same plain value. */
  private once(name: string): boolean {
    return this.writes(name) === 1 || new Set(this.values(name)).size === 1;
  }
  /** The name is set by its loop only, so each round knows its value. */
  loops(name: string): boolean {
    return this.plain && this.writes(name) === 1;
  }
  /** Every value the command gives `name`, as plain words; null when one is not known. */
  values(name: string): string[] | null {
    const set = this.given(name, this.shell);
    const words = set.split(/\s+/).map(unquote).filter(Boolean);
    const times = [
      ...this.shell.matchAll(new RegExp(`(?<![\\w$])${name}=|\\bfor\\s+${name}\\s+in\\b`, "g")),
    ];
    return words.length && times.length === this.writes(name) && words.every(plainValue)
      ? words
      : null;
  }
  /** Reads one command in order; true when it only sets variables. */
  step(part: Part, cwd: string | null): boolean {
    if (!onSuccess(part.before)) {
      for (const [k, v] of this.vars) if (v.chained) this.vars.delete(k);
    }
    if (
      /^(if|then|elif|else|fi|while|until|for|select|case|do|done|function|\[\[)$/.test(
        part.words[0]?.t ?? "",
      )
    )
      this.plain = false;
    const sets = part.words.map((w) => (w.lit ? null : /^([A-Za-z_]\w*)=(.*)$/s.exec(w.t)));
    if (!sets.length || sets.some((m) => !m)) return false;
    const runs =
      (inOrder(part.before) || onSuccess(part.before)) &&
      (inOrder(part.after) || onSuccess(part.after));
    for (const m of sets) {
      const name = m?.[1] as string;
      this.vars.delete(name);
      if (!this.plain || !runs || !this.once(name)) continue;
      const value = this.expand({ t: m?.[2] as string, lit: false }, cwd);
      if (plainValue(value)) this.vars.set(name, { value, chained: onSuccess(part.before) });
    }
    return true;
  }
  /** Puts known values in; what is unknown stays a `$`, which no path check accepts. */
  expand(word: Word, cwd: string | null): string {
    if (word.lit) return word.t;
    return word.t.replace(
      /\$(?:\{(\w+)(?:(%%?|##?)([^{}$`]+))?\}|(\w+))/g,
      (all, a?: string, op?: string, pattern?: string, b?: string) => {
        const name = a ?? b ?? "";
        if (ROOTS.has(name) && (!op || (op === "%" && pattern === "/")))
          return this.roots.has(name) ? `$${name}` : `$(${name})`;
        if (name === "PWD" && !op)
          return cwd && this.writes("PWD") === 0 ? cwd.replace(/\/+$/, "") : all;
        const value = this.vars.get(name)?.value;
        if (value === undefined) return all;
        if (!op) return value;
        const left = rooted(value) ? null : trimmed(value, op, pattern ?? "");
        return left && plainValue(left) ? left : all;
      },
    );
  }
  /** Everything the command ever gives `name` (`X=…`, `X=(…)`, `for X in …`), as text. */
  given(name: string, text = this.command): string {
    if (!/^\w+$/.test(name)) return "";
    const set = new RegExp(
      `(?<![\\w$])${name}=(\\([^)]*\\)|"[^"]*"|'[^']*'|[^\\s;|&)]*)|\\bfor\\s+${name}\\s+in\\s+([^;\\n]*)`,
      "g",
    );
    return [...text.matchAll(set)].map((m) => m[1] ?? m[2] ?? "").join(" ");
  }
}

/** Wrappers' options that take the next word as their value. */
const WRAPPER_VALUE: Record<string, RegExp> = {
  sudo: /^-[ughpCTUrt]$/,
  doas: /^-[uC]$/,
  env: /^(-u|-C|--unset|--chdir)$/,
  timeout: /^(-k|-s|--kill-after|--signal)$/,
  nice: /^(-n|--adjustment)$/,
  ionice: /^-[cnp]$/,
  stdbuf: /^-[ioe]$/,
  time: /^-[fo]$/,
  caffeinate: /^-[tw]$/,
  exec: /^-a$/,
  xargs: /^-[EIJLnPRsSda]$/,
  parallel: /^(-[jaIN]|--jobs|--arg-file|--colsep|--delay|--timeout|--joblog)$/,
  ssh: /^-[BbcDEeFIiJLlmOopQRSWw]$/,
};
const PLAIN_WRAPPER = /^(command|nohup|builtin|setsid|noglob|nocorrect|chronic|coproc)$/;

/**
 * The command that really runs (D-134): without keywords, assignments and wrappers
 * (`sudo`, `env`, `timeout 5`, `nice`, `stdbuf`, `xargs`, `parallel`).
 */
function launched(words: string[]): string[] {
  let w = words;
  for (;;) {
    const cmd = base(w[0]);
    if (/^(if|then|elif|else|while|until|do|!|\{)$/.test(w[0] ?? "")) w = w.slice(1);
    else if (/^[A-Za-z_]\w*=/.test(w[0] ?? "")) w = w.slice(1);
    else if (cmd === "launchctl" && w[1] === "submit" && w.includes("--"))
      w = w.slice(w.indexOf("--") + 1);
    else if (PLAIN_WRAPPER.test(cmd) || (cmd !== "ssh" && cmd in WRAPPER_VALUE)) {
      // `command -v rm` only looks a name up.
      if (cmd === "command" && /^-[vV]/.test(w[1] ?? "")) return [];
      let i = 1;
      while (/^-/.test(w[i] ?? "")) i += WRAPPER_VALUE[cmd]?.test(w[i] as string) ? 2 : 1;
      if (cmd === "timeout") i++;
      w = w.slice(i);
    } else return w;
  }
}

const CODE_FLAG = /^(-[a-zA-Z]*[ceEpr]|--eval|--print|--command)$/;

/** The script or module an interpreter or a package runner is told to run, or null. */
function scriptOf(words: string[]): string | null {
  const cmd = base(words[0]);
  const rest = words.slice(1);
  const first = (value: RegExp, from = rest): number => {
    let i = 0;
    while (/^-/.test(from[i] ?? "")) i += value.test(from[i] as string) ? 2 : 1;
    return i;
  };
  if (/^(python[\d.]*|pypy\d*)$/.test(cmd)) {
    for (let i = 0; i < rest.length; i++) {
      const t = rest[i] as string;
      if (/^-[a-zA-Z]*m$/.test(t)) return rest[i + 1] ?? null;
      if (/^-[a-zA-Z]*c$/.test(t)) return null;
      if (/^-[WX]$/.test(t)) i++;
      else if (!t.startsWith("-")) return t;
    }
    return null;
  }
  if (/^(node|ruby|perl|php|osascript|tsx|ts-node|vite-node)$/.test(cmd)) {
    const value = /^(-r|--require|--import|--loader|--env-file|-I|-l)$/;
    if (cmd !== "php" && rest[0] === "--test") return null;
    const i = first(value);
    if (rest.slice(0, i).some((t) => CODE_FLAG.test(t) && !value.test(t))) return null;
    return rest[i] === "watch" ? (rest[i + 1] ?? null) : (rest[i] ?? null);
  }
  if (/^(bash|sh|zsh|dash|ksh|fish)$/.test(cmd)) return rest[first(/^[-+][oO]$/)] ?? null;
  if (cmd === "source" || cmd === ".") return rest[0] ?? null;
  if (/^(npm|pnpm|yarn|bun|deno)$/.test(cmd)) {
    const value = /^(-C|--cwd|--dir|--prefix|--filter|-F|-w|--workspace|-r|--preload|--config|-c)$/;
    const i = first(value);
    if (rest.slice(0, i).some((t) => /^(-e|-p|--eval|--print)$/.test(t))) return null;
    const sub = rest[i];
    if (sub === "run" || sub === "run-script") {
      const after = rest.slice(i + 1);
      return after[first(value, after)] ?? null;
    }
    return sub ?? null;
  }
  return null;
}

/** `uv run …`, `npx …`, `bun x …`: the command they start, or null when they start none. */
function runner(words: string[]): string[] | null {
  const cmd = base(words[0]);
  const skip = (from: number, value: RegExp): string[] => {
    let i = from;
    while (/^-/.test(words[i] ?? "")) {
      if (/^(-m|--module)$/.test(words[i] as string))
        return ["python3", "-m", ...words.slice(i + 1)];
      i += value.test(words[i] as string) ? 2 : 1;
    }
    return words.slice(i);
  };
  const uv =
    /^(--with|--with-requirements|--with-editable|-p|--python|--extra|--group|--only-group|--project|--directory|--env-file|--index|--index-url|--from|--refresh-package)$/;
  const at = words.findIndex((t, i) => i > 0 && !t.startsWith("-"));
  if (cmd === "uv" && words[at] === "run") return skip(at + 1, uv);
  if (cmd === "uv" && words[at] === "tool" && words[at + 1] === "run") return skip(at + 2, uv);
  if (cmd === "uvx") return skip(1, uv);
  const pkg = /^(-p|--package)$/;
  if (/^(npx|bunx|pnpx)$/.test(cmd)) return skip(1, pkg);
  if (/^(bun|npm|pnpm|yarn)$/.test(cmd) && /^(x|exec|dlx)$/.test(words[at] ?? ""))
    return skip(at + 1, pkg);
  return null;
}

/** What can run a file or a text, or give a file another name: then a document may run too. */
const MAY_RUN =
  /^(bash|sh|zsh|dash|ksh|fish|eval|source|exec|xargs|parallel|ssh|chmod|trap|su|watch|find|make|at|crontab|launchctl|osascript|mv|cp|ln|install|rsync|tee|dd)$/;
const RUNS_CODE = /\b(subprocess|system|popen|exec\w*|spawn\w*|eval|rename|copy\w*|move)\b/i;

/**
 * No part of the command can run a document it writes (`cat > note.md`): no shell, no copy
 * under another name, no program started by a path or a variable, no code that starts one.
 */
function runsNoFile(list: Part[]): boolean {
  return list.every((p) => {
    const words = p.words.map((w) => w.t);
    const head = launched(words)[0] ?? "";
    const texts = [...p.heredocs.map((d) => d.body), ...words.filter((w) => /[\s(]/.test(w))];
    const code = !/^(cat|bb|git|gh)$/.test(head) && texts.some((t) => RUNS_CODE.test(t));
    const named = [...words.slice(1), ...p.reads].some((w) => /\.(md|txt)$|[$*?]/.test(w));
    return (
      !words.some((w) => MAY_RUN.test(base(w))) &&
      !(head === "." || /^[$`]|\//.test(head)) &&
      !code &&
      !(/^(python[\d.]*|node|bun|deno|ruby|perl|php|npx|bunx|uv|tsx|awk)$/.test(head) && named) &&
      p.inner.every(runsNoFile) &&
      (!p.group || runsNoFile(p.group.parts))
    );
  });
}

/** A document for people, not a script or an agent's instructions. */
const isNote = (path: string) =>
  /\.(md|txt)$/i.test(path) && !/(^|\/)(claude|agents|gemini|skill)[^/]*\.md$/i.test(path);

/** A delete written where the plugin could not read the command around it. */
const DELETE_WORD =
  /(^|[^\w.-])(rm|rmdir|shred|unlink|srm|trash)\s+\S|\s--?delete\b|\bremove-source-files\b/;
/** The same in a text that may be prose or another language. */
const DELETE_CALL = /(^|[^\w.-])(rm|rmdir|shred|unlink|srm|trash)\s+[-~/$"']|\s--?delete\b/;

const base = (t: string | undefined) => unquote(t ?? "").replace(/^.*\//, "");
const args = (toks: string[]) => toks.slice(1).filter((t) => !t.startsWith("-"));
const DELETER = /^(rm|rmdir|shred|unlink|trash|srm)$/;

/**
 * Commands that only read local files or print, whatever their words are: they send,
 * publish, write and delete nothing. One that can with some option is in `readsOnly`.
 */
const READER =
  /^(cd|ls|cat|head|tail|wc|cmp|diff|grep|stat|du|cut|tr|jq|shasum|basename|dirname|realpath|readlink|pwd|echo|true|test|\[|done|fi)$/;

/** The word without its variables: what is left when they are empty. */
const unset = (t: string) => t.replace(/\$(\{\w+\}|\w+|[@*#?!$-])/g, "");
/** A variable decides whether the word is an option, or which one. */
const hiddenOption = (w: Word) => !w.lit && w.t.includes("$") && /^-/.test(unset(w.t));

/** One simple command only reads. Its words are without quotes, as the shell gives them. */
function readsOnly(part: Part): boolean {
  if (part.group || part.inner.length || part.heredocs.length) return false;
  if (part.writes.some((w) => w.t !== "/dev/null")) return false;
  const words = [...part.words];
  while (/^(do|then|else)$/.test(words[0]?.t ?? "")) words.shift();
  const cmd = words.shift()?.t;
  if (cmd === undefined) return true;
  const rest = words.map((w) => w.t);
  const options = (from: number) => rest.slice(from).some((t) => t.startsWith("-"));
  if (words.some(hiddenOption) || rest.some((t) => /^--(pre|hostname-bin|output)/.test(t)))
    return false;
  switch (cmd) {
    case "for":
      // Each value stays one word and no option; PATH (zsh: `path`) says what `ls` is.
      return (
        /^([a-z]\w*|[A-Z])$/.test(rest[0] ?? "") &&
        !/path$/.test(rest[0] ?? "") &&
        rest[1] === "in" &&
        !options(2) &&
        !rest.slice(2).some((t) => !t || /\s/.test(t))
      );
    case "rg":
      return true;
    case "launchctl":
      return /^(print|list)$/.test(rest[0] ?? "");
    case "printf": // -v sets a variable
      return !options(0);
    case "uniq": // a second file is written
      return rest.every((t) => /^-[\w=-]+$/.test(t));
    case "file": // -C writes a file
      return rest.every((t) => !t.startsWith("-") || /^(-[biI]|--brief|--mime-type)$/.test(t));
    case "sed":
      return (
        rest[0] === "-n" &&
        /^(\d+|\$)(,(\d+|\$))?p$/.test(rest[1] ?? "") &&
        // Outside single quotes `$p` is a variable.
        (!!words[1]?.lit || !rest[1]?.includes("$")) &&
        !options(2)
      );
    case "sqlite3":
      // Without its SQL on the line it takes commands from its input.
      return (
        rest[0] === "-readonly" &&
        rest.length > 2 &&
        !options(1) &&
        words.slice(2).every((w) => w.lit || !w.t.includes("$")) &&
        // `edit` starts a program, in quotes or brackets too; the others can write a file.
        !/(^|["'\s])\.[a-z]|\b(edit|load_extension|writefile|zipfile|vacuum|attach|create|insert)\b/i.test(
          rest.slice(1).join("\n"),
        )
      );
  }
  return READER.test(cmd);
}

/**
 * AGT-559: every part of the command is a known reader, so a name in it («cmp
 * scripts/telegram-probe.py») is only a file that is read, never a script that sends.
 * Fails closed: a substitution, a heredoc, a write to a file, a variable set or run as a
 * command, or any command not listed here leaves the command to the checks below.
 * AGT-582: the parts and words are the shell's own (parseShell), never cut from the text:
 * a redirection on a new line or a quote inside a word hid a command or an option.
 */
function readOnly(command: string): boolean {
  // Quoted text aside: what could hide or run another command is never a plain read.
  const bare = command.replace(/"(?:\\.|[^"\\])*"|'[^']*'/g, "Q");
  if (
    /["'\\()]|\$Q|<<|(^|[\s;&|])#/.test(bare) ||
    /`|\$\(|\$\{\w*[^\w}]|\$\{?(_(?!\w)|IFS)/.test(command)
  )
    return false;
  // Braces may spell out an option (`{--pre,x}`) unless plain text stands before them.
  const braced = bare.replace(/\$\{/g, "$").match(/[^\s;&|]*\{/g) ?? [];
  if (braced.some((t) => !/^(?!Q)[\w./~]/.test(t))) return false;
  // A pattern at the start of a word may name a file called like an option of `rg`.
  if (/\brg\b/.test(bare) && /\s([*?]|\[\S)/.test(bare)) return false;
  // `2>&1` writes to no file; `2>>&2` makes one in zsh.
  const text = command.replace(/((?<=[ \t;|&])[012])?(?<![<>&])>&[12](?=[\s;|&]|$)/g, " ");
  const { parts, odd } = parseShell(text);
  return !odd && parts.every(readsOnly);
}

/** What a command inside another one is given by it. */
interface Outer {
  roots: ReadonlySet<string>;
  links: ReadonlySet<string> | null;
}

/** Where a command runs: the folders it may be in, its variables. */
interface Place extends Folder {
  vars: ShellVars;
  /** The function whose body this is. */
  fn: string | null;
}

/** Reads a parsed command part by part; `out` collects the bans. */
class BanReader {
  readonly out: Grant[] = [];
  /** Functions that run the words they are given (`run() { "$@"; }`). */
  private readonly forwards = new Set<string>();
  /** Functions that change the folder of whoever calls them. */
  private readonly movers = new Set<string>();
  private readonly links: ReadonlySet<string> | null;
  /** `cd` may be another command here, or go where the line does not say. */
  private readonly cdUnsure: boolean;
  constructor(
    private readonly command: string,
    private readonly depth: number,
    private readonly work: string | null,
    private readonly shell: string,
    private readonly outer: Outer,
    /** It runs a text in its own shell that is not all here (`source env.sh`). */
    private readonly sourced: boolean,
    /** Nothing in it can run a document it writes. */
    private readonly inert: boolean,
    private readonly printed: readonly string[],
  ) {
    const seen = new ShellVars(command, shell, new Set());
    const made = linksIn(command, (name) => seen.values(name));
    this.links = made && outer.links && new Set([...made, ...outer.links]);
    this.cdUnsure =
      /\b(alias|CDPATH)\b|\b(cd|pushd|popd|exit|command|builtin)\s*\(\s*\)|\bfunction\s+(cd|pushd|popd|exit|command|builtin)\b/.test(
        shell,
      );
  }

  private ownDir(p: string | null): boolean {
    if (!p) return false;
    const root = rooted(p);
    if (root) return inRoot(root.name, root.rest);
    return ownFolder(p) || inWork(p.replace(/\/+$/, ""), this.work);
  }

  place(cwd: string | null): Place {
    // What a sourced file sets is not seen: the storage's name may mean another folder.
    const roots = [...this.outer.roots].filter((n) => !this.sourced || n === "TMPDIR");
    const vars = new ShellVars(this.command, this.shell, new Set(roots), this.printed);
    return { now: [{ cwd, own: this.ownDir(cwd) }], missed: [], vars, fn: null };
  }

  /** The one folder the command is in, or null. */
  private cwd(at: Place): string | null {
    return at.now.length === 1 ? (at.now[0] as Dir).cwd : null;
  }

  /** The commands of this list change its shell's folder. */
  private moves(list: Part[]): boolean {
    return list.some((p) => {
      const cmd = base(launched(p.words.map((w) => w.t))[0]);
      return (
        /^(cd|pushd|popd|eval|source|\.)$/.test(cmd) ||
        this.movers.has(cmd) ||
        (p.group?.kind === "block" && this.moves(p.group.parts))
      );
    });
  }

  /** `data`: text that is not itself run (a heredoc's body); `piped`: its output is run by a shell. */
  walk(parts: Part[], at: Place, data = false, piped = false): void {
    const moves = new Moves();
    const inside = () => ({ ...at, missed: [], vars: at.vars.copy() });
    let skip = 0;
    parts.forEach((part, i) => {
      if (i < skip) return;
      Object.assign(at, moves.before(part, at));
      skip = this.loop(parts, i, at, data, piped);
      if (skip > i) return;
      // The second round of a loop starts where the first one ended.
      if (/^(for|while|until|select)$/.test(loopWord(part))) {
        const end = parts.map((p) => p.words[0]?.t).lastIndexOf("done");
        if (this.moves(parts.slice(i, end < 0 ? undefined : end)))
          at.now = anyOf(at.now, [UNKNOWN_DIR]);
      }
      for (const inner of part.inner) this.walk(inner, inside(), data, false);
      const shell = piped || this.feedsShell(parts, i);
      const to = part.writes.map((w) => at.vars.expand(w, null));
      // AGT-559: `cat > note.md` puts down a text; a command quoted in it is not run.
      const note =
        this.inert &&
        !piped &&
        part.words.length === 1 &&
        part.words[0]?.t === "cat" &&
        to.length === 1 &&
        to.every(isNote);
      for (const doc of part.heredocs)
        if (shell || !note || !doc.quoted) this.heredoc(doc, shell, at);
      // A file given to a shell as its commands is a script that runs.
      if (shell && !data)
        for (const f of [...part.reads, ...part.words.slice(1).map((w) => w.t)]) this.sender(f, at);
      const g = part.group;
      if (g?.kind === "function") {
        // Where it is called from is not known once the command changes folders.
        const lost = /\b(cd|pushd|popd)\b/.test(this.shell);
        const name = part.words.at(-1)?.t ?? "";
        if (this.moves(g.parts)) this.movers.add(name);
        this.walk(g.parts, { ...inside(), ...(lost && { now: [UNKNOWN_DIR] }), fn: name }, data);
        return;
      }
      if (g?.kind === "subshell") this.walk(g.parts, inside(), data, shell);
      if (g?.kind === "block") {
        at.vars.block();
        this.block(at, part.before, part.after, (place) => {
          this.walk(g.parts, place, data, shell);
          return g.parts.at(-1)?.after ?? "";
        });
      }
      const cwd = this.cwd(at);
      if (at.vars.step(part, cwd)) return;
      this.words(
        part.words.map((w) => at.vars.expand(w, cwd)),
        at,
        data,
        (to) => Object.assign(at, moves.moved(part, at, to)),
      );
    });
  }

  /** Commands that run in this shell as one: a `{ }` block, a loop. `run` gives the last operator. */
  private block(at: Place, before: string, after: string, run: (place: Place) => string): void {
    const was = anyOf(at.now, at.missed);
    const place: Place = { ...at, missed: [] };
    const last = run(place);
    at.now = place.now;
    at.missed = anyOf(was, place.missed);
    // In a pipe or in the background it is a shell of its own.
    const own = [before, after].every((op) => !isPipe(op) && !/^&(?!&)/.test(op));
    if (!own || !inOrder(last)) at.now = anyOf(at.now, at.missed);
  }

  /** Rounds of loops read one by one so far. */
  private rounds = 0;
  /**
   * `for v in a b; do …; done` over words that are all on the page is read round by round,
   * as the shell runs it. Gives the index after its `done`, or 0 when it is no such loop.
   */
  private loop(parts: Part[], i: number, at: Place, data: boolean, piped: boolean): number {
    const head = parts[i] as Part;
    const [word, name, into, ...list] = head.words;
    if (word?.t !== "for" || into?.t !== "in" || !name || !/^[A-Za-z_]\w*$/.test(name.t)) return 0;
    let deep = 1;
    let end = i + 1;
    for (; end < parts.length; end++) {
      const p = parts[end] as Part;
      if (/^(for|while|until|select)$/.test(loopWord(p))) deep++;
      if (p.words[0]?.t === "done" && --deep === 0) break;
    }
    const body = parts.slice(i + 1, end);
    const first = body[0];
    const done = parts[end];
    const values = list.map((w) => at.vars.expand(w, this.cwd(at)));
    if (
      !first ||
      !done ||
      first.words[0]?.t !== "do" ||
      !inOrder(head.after) ||
      head.inner.length ||
      done.words.length > 1 ||
      !values.length ||
      !values.every(plainValue) ||
      !at.vars.loops(name.t) ||
      this.rounds + values.length > 60 ||
      skips(body)
    )
      return 0;
    this.rounds += values.length;
    const round = [{ ...first, before: "", words: first.words.slice(1) }, ...body.slice(1)];
    this.block(at, head.before, done.after, (place) => {
      for (const value of values)
        place.vars.round(name.t, value, () => {
          place.now = anyOf(place.now, place.missed);
          place.missed = [];
          this.walk(round, place, data, piped);
        });
      return "";
    });
    const shell = piped || this.feedsShell(parts, end);
    for (const doc of done.heredocs) this.heredoc(doc, shell, at);
    for (const inner of done.inner) this.walk(inner, { ...at, vars: at.vars.copy() }, data);
    return end + 1;
  }

  /** The command `i` is, or is piped into, a shell that reads its input as commands. */
  private feedsShell(parts: Part[], i: number): boolean {
    for (let k = i; k < parts.length; k++) {
      const w = launched((parts[k] as Part).words.map((x) => x.t));
      const cmd = base(w[0]);
      if (/^(bash|sh|zsh|dash|ksh|fish)$/.test(cmd)) {
        if (w.slice(1).every((t) => t.startsWith("-") && !/^-[a-z]*c/.test(t)) || w.includes("-s"))
          return true;
      }
      if (cmd === "ssh" || cmd === "eval" || cmd === "source" || cmd === ".") return true;
      if (!/^\|&?\n*$/.test((parts[k] as Part).after)) return false;
    }
    return false;
  }

  private heredoc(doc: Heredoc, shell: boolean, at: Place): void {
    if (shell) {
      this.out.push(...this.inner(doc.body, at));
      return;
    }
    if (!doc.quoted) {
      // The shell runs what is in $( ) and backticks before it passes the text on.
      const run = substitutions(doc.body);
      if (run.odd && DELETE_CALL.test(doc.body)) this.out.push("destroy");
      this.walk(run.parts, { ...at, missed: [], vars: at.vars.copy() });
    }
    const whole = parseShell(doc.body, { subst: false });
    // A text that is not shell (prose, another language) is read line by line.
    const pieces = whole.odd
      ? doc.body.split("\n").map((l) => ({ ...parseShell(l, { subst: false }), text: l }))
      : [{ ...whole, text: doc.body }];
    for (const p of pieces) {
      if (p.odd && DELETE_CALL.test(p.text)) this.out.push("destroy");
      // The text may be run later as a script: what it sets itself counts in it.
      this.walk(
        p.parts,
        { ...this.place(null), vars: new ShellVars(this.command, this.command, this.outer.roots) },
        true,
      );
    }
  }

  /** A name that says it sends: only where the thing it names is started. */
  private sender(name: string | null | undefined, at: Place): void {
    if (!name) return;
    const v = /^\$\{?(\w+)/.exec(name)?.[1];
    const names = v ? at.vars.given(v).split(/[\s"'()]+/) : [name];
    if (names.some((n) => SENDER_NAME.test(base(n)))) this.out.push("people");
  }

  /** A command another shell runs: in any folder this one may be in, with its variables. */
  private inner(code: string, at: Place | null): Grant[] {
    const outer = { roots: at ? at.vars.roots : new Set<string>(), links: this.links };
    return (at?.now ?? [UNKNOWN_DIR]).flatMap((d) =>
      commandBans(code, d.cwd, this.depth + 1, this.work, outer),
    );
  }

  /** `at` null: it runs on another machine. */
  private nested(code: string | undefined, at: Place | null): void {
    if (code) this.out.push(...this.inner(code, at));
  }

  /** The folder a `cd` from `d` goes to; what cannot be followed is unknown. */
  private go(to: string, d: Dir): Dir {
    if (this.cdUnsure || to.split("/").includes("..") || throughLink(`${to}/`, this.links))
      return UNKNOWN_DIR;
    const root = rooted(to);
    if (to.startsWith("/") || root) {
      if (/[$`~]/.test(root ? root.rest : to)) return UNKNOWN_DIR;
      // With the name unset, `cd "$TMPDIR"` stays where it is: something must follow it.
      if (root && (this.sourced || !/^\/[\w@%+:,=./-]*\w/.test(root.rest))) return UNKNOWN_DIR;
      return { cwd: to, own: this.ownDir(to) };
    }
    if (/^[$`~+]/.test(to) || !d.cwd) return UNKNOWN_DIR;
    const cwd = `${d.cwd.replace(/\/+$/, "")}/${to}`;
    if (!rooted(cwd)) return { cwd, own: d.own };
    return /[$`*?[{]/.test(to) ? UNKNOWN_DIR : { cwd, own: this.ownDir(cwd) };
  }

  /** One simple command, its words already without quotes. */
  private words(all: string[], at: Place, data: boolean, move: (to: Dir[]) => void): void {
    const out = this.out;
    const own = (t: string) =>
      at.now.every((d) => ownPath(t, d.cwd, d.own, this.work) && !throughLink(t, this.links));
    const ownHere = at.now.every((d) => d.own);
    // xargs rm / parallel rm: the targets are not on the line.
    const w0 = all.findIndex((t) => /^(xargs|parallel)$/.test(base(t)));
    const toks = launched(all);
    if (w0 >= 0 && DELETER.test(base(toks[0]))) out.push("destroy");
    const cmd = base(toks[0]);
    if (!cmd) return;
    const again = (words: string[]) => this.words(words, at, data, move);
    const head = /^\$\{?([\w@*]+)/.exec(toks[0] as string)?.[1];
    if (head) {
      if (/^[@*1]$/.test(head) && at.fn) this.forwards.add(at.fn);
      else if (DELETE_WORD.test(` ${at.vars.given(head)} x`)) out.push("destroy");
    }
    if (this.forwards.has(cmd) && toks.length > 1) {
      // Which of its words the function starts is not known: the first, a delete, a text.
      toks.forEach((t, i) => {
        if (i === 1 || (i > 1 && DELETER.test(base(t)))) again(toks.slice(i));
        if (i && /\s/.test(t)) this.nested(t, at);
      });
      return;
    }
    if (cmd === "MCP" && toks[1] === "Tool") {
      out.push(...toolBans(toks[2] ?? ""));
      return;
    }
    const flags = toks.filter((t) => t.startsWith("-"));
    // `cd` moves where relative paths point.
    if (cmd === "cd" || cmd === "pushd" || cmd === "popd") {
      const to = cmd === "popd" || args(toks).length > 1 ? "~" : (args(toks)[0] ?? "~");
      move(at.now.map((d) => this.go(to, d)));
      return;
    }
    // A function, or a text run here, may leave the folder too.
    if (this.movers.has(cmd)) move([UNKNOWN_DIR]);
    if (/^(eval|source|\.)$/.test(cmd)) {
      const given = at.now.some((d) => d.cwd && rooted(d.cwd));
      if (given || /\b(cd|pushd|popd)\b/.test(toks.join(" "))) move([UNKNOWN_DIR]);
    }
    // `eval "$@"`, `sh -c "$1"` in a function: it runs what it is given.
    if (
      at.fn &&
      /^(eval|bash|sh|zsh|dash|ksh|fish)$/.test(cmd) &&
      toks.some((t) => /^\$\{?[@*\d]/.test(t))
    )
      this.forwards.add(at.fn);
    // A command inside a shell string: read it the same way.
    if (/^(bash|sh|zsh|dash|ksh|fish)$/.test(cmd)) {
      const c = toks.findIndex((t) => /^-[a-z]*c[a-z]*$/.test(t));
      if (c > 0) this.nested(toks[c + 1], at);
      else if (!data) this.sender(scriptOf(toks), at);
      return;
    }
    if (cmd === "eval" || cmd === "watch") {
      this.nested(args(toks).join(" "), at);
      return;
    }
    // `trap 'rm …' EXIT`, `su -c 'rm …'`: a command given as text.
    if (cmd === "trap") this.nested(args(toks)[0], at);
    if (cmd === "su" && toks.includes("-c")) this.nested(toks[toks.indexOf("-c") + 1], at);
    if (cmd === "ssh") {
      let i = 1;
      while (/^-/.test(toks[i] ?? "")) i += WRAPPER_VALUE.ssh?.test(toks[i] as string) ? 2 : 1;
      this.nested(toks.slice(i + 1).join(" "), null);
      return;
    }
    const started = runner(toks);
    if (started) {
      again(started);
      return;
    }
    if (DELETER.test(cmd)) {
      const targets = args(toks);
      if (!targets.length || targets.some((t) => !own(t))) out.push("destroy");
    }
    if (cmd === "find") {
      const runs: string[][] = [];
      toks.forEach((t, i) => {
        if (!/^-(exec|execdir|ok|okdir)$/.test(t)) return;
        const end = toks.findIndex((x, j) => j > i && (x === ";" || x === "+"));
        runs.push(toks.slice(i + 1, end < 0 ? toks.length : end));
      });
      const removes = runs.filter((r) => DELETER.test(base(launched(r)[0])));
      if (toks.includes("-delete") || removes.length) {
        const end = toks.findIndex((t, i) => i > 0 && (t.startsWith("-") || t.startsWith("$(")));
        const roots = toks.slice(1, end < 0 ? toks.length : end);
        // `find .` walks the current folder: only the work's own.
        const inside = (r: string) => (r === "." || r === "./" ? ownHere : own(r));
        if (!roots.length || roots.some((r) => !inside(r))) out.push("destroy");
      }
      for (const r of runs) if (!removes.includes(r)) again(r);
    }
    if (cmd === "rsync" && flags.some((f) => /^--(delete|remove-source-files)/.test(f))) {
      const a = args(toks);
      const dest = a.at(-1);
      const src = a.length > 1 ? a.slice(0, -1) : [];
      if (!dest || !own(dest)) out.push("destroy");
      if (flags.includes("--remove-source-files") && src.some((s) => !own(s))) out.push("destroy");
    }
    if (cmd === "git") {
      const c = toks.indexOf("-C");
      const where = c > 0 ? (toks[c + 1] ?? "") : null;
      const sub = toks
        .slice(1)
        .find((t, i, a) => !t.startsWith("-") && !/^-[Cc]$/.test(a[i - 1] ?? ""));
      // Untracked files in someone else's folder may be the user's only copy.
      const ownRepo = where ? this.ownDir(where) && !throughLink(`${where}/`, this.links) : ownHere;
      if (sub === "clean" && !ownRepo) out.push("destroy");
      // Uncommitted edits in someone else's checkout are lost for good.
      const rest = toks.slice(toks.indexOf(sub ?? "") + 1);
      if (!ownRepo) {
        if (sub === "reset" && rest.includes("--hard")) out.push("destroy");
        if (sub === "stash" && /^(drop|clear)$/.test(rest[0] ?? "")) out.push("destroy");
        if ((sub === "checkout" || sub === "restore") && rest.includes("--") && rest.includes("."))
          out.push("destroy");
        if (sub === "restore" && rest.includes(".") && !rest.includes("--staged"))
          out.push("destroy");
      }
      if (sub === "push") {
        const rest = toks.slice(toks.indexOf("push") + 1).filter((t) => !t.startsWith("-"));
        const remote = rest[0];
        // The repository's own private remote is origin (D-084); any other can be public.
        if (remote && remote !== "origin") out.push("publish");
      }
    }
    if (cmd === "gh") {
      const line = toks.join(" ");
      if (
        /^gh (repo (create|edit)|gist create)\b/.test(line) &&
        /--public|--visibility[= ]public|\s-p\b/.test(line)
      )
        out.push("publish");
      if (/^gh (repo|release|gist) delete\b/.test(line)) out.push("destroy");
      // A write through the API (comments, releases, settings) is a publication.
      if (/^gh api\b/.test(line) && /\s(-X|--method)[= ]?(?!GET\b)[A-Z]+/i.test(line))
        out.push("publish");
      if (
        /^gh api\b/.test(line) &&
        /\s(-f|-F|--field|--raw-field|--input)[= ]/.test(line) &&
        !/\s(-X|--method)[= ]?GET\b/i.test(line)
      )
        out.push("publish");
      // A PR, issue or comment in another repository is a public post.
      if (/^gh (pr|issue) (create|comment)\b/.test(line) && /\s(--repo|-R)[= ]/.test(line))
        out.push("publish");
    }
    if (
      /^(npm|bun|pnpm|yarn|cargo|gem|twine|poetry|flit|vsce|ovsx)$/.test(cmd) &&
      toks.slice(1).some((t) => /^(publish|upload|push)$/.test(t)) &&
      !flags.some((f) => /^--dry-?run$/.test(f))
    )
      out.push("publish");
    if (
      /^(mail|mailx|sendmail|msmtp|mutt)$/.test(cmd) &&
      (!data || toks.some((t) => t === "-s" || t.includes("@")))
    )
      out.push("people");
    // Security's review of c851a1c8 (high 3): a send over HTTP or by a script.
    if (/^(curl|wget|http|https|xh|httpie)$/.test(cmd)) {
      const line = toks.join(" ");
      const url = toks.find((t) => /^https?:\/\//.test(t)) ?? "";
      const local = /^https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])([:/]|$)/.test(url);
      if (MESSAGE_HOST.test(line)) out.push("people");
      else if (!local && url) {
        const method = /(^|\s)(-X|--request)\s*(\S+)/.exec(line)?.[3]?.toUpperCase();
        if (method === "DELETE") out.push("destroy");
        else if (
          (method && method !== "GET" && method !== "HEAD") ||
          /(^|\s)(-d|--data\S*|-F|--form\S*|--json|-T|--upload-file|--post-data|--post-file)(\s|=|$)/.test(
            line,
          ) ||
          (cmd !== "curl" && cmd !== "wget" && /\s\w+=/.test(line))
        )
          out.push("people");
      }
    }
    // A script whose name says it sends («send_telegram.py», «notify-x»).
    if (!data) {
      if (cmd === "rg") this.sender(toks[toks.indexOf("--pre") + 1], at);
      if (cmd === "sqlite3")
        for (const t of toks) this.nested(/^\.(?:shell|system)\s+(.*)/s.exec(t)?.[1], at);
      this.sender(toks[0], at);
      this.sender(scriptOf(toks), at);
    }
    // Cloud storage: a delete, or a public copy.
    const line = toks.join(" ");
    if (
      /^(aws s3 (rm|rb)|aws s3api delete-\S+|gsutil (rm|rb)|gcloud storage (rm|buckets delete)|rclone (delete|purge|deletefile|rmdirs?)|wrangler r2 object delete)\b/.test(
        line,
      )
    )
      out.push("destroy");
    if (/^(aws s3 sync|rclone sync)\b/.test(line) && /--delete/.test(line)) out.push("destroy");
    if (
      /--acl[= ]public-read|\bgsutil (acl|iam) ch\b.*\ball(Authenticated)?Users\b|--public-read\b|\bmake_public\b/.test(
        line,
      )
    )
      out.push("publish");
    // Moving the user's files away is how a delete starts.
    if (cmd === "mv") {
      const a = args(toks);
      const t = flags.findIndex((f) => /^(-t|--target-directory)/.test(f)) >= 0;
      const dest = a.at(-1) ?? "";
      const temp = (p: string) => isTemp(`${p}/`) || !!rooted(p);
      const away = temp(dest) || (!/^[/$~]/.test(dest) && at.now.some((d) => temp(d.cwd ?? "")));
      if (a.length >= 2 && (t ? a : a.slice(0, -1)).some((x) => !own(x)) && (t || away))
        out.push("destroy");
    }
    if (cmd === "gws" && /\b(send|reply|forward)\b/.test(line)) out.push("people");
    if (
      cmd === "gws" &&
      /\bcalendar\b/.test(line) &&
      /\b(insert|create|update|patch|move|quickAdd)\b/.test(line)
    )
      out.push("people");
  }
}

/** The word that opens a loop, also right after `do` or `then`. */
const loopWord = (p: Part): string =>
  (/^(do|then|else)$/.test(p.words[0]?.t ?? "") ? p.words[1]?.t : p.words[0]?.t) ?? "";

/** `break` or `continue` somewhere in a loop: a round may end early. */
const skips = (list: Part[]): boolean =>
  list.some(
    (p) =>
      /^(break|continue)$/.test(launched(p.words.map((w) => w.t))[0] ?? "") ||
      (!!p.group && skips(p.group.parts)),
  );

/** The bans one shell command names, read from its structure. */
export function commandBans(
  command: string,
  cwd: string | null,
  depth = 0,
  work: string | null = null,
  outer: Outer = { roots: ROOTS, links: new Set() },
): Grant[] {
  if (readOnly(command)) return [];
  const { parts, odd } = parseShell(command);
  // A command that could not be read keeps every text in it.
  const reader = new BanReader(
    command,
    depth,
    work,
    odd ? command : shellText(command, parts),
    outer,
    runsText(parts),
    !odd && depth === 0 && runsNoFile(parts),
    odd || runsText(parts) || /\becho\s*\(\s*\)|\bfunction\s+echo\b|\balias\b/.test(command)
      ? []
      : printedIn(parts),
  );
  // SQL that removes a table's data, wherever it is written.
  if (
    /\b(drop\s+(table|database|schema)|truncate\s+(table\s+)?[\w"`]+|delete\s+from\s+[\w"`]+)/i.test(
      command,
    )
  )
    reader.out.push("destroy");
  // A mail or chat service named anywhere (python3 -c, node -e, a URL in a script).
  if (MESSAGE_HOST.test(command)) reader.out.push("people");
  // A nested shell too deep to follow is not read as harmless.
  if (depth > 3) return uniq([...reader.out, "destroy"]);
  // What could not be read and speaks of a delete is one.
  if (odd && DELETE_WORD.test(command)) reader.out.push("destroy");
  reader.walk(parts, reader.place(cwd));
  return uniq(reader.out);
}

/**
 * AGT-559: the only thing between this delete and the work's own files is an unknown
 * current folder: with a folder of its own it names no ban. Never a `~`, `..`, a whole
 * folder or a full path elsewhere: those stay the user's.
 */
export function needsFullPath(command: string, cwd: string | null, work: string | null): boolean {
  // `cd "$TMPDIR" && rm -rf x`: with the name unset it is another folder.
  const named = command.replace(
    /\b(cd\s+)("?)\$(TMPDIR|\{TMPDIR\})\/?\2(?=\s*(&&|[;\n]))/g,
    '$1"$TMPDIR/agents-unknown-folder"',
  );
  return (
    !cwd &&
    commandBans(command, null, 0, work).includes("destroy") &&
    commandBans(named, "/tmp/agents-unknown-folder", 0, work).length === 0
  );
}

/** Words of a tool name: `mcp__claude_ai_Gmail__send_message` → mcp, claude, ai, gmail, send, message. */
const toolWords = (tool: string) =>
  tool
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);

const TOOL_PEOPLE = new Set([
  "send",
  "reply",
  "forward",
  "post",
  "tweet",
  "retweet",
  "quote",
  "invite",
  "share",
  "pay",
  "purchase",
  "checkout",
  "order",
  "book",
  "sign",
  "submit",
  "respond",
]);
const TOOL_PUBLISH = new Set(["publish", "unpublish"]);
const TOOL_DESTROY = new Set(["delete", "trash", "remove", "clear", "wipe", "purge", "destroy"]);
const TOOL_WRITE = new Set([
  "create",
  "update",
  "edit",
  "schedule",
  "add",
  "set",
  "pin",
  "upload",
  "insert",
  "patch",
  "move",
  "rsvp",
]);
const TOOL_REACH = new Set([
  "message",
  "messages",
  "event",
  "events",
  "poll",
  "group",
  "participants",
  "comment",
  "reaction",
  "status",
  "story",
  "channel",
  "invite",
  "invites",
  "email",
  "mail",
  "admin",
  "chat",
]);
const TOOL_SHELL = new Set(["bash", "shell", "sh", "zsh", "terminal", "exec", "command", "run"]);

/**
 * The plugin's own tools that talk to the user's agents and threads, and the
 * provider's own message to another agent (Claude's SendMessage): a technical
 * step inside the plugin, never a message to a person (AGT-270, Denis 10.12
 * 15:24). agents_thread_send keeps its own send check.
 */
const AGENT_TALK = new Set([
  "agents_ask",
  "agents_thread_ask",
  "agents_thread_send",
  "agents_task_start",
  "agents_task_tell",
]);
function agentTalk(tool: string): boolean {
  const t = tool.trim();
  if (t === "SendMessage") return true;
  const name = /^mcp__[^_].*?__([a-z_]+)$/.exec(t)?.[1] ?? t;
  return AGENT_TALK.has(name);
}

/** The bans a tool's name says it does (a send, a publish, a delete). */
export function toolBans(tool: string): Grant[] {
  if (agentTalk(tool)) return [];
  const w = toolWords(tool);
  // A draft or a reaction reaches no one by itself.
  if (w.includes("draft")) return [];
  const out: Grant[] = [];
  if (w.some((x) => TOOL_PEOPLE.has(x))) out.push("people");
  if (w.some((x) => TOOL_PUBLISH.has(x))) out.push("publish");
  if (w.some((x) => TOOL_DESTROY.has(x))) out.push("destroy");
  // A bot button, a poll vote or joining a chat acts in front of other people.
  if ((w.includes("inline") && w.includes("button")) || (w.includes("vote") && w.includes("poll")))
    out.push("people");
  if (w.includes("join") && w.some((x) => ["chat", "group", "channel", "link"].includes(x)))
    out.push("people");
  // A write to something people see: an event (invites), a message, a poll, a group.
  if (w.some((x) => TOOL_WRITE.has(x)) && w.some((x) => TOOL_REACH.has(x))) out.push("people");
  return uniq(out);
}

/** Hosts and names of message, mail and chat services. */
const MESSAGE_HOST =
  /api\.telegram\.org|hooks\.slack\.com|slack\.com\/api|discord(app)?\.com\/api|api\.resend\.com|api\.sendgrid\.com|api\.mailgun\.net|api\.postmarkapp\.com|api\.twilio\.com|graph\.facebook\.com|api\.whatsapp|gmail\.googleapis\.com|api\.brevo\.com|smtp[.:]|mandrillapp\.com|api\.mailjet\.com/i;
const SENDER_NAME =
  /(^|[_\-.])(send|sends|sender|mail|mailer|email|sms|notify|message|messages|tweet|post|telegram|whatsapp|slack)([_\-.]|$)/i;

/** The bans of every `backticked` command written in a free text (its words go to the model). */
export function textBans(text: string, cwd: string | null = null): Grant[] {
  return uniq([...text.matchAll(/`([^`\n]+)`/g)].flatMap((m) => commandBans(m[1] as string, cwd)));
}

/** A shell command a tool card carries (its presentation), or null. */
function toolCommand(details: string | null): string | null {
  if (!details) return null;
  try {
    const d = JSON.parse(details) as {
      command?: unknown;
      input?: { command?: unknown };
      presentation?: { detail?: unknown; title?: unknown };
    };
    for (const v of [d.command, d.input?.command, d.presentation?.detail, d.presentation?.title])
      if (typeof v === "string" && v.trim()) return v;
  } catch {
    return null;
  }
  return null;
}

/**
 * The shell command of a worker's approval card, from the card's record
 * (NeedsYou.approval), never from its text: a line of the command could look like a
 * label there (AGT-521). Null when there is none, or it was too long to keep whole.
 */
function cardCommand(card: ApprovalDetail): string | null {
  if (card.truncated) return null;
  if (card.subjectKind === "command") return card.command?.trim() ? card.command : null;
  return toolCommand(card.details ?? null);
}

/** AGT-559: the card's command only reads files, by its structure: no model has to judge it. */
export function cardReadOnly(card: ApprovalDetail | undefined): boolean {
  const command = card?.subjectKind === "command" ? cardCommand(card) : null;
  return command !== null && readOnly(command);
}

/**
 * The bans of a worker's approval card, read from its record. Null when the record is
 * missing or cut: the card then goes to the user. `work`: the task's own work folder
 * (AGT-559).
 */
export function cardBans(
  card: ApprovalDetail | undefined,
  work: string | null = null,
): Grant[] | null {
  if (!card || card.truncated) return null;
  const cwd = card.cwd ?? null;
  if (card.subjectKind === "command") {
    const command = cardCommand(card);
    return command === null ? null : commandBans(command, cwd, 0, work);
  }
  if (card.subjectKind !== "tool_use") return [];
  if (!card.tool) return null;
  const out = toolBans(card.tool);
  if (toolWords(card.tool).some((w) => TOOL_SHELL.has(w))) {
    const command = cardCommand(card);
    if (command === null) return null;
    out.push(...commandBans(command, cwd, 0, work));
  }
  return uniq(out);
}

/** A ban in words the user reads. */
export function banLabel(g: Grant): string {
  return g === "people"
    ? "a message to a person or a payment"
    : g === "publish"
      ? "a publication"
      : "deleting the user's data";
}
