// AGT-559 (D-137): the folders a command may be in. `cd X && rm -rf y` deletes in X only
// when the `cd` worked; after `;`, `||` or a background `&` the command may still be where
// it was. Every folder it can be in is kept, and a delete is the work's own only when it
// is in all of them. What cannot be followed is an unknown folder, which nothing accepts.

import type { Part } from "./shellParse.ts";

/** One folder: its path (null: unknown) and whether it is the work's own. */
export interface Dir {
  cwd: string | null;
  own: boolean;
}
/** `now`: where the command may be. `missed`: where it is if the `&&` chain did not get through. */
export interface Folder {
  now: Dir[];
  missed: Dir[];
}

export const UNKNOWN_DIR: Dir = { cwd: null, own: false };

/** Runs the next command whatever happened before (`;`, a new line), or only on success (`&&`). */
export const inOrder = (op: string) => /^[;\n]*$/.test(op);
export const onSuccess = (op: string) => /^&&\n*$/.test(op);
const onFailure = (op: string) => /^\|\|\n*$/.test(op);
export const isPipe = (op: string) => /^\|&?\n*$/.test(op);
const KEYWORD =
  /^(if|then|elif|else|fi|while|until|for|select|case|esac|do|done|function|\[\[|!|time)$/;

/** More folders than this are not followed. */
const MAX_DIRS = 6;
export function anyOf(...lists: Dir[][]): Dir[] {
  const all = new Map(lists.flat().map((d) => [`${d.own}${d.cwd}`, d]));
  return all.size > MAX_DIRS ? [UNKNOWN_DIR] : [...all.values()];
}

/** Every folder command goes through here; the reader asks it before and after each part. */
export class Moves {
  /** No `if`, loop or `case` so far in this list: each command in it surely had its turn. */
  private flat = true;

  /** Before a part runs: a broken `&&` chain leaves the folders it may not have left. */
  before(part: Part, at: Folder): Folder {
    const first = part.words[0]?.t ?? "";
    let out = at;
    if (part.before && !onSuccess(part.before) && !isPipe(part.before)) {
      // `cd X || exit`: what follows runs only when the chain got through.
      const stays = onFailure(part.before) && this.flat && inOrder(part.after) && exits(part);
      out = { now: stays ? at.now : anyOf(at.now, at.missed), missed: [] };
    }
    if (KEYWORD.test(first)) this.flat = false;
    return out;
  }

  /** After `cd` was asked to go to `to` (one folder for each of `at.now`). */
  moved(part: Part, at: Folder, to: Dir[]): Folder {
    const [a = "", b = ""] = part.words.map((w) => w.t);
    const plain = /^(cd|pushd|popd)$/.test(/^(do|then|else|command|builtin)$/.test(a) ? b : a);
    const runs = inOrder(part.before) || onSuccess(part.before);
    const here = inOrder(part.after) || onSuccess(part.after) || onFailure(part.after);
    // In a pipe, in the background, after `||` or `!`, it may not have moved this shell.
    if (!plain || !runs || !here) return { now: anyOf(at.now, to), missed: at.missed };
    return { now: anyOf(to), missed: anyOf(at.missed, at.now) };
  }
}

/** `exit`, or a `{ …; exit 1; }` that always ends with it. */
function exits(part: Part): boolean {
  if (part.group) {
    const last = part.group.parts.at(-1);
    return (
      part.group.kind === "block" &&
      !!last &&
      inOrder(last.before) &&
      inOrder(last.after) &&
      !last.group &&
      part.group.parts.every((p) => !KEYWORD.test(p.words[0]?.t ?? "")) &&
      exits(last)
    );
  }
  return part.words[0]?.t === "exit";
}

const ROOT_NAMES = ["TMPDIR", "BB_THREAD_STORAGE"] as const;
/** Folders the thread is given by name; each is one only while the command never sets it. */
export const ROOTS: ReadonlySet<string> = new Set(ROOT_NAMES);
const ROOT = new RegExp(`^\\$(?:\\{(${ROOT_NAMES.join("|")})\\}|(${ROOT_NAMES.join("|")})(?!\\w))`);

/** `$TMPDIR` or `$BB_THREAD_STORAGE` at the start of a path, and what follows it. */
export function rooted(p: string): { name: string; rest: string } | null {
  const m = ROOT.exec(p);
  return m ? { name: (m[1] ?? m[2]) as string, rest: p.slice(m[0].length) } : null;
}

/** `{a,.}.` or `.{.,a}`: braces that can spell the folder above, or that hold a slash. */
export function bracesUp(part: string): boolean {
  if (!/[{}]/.test(part)) return false;
  const inside = [...part.matchAll(/\{([^{}]*)\}/g)].flatMap((m) => (m[1] as string).split(","));
  const left = part.replace(/\{[^{}]*\}/g, "");
  return /[{}]/.test(left) || (/^\.*$/.test(left) && inside.some((x) => /^\.*$/.test(x)));
}

/**
 * Something inside a given folder, never the folder itself: no `..`, no name only the
 * shell knows. The thread's storage holds its results, so there a name must be written.
 */
export function inRoot(name: string, rest: string): boolean {
  const parts = rest.split("/").filter((x) => x && x !== ".");
  if (!rest.startsWith("/") || !parts.length) return false;
  if (/[$`]/.test(rest) || parts.some((x) => x === ".." || /^\.[*?[]/.test(x))) return false;
  return name === "TMPDIR" || /\w/.test((parts[0] as string).replace(/\[[^\]]*\]|[{}*?]/g, ""));
}

/**
 * Names of the links this command makes itself; null when one is made and its name is not
 * known. A link made earlier is not visible here.
 */
export function linksIn(
  command: string,
  values: (name: string) => string[] | null,
): ReadonlySet<string> | null {
  const names = new Set<string>();
  if (/\bsymlink(Sync|_to)?\s*\(/.test(command)) return null;
  for (const m of command.matchAll(/(?:^|[^\w.-])ln\s+([^;&|\n)]*)/g)) {
    const words = (m[1] as string).split(/\s+/).map((w) => w.replace(/["'\\]/g, ""));
    if (!words.some((w) => /^(-[a-zA-Z]*s|--symbolic)/.test(w))) continue;
    for (const w of words.filter((x) => x && !x.startsWith("-"))) {
      const end = (p: string) => p.replace(/(\/|\/\.)+$/, "").replace(/^.*\//, "");
      const v = /^\$\{?(\w+)\}?$/.exec(end(w))?.[1];
      const made = v ? values(v)?.map(end) : [end(w)];
      if (!made?.every((x) => /^[\w@%+:,=.-]+$/.test(x))) return null;
      for (const x of made) names.add(x);
    }
  }
  return names;
}

/** The path goes through one of the links (a link itself may go: what it points to stays). */
export function throughLink(path: string, links: ReadonlySet<string> | null): boolean {
  if (!links) return true;
  if (!links.size) return false;
  const parts = path.split("/").filter(Boolean);
  const through = path.endsWith("/") ? parts : parts.slice(0, -1);
  return through.some((x) => links.has(x) || /[*?[{]/.test(x));
}
