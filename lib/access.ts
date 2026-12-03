// AGT-331 (D-027): one access file per agent, `<agent folder>/.claude/settings.local.json`.
// The plugin owns entries, not keys, in four arrays; every other key and every entry it
// did not add belong to the user. One add-only merge creates the file once and adds
// missing entries; it never removes, reorders or rewrites, and leaves bad JSON alone.
// Claude Code reads these keys from project settings in the cwd; other providers ignore
// the file, so it costs them nothing (report-only there).
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

export const ACCESS_KEYS = {
  host: ["sandbox", "network", "allowedDomains"],
  dir: ["sandbox", "filesystem", "allowWrite"],
  mach: ["sandbox", "network", "allowMachLookup"],
  allow: ["permissions", "allow"],
} as const;
export type AccessKind = keyof typeof ACCESS_KEYS;
export const ACCESS_KINDS = Object.keys(ACCESS_KEYS) as AccessKind[];

export interface AccessEntry {
  kind: AccessKind;
  value: string;
}

/** Generic defaults: package registries only. Each is offered once per agent. */
export const DEFAULT_ACCESS: readonly AccessEntry[] = [
  { kind: "host", value: "pypi.org" },
  { kind: "host", value: "files.pythonhosted.org" },
  { kind: "host", value: "registry.npmjs.org" },
  { kind: "host", value: "github.com" },
];

export const entryId = (e: AccessEntry): string => `${e.kind}:${e.value}`;

/** The access file inside an agent's folder. */
export const accessFilePath = (folder: string): string =>
  join(folder, ".claude", "settings.local.json");

// ----- guards -----------------------------------------------------------------

const HOST_RE =
  /^(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*(:\d{1,5})?$/;
const MACH_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*\*?$/;
const TOOL_RE = /^mcp__[A-Za-z0-9_-]+__[A-Za-z0-9_-]+$/;
/**
 * AGT-331 v3.2 (D-030): a `permissions.allow` rule for one tool skips Claude Code's
 * classifier (test 20), so only the user writes one (CLI), with this warning. A tool's
 * name proves nothing about what it does, so no name-based read-only check remains.
 */
export const ALLOW_WARNING = "This tool's calls will skip Claude Code's classifier.";

/** Normalised form of an entry: hosts lowercased, dirs absolute with ~ expanded. */
export function normaliseEntry(e: AccessEntry, home = homedir()): AccessEntry {
  const v = e.value.trim();
  if (e.kind === "host") return { kind: "host", value: v.toLowerCase().replace(/\.$/, "") };
  if (e.kind === "dir") {
    const expanded = v === "~" ? home : v.startsWith("~/") ? join(home, v.slice(2)) : v;
    return { kind: "dir", value: expanded.startsWith("/") ? resolve(expanded) : expanded };
  }
  return { kind: e.kind, value: v };
}

/** Why an entry may not be added, or null. Entries are normalised first. */
export function rejectEntry(e: AccessEntry, home = homedir()): string | null {
  const { value: v } = e;
  if (!v) return "empty entry";
  if (v.length > 300) return "entry too long";
  switch (e.kind) {
    case "host": {
      if (v === "*" || (v.includes("*") && !v.startsWith("*.")))
        return `host ${v}: no wildcard but a leading *.`;
      if (/^\*\.[^.]+$/.test(v)) return `host ${v}: a whole top-level domain is too wide`;
      if (!HOST_RE.test(v)) return `host ${v}: not a host name`;
      return null;
    }
    case "dir": {
      if (!v.startsWith("/")) return `dir ${v}: give an absolute path`;
      const h = resolve(home);
      if (v === "/" || v === h) return `dir ${v}: too wide`;
      for (const d of [".ssh", ".claude", ".codex", ".gnupg", ".aws", ".config/op"]) {
        const p = join(h, d);
        if (v === p || v.startsWith(`${p}/`)) return `dir ${v}: protected folder`;
      }
      if (v.split("/").includes(".claude")) return `dir ${v}: inside a .claude folder`;
      if (
        !v.startsWith(`${h}/`) &&
        !v.startsWith("/tmp/") &&
        !v.startsWith("/private/tmp/") &&
        !v.startsWith("/Volumes/")
      )
        return `dir ${v}: only folders under the home folder, /tmp or /Volumes`;
      return null;
    }
    case "mach":
      if (v === "*" || !MACH_RE.test(v)) return `mach service ${v}: not a service name`;
      return null;
    case "allow":
      if (!TOOL_RE.test(v))
        return `allow ${v}: only one named MCP tool (mcp__<server>__<tool>), never a whole server or Bash(…)`;
      return null;
  }
}

// ----- the file -----------------------------------------------------------------

type Json = Record<string, unknown>;

export type FileState =
  | { status: "missing" }
  | { status: "invalid"; why: string }
  /** AGT-331 v3.3: there but not readable as a plain file; never created, written or replaced. */
  | { status: "unreadable"; why: string }
  | { status: "ok"; json: Json; entries: AccessEntry[]; text: string };

const isObj = (x: unknown): x is Json => typeof x === "object" && x !== null && !Array.isArray(x);

/** The owned array at a path: undefined when absent, null when something else is there. */
function ownedArray(json: Json, path: readonly string[]): unknown[] | undefined | null {
  let cur: unknown = json;
  for (const [i, k] of path.entries()) {
    if (!isObj(cur)) return null;
    const next = cur[k];
    if (next === undefined) return undefined;
    if (i === path.length - 1) return Array.isArray(next) ? next : null;
    cur = next;
  }
  return null;
}

function parse(text: string): FileState {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { status: "invalid", why: "not valid JSON" };
  }
  if (!isObj(json)) return { status: "invalid", why: "not a JSON object" };
  const entries: AccessEntry[] = [];
  for (const kind of ACCESS_KINDS) {
    const arr = ownedArray(json, ACCESS_KEYS[kind]);
    if (arr === null)
      return { status: "invalid", why: `${ACCESS_KEYS[kind].join(".")} is not a list` };
    for (const v of arr ?? []) if (typeof v === "string") entries.push({ kind, value: v });
  }
  return { status: "ok", json, entries, text };
}

const code = (err: unknown) => (err as NodeJS.ErrnoException).code ?? String(err);

/**
 * Where the file really is: itself, or a link's target. `missing` only when the path
 * itself does not exist (lstat ENOENT); any other error, a dangling link or a
 * non-file is `unreadable` (AGT-331 v3.3, R10).
 */
function locate(
  file: string,
): { path: string } | { status: "missing" } | { status: "unreadable"; why: string } {
  let l: ReturnType<typeof lstatSync>;
  try {
    l = lstatSync(file);
  } catch (err) {
    return code(err) === "ENOENT"
      ? { status: "missing" }
      : { status: "unreadable", why: code(err) };
  }
  let path = file;
  if (l.isSymbolicLink()) {
    try {
      path = realpathSync(file);
    } catch (err) {
      return { status: "unreadable", why: code(err) === "ENOENT" ? "a dangling link" : code(err) };
    }
  }
  try {
    if (!statSync(path).isFile()) return { status: "unreadable", why: "not a regular file" };
  } catch (err) {
    return { status: "unreadable", why: code(err) };
  }
  return { path };
}

export function readAccessFile(file: string): FileState {
  const where = locate(file);
  if (!("path" in where)) return where;
  let text: string;
  try {
    text = readFileSync(where.path, "utf8");
  } catch (err) {
    return { status: "unreadable", why: code(err) };
  }
  return parse(text);
}

export const renderAccess = (json: Json): string => `${JSON.stringify(json, null, 2)}\n`;

export interface WriteResult {
  status: "created" | "changed" | "unchanged" | "invalid" | "unreadable";
  /** Entries added (merge) or removed (remove). */
  entries: AccessEntry[];
  why?: string;
}

/** Tests only: runs between the temp write and the rename. */
export const accessHooks: { beforeRename: ((file: string) => void) | null } = {
  beforeRename: null,
};

function stamp(file: string): string | null {
  try {
    const s = statSync(file);
    return `${s.mtimeMs}:${s.size}:${s.ino}`;
  } catch {
    return null;
  }
}

/**
 * One read-change-write pass with a re-check before the rename: if the file changed
 * meanwhile, the pass starts over from its new content (so no entry is lost).
 */
function update(
  file: string,
  change: (state: FileState) => { json: Json; entries: AccessEntry[] } | WriteResult,
): WriteResult {
  for (let attempt = 0; attempt < 5; attempt++) {
    const where = locate(file);
    if ("status" in where && where.status === "unreadable")
      return { status: "unreadable", entries: [], why: where.why };
    const path = "path" in where ? where.path : file;
    const before = stamp(path);
    const state = readAccessFile(path);
    if (state.status === "unreadable") return { status: "unreadable", entries: [], why: state.why };
    // An existing file whose stamp cannot be taken is not "unchanged": try again.
    if (state.status !== "missing" && before === null) continue;
    const next = change(state);
    if ("status" in next) return next;
    if (!next.entries.length) return { status: "unchanged", entries: [] };
    const text = renderAccess(next.json);
    if (state.status === "ok" && state.text === text) return { status: "unchanged", entries: [] };
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 10)}`;
    writeFileSync(tmp, text, { mode: 0o600, flag: "wx" });
    try {
      accessHooks.beforeRename?.(path);
      // Changed meanwhile (or appeared, or cannot be stamped any more): redo from its new content.
      const now = stamp(path);
      if (now !== before || (state.status !== "missing" && now === null)) continue;
      // A missing file stays missing up to the rename (a link that appeared is never replaced).
      if (state.status === "missing") {
        const again = locate(file);
        if (!("status" in again) || again.status !== "missing") continue;
      }
      renameSync(tmp, path);
    } finally {
      rmSync(tmp, { force: true });
    }
    return { status: state.status === "missing" ? "created" : "changed", entries: next.entries };
  }
  return { status: "unchanged", entries: [], why: "the file kept changing; try again" };
}

/**
 * Add-only merge: a missing file is created with `entries`; per owned list each entry
 * not already present is appended in order. Bad JSON, or an owned key that is not a
 * list, leaves the file untouched. Nothing new: nothing is written.
 */
export function mergeAccess(file: string, add: readonly AccessEntry[]): WriteResult {
  return update(file, (state) => {
    if (state.status === "invalid" || state.status === "unreadable")
      return { status: state.status, entries: [], why: state.why };
    const json: Json = state.status === "ok" ? structuredClone(state.json) : {};
    const added: AccessEntry[] = [];
    for (const e of add) {
      const path = ACCESS_KEYS[e.kind];
      let cur = json;
      for (const k of path.slice(0, -1)) {
        if (!isObj(cur[k])) cur[k] = {};
        cur = cur[k] as Json;
      }
      const last = path[path.length - 1] as string;
      const arr = (Array.isArray(cur[last]) ? cur[last] : []) as unknown[];
      if (arr.includes(e.value)) continue;
      cur[last] = [...arr, e.value];
      added.push(e);
    }
    return { json, entries: added };
  });
}

/** Removes the given entries only (the CLI's remove); everything else stays. */
export function removeAccess(file: string, drop: readonly AccessEntry[]): WriteResult {
  return update(file, (state) => {
    if (state.status === "invalid" || state.status === "unreadable")
      return { status: state.status, entries: [], why: state.why };
    if (state.status === "missing") return { status: "unchanged", entries: [] };
    const json = structuredClone(state.json);
    const removed: AccessEntry[] = [];
    for (const e of drop) {
      const arr = ownedArray(json, ACCESS_KEYS[e.kind]);
      if (!arr?.includes(e.value)) continue;
      const path = ACCESS_KEYS[e.kind];
      let cur = json;
      for (const k of path.slice(0, -1)) cur = cur[k] as Json;
      cur[path[path.length - 1] as string] = arr.filter((v) => v !== e.value);
      removed.push(e);
    }
    return { json, entries: removed };
  });
}

/** Byte copy of an agent's file into a new folder (a desk in a new folder). */
export function copyAccessFile(from: string, toFolder: string): boolean {
  const where = locate(from);
  if (!("path" in where)) return false;
  const src = where.path;
  const dest = accessFilePath(toFolder);
  // Only onto nothing: an existing or unreadable destination is never replaced.
  if (readAccessFile(dest).status !== "missing" || existsSync(dest)) return false;
  mkdirSync(dirname(dest), { recursive: true });
  const tmp = `${dest}.tmp-${process.pid}`;
  writeFileSync(tmp, readFileSync(src), { mode: 0o600 });
  renameSync(tmp, dest);
  return true;
}

// ----- the plugin's own bookkeeping (never inside the Claude file) -------------

export type GrantSource =
  | "default"
  | "recipe"
  | "user-named"
  | "cli"
  | "pre-existing"
  // AGT-345 (D-039): an agent's thread on the user's own message, proven by the plugin.
  | "user-turn"
  | "user-words"
  | "relay";

export interface AccessGrant {
  entry: string;
  source: GrantSource;
  date: string;
  reason?: string;
  userQuote?: string;
  tool?: string;
}

export interface AccessBook {
  offeredDefaults: string[];
  grants: AccessGrant[];
  /** Last bytes the plugin saw or wrote: the source of a copy when the folder is gone. */
  snapshot?: string | null;
  /** AGT-338 (D-031): the last move of the agent's folder and how its file followed. */
  lastMove?: AccessMoveRecord | null;
}

/**
 * AGT-338 (D-031): how the access file follows the agent into a new folder, decided
 * from the old file's state before the thread is spawned.
 * - copy: the old file is readable (or bad JSON): a byte-equal copy, as before;
 * - snapshot: the old file is missing or unreadable, the plugin has its last copy;
 * - fresh: missing (lstat ENOENT) and no copy: nothing is written, defaults follow.
 *   Only ever a plan made before the spawn, never a fallback for a failed step (D-033);
 * - held: unreadable and no copy, or any step that did not carry the policy: the agent
 *   keeps its old folder, nothing is written and the snapshot is not touched.
 * An unreadable old file is never read around, replaced or deleted (R10).
 */
export type AccessMove = "copy" | "snapshot" | "fresh" | "held";

export interface AccessMoveRecord {
  from: string;
  to: string;
  how: AccessMove;
  why?: string;
  at: string;
}

/** AGT-338: pure. The plan for the old file's state and whether the book has a snapshot. */
export function planAccessMove(old: FileState, snapshot: string | null | undefined): AccessMove {
  if (old.status === "ok" || old.status === "invalid") return "copy";
  if (snapshot) return "snapshot";
  return old.status === "missing" ? "fresh" : "held";
}

export const bookPath = (agentsRoot: string, slug: string): string =>
  join(agentsRoot, slug, "access.json");

export function readBook(file: string): AccessBook {
  try {
    const j = JSON.parse(readFileSync(file, "utf8")) as Partial<AccessBook>;
    return {
      offeredDefaults: Array.isArray(j.offeredDefaults) ? j.offeredDefaults : [],
      grants: Array.isArray(j.grants) ? j.grants : [],
      snapshot: typeof j.snapshot === "string" ? j.snapshot : null,
      lastMove:
        j.lastMove && typeof j.lastMove === "object" && typeof j.lastMove.how === "string"
          ? j.lastMove
          : null,
    };
  } catch {
    return { offeredDefaults: [], grants: [], snapshot: null, lastMove: null };
  }
}

export function writeBook(file: string, book: AccessBook): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(book, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
}

export function recordGrants(
  book: AccessBook,
  entries: readonly AccessEntry[],
  g: Omit<AccessGrant, "entry">,
): void {
  for (const e of entries) book.grants.push({ entry: entryId(e), ...g });
}

/**
 * Plugin start (migration): an existing file keeps every entry (logged once as
 * pre-existing) and gains only the defaults never offered before; a missing file is
 * created with them. A default the user deleted is not offered again.
 */
export function syncDefaults(
  file: string,
  book: AccessBook,
  now = new Date().toISOString(),
): WriteResult {
  const before = readAccessFile(file);
  if (before.status === "invalid" || before.status === "unreadable")
    return { status: before.status, entries: [], why: before.why };
  if (before.status === "ok") {
    const known = new Set(book.grants.map((g) => g.entry));
    for (const e of before.entries)
      if (!known.has(entryId(e)))
        book.grants.push({ entry: entryId(e), source: "pre-existing", date: now });
  }
  const fresh = DEFAULT_ACCESS.filter((d) => !book.offeredDefaults.includes(entryId(d)));
  const res = mergeAccess(file, fresh);
  if (res.status !== "invalid") {
    // Offered only after a merge on a valid file: a deleted default stays deleted.
    book.offeredDefaults.push(...fresh.map(entryId));
    recordGrants(book, res.entries, { source: "default", date: now });
  }
  const after = readAccessFile(file);
  if (after.status === "ok") book.snapshot = after.text;
  return res;
}
