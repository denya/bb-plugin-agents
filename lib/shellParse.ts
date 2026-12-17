// AGT-559 (D-134): a shell command as the parts the shell runs. The ban check
// (lib/bans.ts) reads every one of them: what is in ( ), $( ), backticks, a function,
// a case branch. A comment is dropped; a heredoc's text is kept apart, so its quotes
// never hide the lines after it. Nothing is run or expanded here. `odd` says that some
// part could not be read (a quote or a bracket that never ends).

/** One word without its quotes. `lit`: wholly in single quotes, so nothing expands in it. */
export interface Word {
  t: string;
  lit: boolean;
}

export interface Heredoc {
  body: string;
  /** `<<'EOF'`: the shell expands nothing in the body. */
  quoted: boolean;
  /** Where the body starts in the text that was parsed (not inside backticks). */
  at: number;
}

/** What stands between the operators `before` and `after`: one command, or a group of them. */
export interface Part {
  before: string;
  after: string;
  words: Word[];
  heredocs: Heredoc[];
  /** Files the command reads as its input (`< file`). */
  reads: string[];
  /** Files its output goes to (`> file`, `>> file`). */
  writes: Word[];
  /** Commands the shell runs to build the words: $( ), backticks, <( ). */
  inner: Part[][];
  group: { kind: "subshell" | "block" | "function"; parts: Part[] } | null;
}

export interface Parsed {
  parts: Part[];
  odd: boolean;
}

/** Stands for text only the shell knows (a substitution): no path check accepts it. */
const UNKNOWN = "$(_)";
/** After these words a command still starts. */
const OPENERS = /^(if|then|elif|else|while|until|do|!|time)$/;
const MAX_DEPTH = 12;

class Reader {
  private i = 0;
  odd = false;
  private waiting: { doc: Heredoc; end: string; dash: boolean }[] = [];
  constructor(
    private readonly s: string,
    /** False in a quoted heredoc's body: `$(` and backticks there are plain text. */
    private readonly subst: boolean,
    private readonly depth: number,
  ) {}

  all(): Part[] {
    const out = this.list(null);
    if (this.waiting.length) this.odd = true;
    return out;
  }

  private sub(text: string): Part[] {
    if (this.depth >= MAX_DEPTH) {
      this.odd = true;
      return [];
    }
    const r = new Reader(text, this.subst, this.depth + 1);
    const parts = r.all();
    if (r.odd) this.odd = true;
    return parts;
  }

  /** A nested list read in place up to its closing sign. */
  private nested(end: ")" | "}"): Part[] {
    if (this.level >= MAX_DEPTH * 4) {
      this.odd = true;
      this.i = this.s.length;
      return [];
    }
    this.level++;
    const parts = this.list(end);
    this.level--;
    return parts;
  }
  private level = 0;

  private list(end: ")" | "}" | null): Part[] {
    const s = this.s;
    const out: Part[] = [];
    let op = "";
    let part: Part | null = null;
    let word: { t: string; lit: boolean; any: boolean } | null = null;
    let cases = 0;
    // The word after a redirection is a file, not an argument.
    let target: "file" | "input" | "here" | null = null;
    let dash = false;

    const cur = (): Part => {
      if (!part) {
        part = {
          before: op,
          after: "",
          words: [],
          heredocs: [],
          reads: [],
          writes: [],
          inner: [],
          group: null,
        };
        op = "";
      }
      return part;
    };
    const add = (t: string, lit = false) => {
      if (!word) word = { t: "", lit, any: true };
      else if (!lit && word.lit) {
        word.lit = false;
        word.t = word.t.replace(/[$`]/g, "?");
      } else if (lit && !word.lit) t = t.replace(/[$`]/g, "?");
      word.t += t;
    };
    const atStart = () =>
      !word && (!part || (!part.group && part.words.every((w) => OPENERS.test(w.t))));
    const endWord = () => {
      if (!word) return;
      const w: Word = { t: word.t, lit: word.lit };
      word = null;
      if (target === "here") {
        const doc: Heredoc = { body: "", quoted: hereQuoted, at: -1 };
        cur().heredocs.push(doc);
        this.waiting.push({ doc, end: w.t, dash });
      } else if (target) {
        const p = cur();
        if (target === "input") p.reads.push(w.t);
        else p.writes.push(w);
      } else {
        const first = atStart();
        cur().words.push(w);
        if (first && w.t === "case") cases++;
        if (first && w.t === "esac" && cases) cases--;
      }
      target = null;
    };
    let hereQuoted = false;
    const endPart = () => {
      endWord();
      if (!part) return;
      out.push(part);
      part = null;
    };
    const operator = (o: string) => {
      endPart();
      op += o;
      const last = out.at(-1);
      if (last) last.after += o;
    };
    const inner = (parts: Part[]) => {
      cur().inner.push(parts);
    };
    const group = (kind: "subshell" | "block" | "function", close: ")" | "}") => {
      const p = cur();
      const parts = this.nested(close);
      if (p.group) p.inner.push(parts);
      else p.group = { kind, parts };
    };

    while (this.i < s.length) {
      const c = s[this.i] as string;
      const next = s[this.i + 1] ?? "";
      if (c === "\\") {
        this.i += 2;
        if (next === "\n") continue;
        // What was escaped can no longer be read as syntax.
        add(next === "" ? "" : /[$`'"\s]/.test(next) ? "?" : next);
        continue;
      }
      if (c === "'") {
        const to = s.indexOf("'", this.i + 1);
        if (to < 0) this.odd = true;
        if (target === "here") hereQuoted = true;
        add(s.slice(this.i + 1, to < 0 ? s.length : to), true);
        this.i = to < 0 ? s.length : to + 1;
        continue;
      }
      if (c === "$" && next === "'") {
        // ANSI-C quoting: a backslash hides letters, so such a word is not known.
        let j = this.i + 2;
        let hidden = false;
        while (j < s.length && s[j] !== "'") {
          if (s[j] === "\\") {
            hidden = true;
            j++;
          }
          j++;
        }
        if (j >= s.length) this.odd = true;
        add(hidden ? UNKNOWN : s.slice(this.i + 2, j).replace(/[$`]/g, "?"));
        this.i = j + 1;
        continue;
      }
      if (c === '"') {
        if (target === "here") hereQuoted = true;
        this.i++;
        add("");
        this.quoted(add, inner);
        continue;
      }
      if (this.substitution(add, inner)) continue;
      if (/[ \t\r]/.test(c)) {
        endWord();
        this.i++;
        continue;
      }
      if (c === "#" && !word) {
        const to = s.indexOf("\n", this.i);
        this.i = to < 0 ? s.length : to;
        continue;
      }
      if (c === "\n") {
        operator("\n");
        this.i++;
        this.heredocs();
        continue;
      }
      if (c === "<" || c === ">") {
        // A process substitution runs its commands.
        if (next === "(" && !(c === "<" && s[this.i - 1] === "<")) {
          this.i += 2;
          inner(this.nested(")"));
          add(UNKNOWN);
          continue;
        }
        if (word && /^\d+$/.test((word as { t: string }).t)) word = null;
        endWord();
        cur();
        if (c === "<" && next === "<" && s[this.i + 2] !== "<") {
          this.i += 2;
          dash = s[this.i] === "-";
          if (dash) this.i++;
          hereQuoted = false;
          target = "here";
          continue;
        }
        if (c === "<" && next === "<") {
          // <<< text: the input itself, one word.
          this.i += 3;
          while (/[ \t]/.test(s[this.i] ?? "")) this.i++;
          const at = this.i;
          this.skipWord();
          cur().heredocs.push({ body: plainText(s.slice(at, this.i)), quoted: false, at: -1 });
          continue;
        }
        this.i++;
        target = c === "<" && /[^<>&]/.test(next) ? "input" : "file";
        while (/[<>&|]/.test(s[this.i] ?? "")) this.i++;
        continue;
      }
      if (c === "&" && next === ">") {
        endWord();
        cur();
        this.i += 2;
        if (s[this.i] === ">") this.i++;
        target = "file";
        continue;
      }
      if (c === ";" || c === "&" || c === "|") {
        operator(c);
        this.i++;
        continue;
      }
      if (c === "(") {
        this.i++;
        if (s[this.i] === "(" && atStart() && this.arithmetic(inner)) {
          add("true");
          endWord();
          continue;
        }
        const w = word as { t: string } | null;
        const name = part as Part | null;
        // name() { … } and name () { … }
        if (
          /^\s*\)/.test(s.slice(this.i, this.i + 20)) &&
          ((w && !/[=$]/.test(w.t)) || (!w && name?.words.length))
        ) {
          this.i = s.indexOf(")", this.i) + 1;
          endWord();
          this.body(group);
          continue;
        }
        if (!w && atStart()) {
          group("subshell", ")");
          continue;
        }
        // An array or a [[ ]] pattern is data; a glob qualifier may run what is in it.
        const data = (w && /=$/.test(w.t)) || name?.words.some((x) => x.t === "[[");
        const parts = this.nested(")");
        if (data) for (const p of parts) p.inner.forEach(inner);
        else inner(parts);
        add(UNKNOWN);
        continue;
      }
      if (c === ")") {
        this.i++;
        // The end of a case pattern, or of this list.
        if (cases || end !== ")") {
          if (!cases) this.odd = true;
          operator("\n");
          continue;
        }
        endPart();
        return out;
      }
      if (c === "{" && atStart() && /[\s]/.test(next)) {
        this.i++;
        group("block", "}");
        continue;
      }
      if (c === "}" && end === "}" && atStart()) {
        this.i++;
        endPart();
        return out;
      }
      add(c);
      this.i++;
      // function name { … }
      if (/[\s{(]/.test(s[this.i] ?? "") && word) {
        const p = part as Part | null;
        if (p?.words.length === 1 && p.words[0]?.t === "function") {
          endWord();
          const paren = /^\s*\(\s*\)/.exec(s.slice(this.i));
          if (paren) this.i += paren[0].length;
          this.body(group);
        }
      }
    }
    endPart();
    if (end) this.odd = true;
    return out;
  }

  /** A function's body: the group after its name. */
  private body(group: (kind: "function", close: ")" | "}") => void) {
    const open = /^\s*([{(])/.exec(this.s.slice(this.i));
    if (!open) {
      this.odd = true;
      return;
    }
    this.i += open[0].length;
    group("function", open[1] === "{" ? "}" : ")");
  }

  /** The rest of a "…" string; the opening quote is behind. */
  private quoted(add: (t: string) => void, inner: (p: Part[]) => void) {
    const s = this.s;
    while (this.i < s.length) {
      const c = s[this.i] as string;
      if (c === '"') {
        this.i++;
        return;
      }
      if (c === "\\") {
        const n = s[this.i + 1] ?? "";
        this.i += 2;
        add(n === "\n" ? "" : /["\\]/.test(n) ? n : /[$`]/.test(n) ? "?" : `\\${n}`);
        continue;
      }
      if (this.substitution(add, inner)) continue;
      add(c);
      this.i++;
    }
    this.odd = true;
  }

  /** `$( )`, `$(( ))` or backticks at the cursor: its commands go to `inner`. */
  private substitution(add: (t: string) => void, inner: (p: Part[]) => void): boolean {
    const s = this.s;
    if (!this.subst) return false;
    if (s.startsWith("$((", this.i)) {
      const at = this.i;
      this.i += 2;
      if (this.arithmetic(inner)) {
        add(UNKNOWN);
        return true;
      }
      this.i = at;
    }
    if (s.startsWith("$(", this.i)) {
      this.i += 2;
      inner(this.nested(")"));
      add(UNKNOWN);
      return true;
    }
    if (s[this.i] !== "`") return false;
    let j = this.i + 1;
    let text = "";
    while (j < s.length && s[j] !== "`") {
      if (s[j] === "\\" && /[\\`$]/.test(s[j + 1] ?? "")) j++;
      text += s[j] ?? "";
      j++;
    }
    if (j >= s.length) this.odd = true;
    this.i = j + 1;
    inner(this.sub(text));
    add(UNKNOWN);
    return true;
  }

  /** `(( … ))` with the cursor on its second bracket; false when it is not plain arithmetic. */
  private arithmetic(inner: (p: Part[]) => void): boolean {
    let deep = 1;
    let j = this.i + 1;
    for (; j < this.s.length && deep; j++) {
      const c = this.s[j];
      if (c === "(") deep++;
      else if (c === ")") deep--;
      else if (/[;\n'"`]/.test(c as string)) return false;
    }
    if (deep || this.s[j] !== ")") return false;
    const text = this.s.slice(this.i + 1, j - 1);
    if (text.includes("$(")) inner(this.sub(`: "${text}"`));
    this.i = j + 1;
    return true;
  }

  private skipWord() {
    const s = this.s;
    while (this.i < s.length && !/[\s;&|<>()]/.test(s[this.i] as string)) {
      const c = s[this.i] as string;
      if (c === "\\") this.i++;
      else if (c === "'" || c === '"') {
        this.i++;
        while (this.i < s.length && s[this.i] !== c) {
          if (c === '"' && s[this.i] === "\\") this.i++;
          this.i++;
        }
        if (this.i >= s.length) this.odd = true;
      }
      this.i++;
    }
  }

  /** The bodies that start on this line, in order. */
  private heredocs() {
    const s = this.s;
    for (const w of this.waiting.splice(0)) {
      w.doc.at = this.i;
      const lines: string[] = [];
      let found = false;
      while (this.i < s.length) {
        const to = s.indexOf("\n", this.i);
        const line = s.slice(this.i, to < 0 ? s.length : to);
        this.i = to < 0 ? s.length : to + 1;
        if ((w.dash ? line.replace(/^\t+/, "") : line) === w.end) {
          found = true;
          break;
        }
        lines.push(line);
      }
      if (!found) this.odd = true;
      w.doc.body = lines.join("\n");
    }
  }
}

/** A word's text without its outer quotes and the backslashes that only escape. */
const plainText = (raw: string): string =>
  /^'.*'$/s.test(raw)
    ? raw.slice(1, -1)
    : raw.replace(/^"(.*)"$/s, "$1").replace(/\\(["\\$`])/g, "$1");

export function parseShell(command: string, opts: { subst?: boolean } = {}): Parsed {
  const r = new Reader(command, opts.subst ?? true, 0);
  return { parts: r.all(), odd: r.odd };
}

/** The commands an unquoted heredoc's text runs: its $( ) and backticks, nothing else. */
export function substitutions(text: string): Parsed {
  const r = parseShell(`: "${text.replace(/(\\.)|"/gs, (_, e?: string) => e ?? "'")}"`);
  return { parts: r.parts, odd: r.odd };
}
