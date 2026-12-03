// AGT-334 (D-028; replaces AGT-324's cleanup): the plugin installs nothing into a
// provider's global configuration. Versions 0.5.13–0.5.18 (and the owner's install
// script before them) put a Claude Code PreToolUse hook into ~/.claude/settings.json.
// Once per install the plugin takes out that settings entry, and only it:
//   - a hook object is the plugin's only if its command equals, byte for byte, a string
//     an installer wrote (LEGACY_FORMS); nothing else is matched;
//   - no file or directory is ever deleted; leftover files are inert without the entry
//     and are reported (doctor) for the user to remove;
//   - the settings file is edited in place (no temp file, no rename): a link stays a
//     link, and inode, mode, owner, xattrs and hard links stay; a dangling link, a loop,
//     a non-regular file, a file over 1 MB or bad JSON is skipped and never opened for writing;
//   - the original bytes are kept in the plugin's own data folder, the file is checked
//     again just before the write, re-read after it, and restored on any mismatch;
//   - a marker in the plugin's data folder makes it a one-shot: with it, ~/.claude is not
//     even read. `doctor --fix` runs it again on the user's request.
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

const script = (home: string) => join(home, ".claude", "hooks", "protect-plugin.sh");

/** Every command string an installer wrote, with the versions that wrote it. */
export const LEGACY_FORMS: ReadonlyArray<{ versions: string; command: (home: string) => string }> =
  [
    {
      // scripts/install-protect-plugin.sh, v0.3.2 up to the self-guard (810be162).
      versions: "install script 0.3.2–0.5.9",
      command: (home) => script(home),
    },
    {
      // scripts/install-protect-plugin.sh from 810be162 (v0.5.10); hookCommand() in
      // scripts/protect-plugin.ts at v0.5.13, 0.5.14, 0.5.15, 23db1495 (0.5.16), 0.5.17, 0.5.18.
      versions: "install script 0.5.10–0.5.12, plugin 0.5.13–0.5.18",
      command: (home) => `[ ! -x "${script(home)}" ] || exec "${script(home)}"`,
    },
  ];

const MAX_BYTES = 1024 * 1024;
export const MARKER = "hook-cleanup.json";
export const ORIGINAL = "hook-cleanup-original.json";

export interface Leftover {
  path: string;
  type: "file" | "dir" | "link" | "other";
  note: string;
}

/** The old hook's files: reported, never removed by the plugin. */
export function leftoverFiles(home: string): Leftover[] {
  const claude = join(home, ".claude");
  const list: Array<[string, string]> = [
    [join(claude, "hooks", "protect-plugin.sh"), "the old hook (inert without its settings entry)"],
    [join(claude, "hooks", "protect-plugin.ts"), "the old hook (inert without its settings entry)"],
    [join(claude, "hooks", "protect-plugin.conf"), "the old hook's settings"],
    [
      join(claude, "settings.json.bak-protect-plugin"),
      "your settings before 0.5.13; keep or remove yourself",
    ],
    [join(home, ".bb", "protect-plugin-who"), "the old hook's cache; nothing reads it"],
  ];
  const out: Leftover[] = [];
  for (const [path, note] of list) {
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(path);
    } catch {
      continue;
    }
    const type = st.isSymbolicLink()
      ? "link"
      : st.isDirectory()
        ? "dir"
        : st.isFile()
          ? "file"
          : "other";
    out.push({ path, type, note });
  }
  return out;
}

/** The manual command for one leftover (the plugin never runs it). */
export const removeCommand = (l: Leftover) =>
  l.type === "dir" ? `rm -r "${l.path}"` : `rm "${l.path}"`;

type Json = Record<string, unknown>;
const isObj = (x: unknown): x is Json => typeof x === "object" && x !== null && !Array.isArray(x);

/** The settings object without the plugin's own hook objects; null when there are none. */
export function withoutEntry(
  json: Json,
  home: string,
): { next: Json; removed: number; versions: string[] } | null {
  const hooks = json.hooks;
  if (!isObj(hooks) || !Array.isArray(hooks.PreToolUse)) return null;
  const forms = LEGACY_FORMS.map((f) => ({ versions: f.versions, command: f.command(home) }));
  let removed = 0;
  const versions = new Set<string>();
  const pre: unknown[] = [];
  for (const group of hooks.PreToolUse) {
    if (!isObj(group) || !Array.isArray(group.hooks)) {
      pre.push(group);
      continue;
    }
    const kept = group.hooks.filter((h) => {
      const form = isObj(h) ? forms.find((f) => f.command === h.command) : undefined;
      if (!form) return true;
      removed += 1;
      versions.add(form.versions);
      return false;
    });
    if (kept.length === group.hooks.length) pre.push(group);
    // Only a group that held a plugin hook and is now empty goes.
    else if (kept.length) pre.push({ ...group, hooks: kept });
  }
  if (!removed) return null;
  return {
    next: { ...json, hooks: { ...hooks, PreToolUse: pre } },
    removed,
    versions: [...versions],
  };
}

export interface Resolved {
  link: string;
  /** The regular file a write would go to. */
  target: string;
  size: number;
}

/** Where settings.json really is, or why it must be left alone ("absent" when missing). */
export function resolveSettings(home: string): Resolved | { skip: string; permanent: boolean } {
  const link = join(home, ".claude", "settings.json");
  let l: ReturnType<typeof lstatSync>;
  try {
    l = lstatSync(link);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { skip: "absent", permanent: true };
    return { skip: "unreadable", permanent: false };
  }
  let target = link;
  if (l.isSymbolicLink()) {
    try {
      target = realpathSync(link);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      return { skip: code === "ELOOP" ? "a link loop" : "a dangling link", permanent: true };
    }
  }
  let st: ReturnType<typeof statSync>;
  try {
    st = statSync(target);
  } catch {
    return { skip: "unreadable", permanent: false };
  }
  if (!st.isFile()) return { skip: "not a regular file", permanent: true };
  if (st.size > MAX_BYTES) return { skip: "larger than 1 MB", permanent: true };
  return { link, target, size: st.size };
}

const hash = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

/** Tests only: runs after the original is saved, before the re-check and the write. */
export const cleanupHooks: {
  beforeWrite: ((target: string) => void) | null;
  /** Tests only: runs after the write, before the re-read check. */
  afterWrite: ((target: string) => void) | null;
} = {
  beforeWrite: null,
  afterWrite: null,
};

function writeInPlace(target: string, text: string | Buffer): void {
  const fd = openSync(target, "r+");
  try {
    ftruncateSync(fd, 0);
    const buf = typeof text === "string" ? Buffer.from(text) : text;
    let off = 0;
    while (off < buf.length) off += writeSync(fd, buf, off, buf.length - off, off);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export interface CleanupResult {
  /** removed: entry taken out · nothing: no entry · skipped: left alone for good ·
   * retry: changed meanwhile or the write failed (no marker) · done-before: marker found. */
  status: "removed" | "nothing" | "skipped" | "retry" | "done-before";
  path?: string;
  removed: number;
  versions: string[];
  leftovers: Leftover[];
  reason?: string;
  /** One log line; also stored in the marker. */
  text: string;
}

function leftoverText(ls: Leftover[]): string {
  return ls.length ? `; left in place: ${ls.map((l) => `${l.path} (${l.type})`).join(", ")}` : "";
}

/**
 * The one-shot: removes the plugin's own entry from ~/.claude/settings.json. With the
 * marker in `dataDir` it reads nothing (unless `force`, the user's doctor --fix).
 */
export function removeHookEntry(
  home: string,
  dataDir: string,
  opts: { force?: boolean; version?: string } = {},
): CleanupResult {
  const marker = join(dataDir, MARKER);
  if (!opts.force && existsSync(marker))
    return { status: "done-before", removed: 0, versions: [], leftovers: [], text: "" };
  const leftovers = leftoverFiles(home);
  const finish = (r: Omit<CleanupResult, "leftovers">): CleanupResult => {
    const out = { ...r, leftovers };
    if (r.status !== "retry") {
      try {
        mkdirSync(dataDir, { recursive: true });
        writeFileSync(
          marker,
          `${JSON.stringify({ version: opts.version ?? null, at: new Date().toISOString(), result: out.text }, null, 2)}\n`,
        );
      } catch (err) {
        // No marker: the next load runs again, which is harmless (a cleaned file is not written).
        out.text = `${out.text}${out.text ? "; " : ""}marker not saved (${(err as Error).message})`;
      }
    }
    return out;
  };
  const where = resolveSettings(home);
  if ("skip" in where) {
    if (where.skip === "absent")
      return finish({ status: "nothing", removed: 0, versions: [], text: "" });
    return finish({
      status: where.permanent ? "skipped" : "retry",
      removed: 0,
      versions: [],
      reason: where.skip,
      text: `old protect hook: ~/.claude/settings.json is ${where.skip}; left untouched`,
    });
  }
  const { target } = where;
  const retry = (why: string, text: string): CleanupResult =>
    finish({ status: "retry", removed: 0, versions: [], path: target, reason: why, text });
  let before: Buffer;
  try {
    before = readFileSync(target);
  } catch (err) {
    return retry(
      "unreadable",
      `old protect hook: ${target} could not be read (${(err as Error).message}); left untouched, the next load tries again`,
    );
  }
  let json: unknown;
  try {
    json = JSON.parse(before.toString("utf8"));
  } catch {
    json = null;
  }
  if (!isObj(json))
    return finish({
      status: "skipped",
      removed: 0,
      versions: [],
      reason: "not JSON",
      path: target,
      text: `old protect hook: ${target} is not JSON; left untouched`,
    });
  const change = withoutEntry(json, home);
  if (!change)
    return finish({ status: "nothing", removed: 0, versions: [], path: target, text: "" });
  const text = `${JSON.stringify(change.next, null, 2)}\n`;
  // The original bytes go to the plugin's own data, never to ~/.claude.
  try {
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(
      join(dataDir, ORIGINAL),
      `${JSON.stringify({ path: target, at: new Date().toISOString(), bytes: before.toString("base64") }, null, 2)}\n`,
      { mode: 0o600 },
    );
    chmodSync(join(dataDir, ORIGINAL), 0o600);
  } catch (err) {
    return retry(
      "original not saved",
      `old protect hook: the original of ${target} could not be saved in plugin data (${(err as Error).message}); nothing written, the next load tries again`,
    );
  }
  let same = false;
  try {
    const stamp = statSync(target);
    cleanupHooks.beforeWrite?.(target);
    const now = statSync(target);
    same =
      now.isFile() &&
      now.size === stamp.size &&
      now.mtimeMs === stamp.mtimeMs &&
      hash(readFileSync(target)) === hash(before);
  } catch {
    same = false;
  }
  if (!same)
    return finish({
      status: "retry",
      removed: 0,
      versions: [],
      path: target,
      reason: "changed meanwhile",
      text: `old protect hook: ${target} changed while being read; nothing written, the next load tries again`,
    });
  const restore = (why: string): CleanupResult => {
    try {
      writeInPlace(target, before);
    } catch {}
    return finish({
      status: "retry",
      removed: 0,
      versions: [],
      path: target,
      reason: why,
      text: `old protect hook: writing ${target} failed (${why}); its original bytes are back, the next load tries again`,
    });
  };
  try {
    writeInPlace(target, text);
  } catch (err) {
    return restore((err as Error).message);
  }
  cleanupHooks.afterWrite?.(target);
  let after: unknown;
  try {
    after = JSON.parse(readFileSync(target, "utf8"));
  } catch {
    after = undefined;
  }
  if (!isDeepStrictEqual(after, change.next))
    return restore("the file did not read back as written");
  return finish({
    status: "removed",
    removed: change.removed,
    versions: change.versions,
    path: target,
    text: `removed the old protect hook entry from ${target}: ${change.removed} hook object(s), written by ${change.versions.join(" and ")}; formatting normalised${leftoverText(leftovers)}`,
  });
}

/** Read-only, for doctor: is the entry still there, and which files are left. */
export function hookLeftovers(home: string): {
  entry: boolean;
  leftovers: Leftover[];
  skip: string | null;
} {
  const leftovers = leftoverFiles(home);
  const where = resolveSettings(home);
  if ("skip" in where)
    return { entry: false, leftovers, skip: where.skip === "absent" ? null : where.skip };
  try {
    const json = JSON.parse(readFileSync(where.target, "utf8"));
    return { entry: isObj(json) && withoutEntry(json, home) !== null, leftovers, skip: null };
  } catch {
    return { entry: false, leftovers, skip: "not JSON" };
  }
}
