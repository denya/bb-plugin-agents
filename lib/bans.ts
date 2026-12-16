// AGT-270 (owner 10.12, PRINCIPLES proposal #20): a technical step never waits for a
// model's approval. Only the three bans need the user's own yes: a message to a person
// (payments and orders included), private data in a public place, and deleting the
// user's data. SPEC v4 (D-092): this module reads commands and tool names by their
// structure (a shell command on an approval card, a `backticked` command in any text);
// free text is read by one narrow model call (lib/banCheck.ts), never by word lists
// here. When in doubt about a delete, or when a card cannot be read, it says ban.

import type { Grant } from "./grants.ts";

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

/** `p` is the work's own folder or inside it (AGT-559); a `..` anywhere says no. */
const inWork = (p: string, work: string | null): boolean =>
  !!work &&
  work.startsWith("/") &&
  !p.split("/").includes("..") &&
  // `{..,x}` and `.*` can stand for the folder above.
  !/[{}]|\/\.[*?[]/.test(p) &&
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
  if (/^\$\{?TMPDIR\}?\//.test(p)) return !p.split("/").includes("..");
  if (/[$`~]/.test(p) || p.split("/").includes("..")) return false;
  if (!p.startsWith("/")) {
    // The whole folder itself (`.`, `*`) is never provably the work's.
    if (/^(\.\/?)?\*?$/.test(p)) return false;
    return cwdOwn || OWN_NAME.test(p) || CODE_FILE.test(p) || /(^|\/)worktrees\/[^/]+/.test(p);
  }
  if (inWork(p, work)) return true;
  if (isTemp(p) || /\/(worktrees|thread-storage)\/[^/]+\/./.test(p)) return true;
  const home = cwd?.replace(/\/+$/, "");
  if (!home || home.length <= 1 || !p.startsWith(`${home}/`)) return false;
  return cwdOwn || OWN_NAME.test(p.slice(home.length + 1));
}

/** A simple command and the operators around it ("" at the ends). */
interface Segment {
  text: string;
  before: string;
  after: string;
}

/** Splits a shell command into simple commands (; && || | & newline), outside quotes. */
function segments(cmd: string): Segment[] {
  const out: Segment[] = [];
  let cur = "";
  let op = "";
  let q: string | null = null;
  const flush = () => {
    if (!cur.trim()) return;
    const last = out.at(-1);
    if (last) last.after = op;
    out.push({ text: cur.trim(), before: op, after: "" });
    op = "";
  };
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i] as string;
    if (q) {
      if (c === "\\" && q === '"') {
        cur += c + (cmd[i + 1] ?? "");
        i++;
        continue;
      }
      if (c === q) q = null;
      cur += c;
      continue;
    }
    if (c === '"' || c === "'") {
      q = c;
      cur += c;
      continue;
    }
    if (c === ";" || c === "\n" || c === "|" || c === "&") {
      flush();
      cur = "";
      op += c;
      continue;
    }
    cur += c;
  }
  flush();
  const last = out.at(-1);
  if (last && !cur.trim()) last.after = op;
  return out;
}

/** Runs the next command whatever happened before (`;`, a new line), or only on success (`&&`). */
const inOrder = (op: string) => /^[;\n]*$/.test(op);
const onSuccess = (op: string) => /^&&\n*$/.test(op);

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
  private readonly tmp: boolean;
  constructor(private readonly command: string) {
    this.plain = !/\b(eval|source)\b|(^|[;&|\s])\.\s/.test(command);
    this.tmp = this.writes("TMPDIR") === 0;
  }
  /** How often a name stands bare (not read as $NAME or ${NAME). */
  private writes(name: string): number {
    return [...this.command.matchAll(new RegExp(`(?<![\\w$])(?<!\\$\\{)${name}(?!\\w)`, "g"))]
      .length;
  }
  /** Reads one segment in order; true when it only sets variables. */
  step(seg: Segment, toks: string[], cwd: string | null): boolean {
    if (!onSuccess(seg.before)) {
      for (const [k, v] of this.vars) if (v.chained) this.vars.delete(k);
    }
    if (
      /<<|(^|\s)#|\\$|^[({]|\(\)/.test(seg.text) ||
      /^(if|then|elif|else|fi|while|until|for|select|case|do|done|function|\{|\[\[)$/.test(
        toks[0] ?? "",
      )
    )
      this.plain = false;
    const sets = toks.map((t) => /^([A-Za-z_]\w*)=(.*)$/s.exec(t));
    if (!sets.length || sets.some((m) => !m)) return false;
    const runs =
      (inOrder(seg.before) || onSuccess(seg.before)) &&
      (inOrder(seg.after) || onSuccess(seg.after));
    for (const m of sets) {
      const name = m?.[1] as string;
      const raw = m?.[2] as string;
      this.vars.delete(name);
      if (!this.plain || !runs || this.writes(name) !== 1) continue;
      if (raw.startsWith("'") && raw.includes("$")) continue;
      const value = this.expand(unquote(raw), cwd);
      if (
        /^(\$TMPDIR)?\/[\w@%+:,=./-]*[\w@%+:,=-]$/.test(value) &&
        !value.split("/").includes("..") &&
        (this.tmp || !value.startsWith("$"))
      )
        this.vars.set(name, { value, chained: onSuccess(seg.before) });
    }
    return true;
  }
  /** Puts known values in; what is unknown stays a `$`, which no path check accepts. */
  expand(tok: string, cwd: string | null): string {
    if (tok.startsWith("'")) return tok;
    return tok.replace(/\$(?:\{(\w+)\}|(\w+))/g, (all, a?: string, b?: string) => {
      const name = a ?? b ?? "";
      if (name === "TMPDIR") return this.tmp ? "$TMPDIR" : "$(TMPDIR)";
      if (name === "PWD") return cwd && this.writes("PWD") === 0 ? cwd.replace(/\/+$/, "") : all;
      return this.vars.get(name)?.value ?? all;
    });
  }
}

const tokens = (seg: string) => seg.match(/"(?:\\.|[^"\\])*"|'[^']*'|\S+/g) ?? [];

/** Leading `sudo`, `env`, `VAR=x`, `command`, `nohup`, `time` and `then`, `do` say nothing about the act. */
function head(toks: string[]): string[] {
  let i = 0;
  while (
    i < toks.length &&
    (/^(sudo|env|command|nohup|time|exec|builtin|if|then|elif|else|while|until|do|!|\{)$/.test(
      toks[i] as string,
    ) ||
      /^[A-Za-z_][A-Za-z0-9_]*=/.test(toks[i] as string))
  )
    i++;
  return toks.slice(i);
}

const base = (t: string | undefined) => unquote(t ?? "").replace(/^.*\//, "");
const args = (toks: string[]) => toks.slice(1).filter((t) => !t.startsWith("-"));
const DELETER = /^(rm|rmdir|shred|unlink|trash|srm)$/;

/** Commands that only read local files or print: they send, publish and delete nothing. */
const READER =
  /^(cd|ls|cat|head|tail|wc|cmp|diff|grep|rg|stat|file|du|cut|tr|uniq|jq|shasum|basename|dirname|realpath|readlink|pwd|echo|printf|true|test|\[|done|fi)$/;

/**
 * AGT-559: every part of the command is a known reader, so a name in it («cmp
 * scripts/telegram-probe.py») is only a file that is read, never a script that sends.
 * Fails closed: a substitution, a heredoc, a write to a file, a variable set or run as a
 * command, or any command not listed here leaves the command to the checks below.
 */
function readOnly(command: string): boolean {
  // Quoted text aside: what could hide or run another command is never a plain read.
  const bare = command.replace(/"(?:\\.|[^"\\])*"|'[^']*'/g, "Q");
  if (/["'\\()]|\$Q|<<|(^|\s)#/.test(bare) || /`|\$\(|\$\{\w*[^\w}]/.test(command)) return false;
  const text = command.replace(
    /\s?[012]?>&[12](?=[\s;|&]|$)|\s[012&]?>\s?\/dev\/null(?=[\s;|&]|$)/g,
    " ",
  );
  return segments(text).every(({ text: seg }) => {
    const toks = tokens(seg);
    while (/^(do|then|else)$/.test(toks[0] ?? "")) toks.shift();
    const [cmd, ...rest] = toks;
    if (!cmd) return true;
    const plain = seg.replace(/"(?:\\.|[^"\\])*"|'[^']*'/g, "");
    if (plain.includes(">") || rest.some((t) => /^--(pre|hostname-bin|output)/.test(unquote(t))))
      return false;
    if (cmd === "for") return /^\w+$/.test(rest[0] ?? "") && rest[1] === "in";
    if (cmd === "launchctl") return /^(print|list)$/.test(rest[0] ?? "");
    if (cmd === "sed")
      return (
        rest[0] === "-n" &&
        /^['"]?[\d,$]+p['"]?$/.test(rest[1] ?? "") &&
        !rest.slice(2).some((t) => unquote(t).startsWith("-"))
      );
    if (cmd === "sqlite3")
      return (
        rest[0] === "-readonly" &&
        !rest.slice(1).some((t) => unquote(t).startsWith("-")) &&
        !/(^|["'\s])\.[a-z]|load_extension|writefile|edit\s*\(/i.test(seg)
      );
    return READER.test(cmd);
  });
}

/** The bans one shell command names, read from its structure. */
export function commandBans(
  command: string,
  cwd: string | null,
  depth = 0,
  work: string | null = null,
): Grant[] {
  if (readOnly(command)) return [];
  const out: Grant[] = [];
  // SQL that removes a table's data, wherever it is written.
  if (
    /\b(drop\s+(table|database|schema)|truncate\s+(table\s+)?[\w"`]+|delete\s+from\s+[\w"`]+)/i.test(
      command,
    )
  )
    out.push("destroy");
  // A mail or chat service named anywhere (python3 -c, node -e, a URL in a script).
  if (MESSAGE_HOST.test(command)) out.push("people");
  // A nested shell too deep to follow is not read as harmless.
  if (depth > 3) return uniq([...out, "destroy"]);
  let cur = cwd;
  const ownDir = (p: string | null) => ownFolder(p) || (!!p && inWork(p.replace(/\/+$/, ""), work));
  let curOwn = ownDir(cwd);
  const own = (t: string) => ownPath(t, cur, curOwn, work);
  const vars = new ShellVars(command);
  for (const part of segments(command)) {
    const seg = part.text;
    const all = tokens(seg);
    if (vars.step(part, all, cur)) continue;
    const toks = head(all).map((t) => vars.expand(t, cur));
    const cmd = base(toks[0]);
    const flags = toks.filter((t) => t.startsWith("-"));
    // `cd` moves where relative paths point.
    if (cmd === "cd" || cmd === "pushd") {
      const to = unquote(args(toks)[0] ?? "~");
      if (to.startsWith("/") && !/[$`~]/.test(to) && !to.split("/").includes("..")) {
        cur = to;
        curOwn = ownDir(to);
      } else if (!/^[$`~]/.test(to) && !to.split("/").includes("..") && cur) {
        cur = `${cur.replace(/\/+$/, "")}/${to}`;
      } else {
        cur = null;
        curOwn = false;
      }
      continue;
    }
    // A command inside a shell string: read it the same way.
    if (/^(bash|sh|zsh|dash|ksh|fish)$/.test(cmd)) {
      const c = toks.findIndex((t) => /^-[a-z]*c[a-z]*$/.test(t));
      const inner = c > 0 ? toks[c + 1] : undefined;
      if (inner) out.push(...commandBans(unquote(inner), cur, depth + 1, work));
      continue;
    }
    if (cmd === "eval") {
      out.push(...commandBans(toks.slice(1).map(unquote).join(" "), cur, depth + 1, work));
      continue;
    }
    // xargs rm / parallel rm: the targets are not on the line.
    if ((cmd === "xargs" || cmd === "parallel") && toks.slice(1).some((t) => DELETER.test(base(t))))
      out.push("destroy");
    if (DELETER.test(cmd)) {
      const targets = args(toks);
      if (!targets.length || targets.some((t) => !own(t))) out.push("destroy");
    }
    if (cmd === "find") {
      const exec = toks.findIndex((t) => t === "-exec" || t === "-execdir" || t === "-ok");
      const deletes =
        toks.includes("-delete") || (exec > 0 && DELETER.test(base(toks[exec + 1] ?? "")));
      if (deletes) {
        const end = toks.findIndex((t, i) => i > 0 && (t.startsWith("-") || t === "("));
        const roots = toks.slice(1, end < 0 ? toks.length : end);
        // `find .` walks the current folder: only the work's own.
        const inside = (r: string) => (r === "." || r === "./" ? curOwn : own(r));
        if (!roots.length || roots.some((r) => !inside(r))) out.push("destroy");
      }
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
      const where = c > 0 ? unquote(toks[c + 1] ?? "") : null;
      const sub = toks.slice(1).find((t, i, a) => !t.startsWith("-") && a[i - 1] !== "-C");
      // Untracked files in someone else's folder may be the user's only copy.
      const ownRepo = where ? ownDir(where) : curOwn;
      if (sub === "clean" && !ownRepo) out.push("destroy");
      // Uncommitted edits in someone else's checkout are lost for good.
      const rest = toks.slice(toks.indexOf(sub ?? "") + 1).map(unquote);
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
    if (/^(mail|mailx|sendmail|msmtp|mutt)$/.test(cmd)) out.push("people");
    // Security's review of c851a1c8 (high 3): a send over HTTP or by a script.
    if (/^(curl|wget|http|https|xh|httpie)$/.test(cmd)) {
      const line = toks.map(unquote).join(" ");
      const url = toks.map(unquote).find((t) => /^https?:\/\//.test(t)) ?? "";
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
    const named = [
      cmd,
      ...args(toks)
        .slice(0, 3)
        .filter((t) => /[._/-]/.test(unquote(t)))
        .map(base),
    ];
    if (named.some((n) => SENDER_NAME.test(n))) out.push("people");
    // Cloud storage: a delete, or a public copy.
    const line = toks.map(unquote).join(" ");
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
      if (a.length >= 2 && a.slice(0, -1).some((x) => !own(x)) && isTemp(unquote(a.at(-1) ?? "")))
        out.push("destroy");
    }
    if (cmd === "gws" && /\b(send|reply|forward)\b/.test(seg)) out.push("people");
    if (
      cmd === "gws" &&
      /\bcalendar\b/.test(seg) &&
      /\b(insert|create|update|patch|move|quickAdd)\b/.test(seg)
    )
      out.push("people");
  }
  return uniq(out);
}

/**
 * AGT-559: the only thing between this delete and the work's own files is an unknown
 * current folder: with a folder of its own it names no ban. Never a `~`, `..`, a whole
 * folder or a full path elsewhere: those stay the user's.
 */
export function needsFullPath(command: string, cwd: string | null, work: string | null): boolean {
  return (
    !cwd &&
    commandBans(command, null, 0, work).includes("destroy") &&
    commandBans(command, "/tmp/agents-unknown-folder", 0, work).length === 0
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

const MARKERS = ["\nFull command: ", "\nIn: ", "\nDetails: ", "\nReason given: "];
/** The value of a cardDetail line: from its marker to the next marker (it may span lines). */
function field(text: string, marker: string): string | null {
  const at = text.indexOf(marker);
  if (at < 0) return null;
  const from = at + marker.length;
  const ends = MARKERS.map((m) => text.indexOf(m, from)).filter((i) => i >= 0);
  return text.slice(from, ends.length ? Math.min(...ends) : text.length);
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

/** The whole command of an «approval: run …» card, also across lines; null when unread. */
function runCommand(cardText: string): string | null {
  // AGT-519: the summary line's code span may use more backticks; the raw
  // command is always on «Full command:». Older records: one backtick pair.
  const full = field(`\n${cardText}`, "\nFull command: ");
  if (full !== null) return full;
  if (!cardText.startsWith("approval: run `")) return null;
  const body = cardText.slice("approval: run `".length);
  const stop = MARKERS.map((m) => body.indexOf(m)).filter((i) => i >= 0);
  const shown = body.slice(0, stop.length ? Math.min(...stop) : body.length);
  return shown.endsWith("`") ? shown.slice(0, -1) : null;
}

/** AGT-559: the card's command only reads files, by its structure: no model has to judge it. */
export function cardReadOnly(cardText: string): boolean {
  const command = cardText.startsWith("approval: run ") ? runCommand(cardText) : null;
  return command !== null && readOnly(command);
}

/**
 * A worker's approval card, as the plugin stores it (runtime.ts cardDetail): the
 * command or tool, its folder, the provider's reason. Null when it cannot be read:
 * the card then goes to the user. `work`: the task's own work folder (AGT-559).
 */
export function cardBans(cardText: string, work: string | null = null): Grant[] | null {
  const t = `\n${cardText}`;
  const cwd = field(t, "\nIn: ")?.trim() || null;
  const out: Grant[] = [];
  if (cardText.startsWith("approval: run ")) {
    const command = runCommand(cardText);
    if (command === null) return null;
    out.push(...commandBans(command, cwd, 0, work));
    return uniq(out);
  }
  const tool = /^approval: use ([^\n]+)/.exec(cardText)?.[1]?.trim();
  if (tool) {
    out.push(...toolBans(tool));
    if (toolWords(tool).some((w) => TOOL_SHELL.has(w))) {
      const command = toolCommand(field(t, "\nDetails: ")?.trim() ?? null);
      if (command === null) return null;
      out.push(...commandBans(command, cwd, 0, work));
    }
    return uniq(out);
  }
  if (/^approval: (change files|a plan|permissions)\b/.test(cardText)) return uniq(out);
  return null;
}

/** A ban in words the user reads. */
export function banLabel(g: Grant): string {
  return g === "people"
    ? "a message to a person or a payment"
    : g === "publish"
      ? "a publication"
      : "deleting the user's data";
}
