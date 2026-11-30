// Read-only scanner of local Claude Code and Codex sessions (spec 8).
// Metadata only: no message text leaves this module. The read-only peek at a
// transcript (agents_peek) lives in peek.ts, under its own folder checks.

import { open, readdir, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export interface SessionRow {
  provider: "claude" | "codex";
  id: string;
  title: string;
  cwd: string | null;
  branch: string | null;
  updatedAt: string;
  path: string | null;
  note: string;
}

export function cwdMatches(cwd: string | null, filters: readonly string[]): boolean {
  if (filters.length === 0) return true;
  if (!cwd) return false;
  return filters.some((f) => {
    const filter = f.replace(/\/+$/, "");
    return cwd === filter || cwd.startsWith(`${filter}/`);
  });
}

async function under(root: string, path: string): Promise<boolean> {
  try {
    const [r, p] = await Promise.all([realpath(root), realpath(path)]);
    return p === r || p.startsWith(`${r}/`);
  } catch {
    return false;
  }
}

async function readSlice(path: string, from: "head" | "tail", bytes: number): Promise<string> {
  const handle = await open(path, "r");
  try {
    const size = (await handle.stat()).size;
    const length = Math.min(bytes, size);
    const position = from === "head" ? 0 : size - length;
    const buf = Buffer.alloc(length);
    await handle.read(buf, 0, length, position);
    return buf.toString("utf8");
  } finally {
    await handle.close();
  }
}

function parseLines(text: string, dropFirst: boolean): Array<Record<string, unknown>> {
  const lines = text.split("\n");
  if (dropFirst) lines.shift();
  const out: Array<Record<string, unknown>> = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    try {
      const v = JSON.parse(line);
      if (v && typeof v === "object") out.push(v as Record<string, unknown>);
    } catch {
      // partial line at a slice boundary
    }
  }
  return out;
}

const str = (v: unknown): string | null => (typeof v === "string" && v.length > 0 ? v : null);

export async function scanClaude(opts: {
  query: string;
  cwds: string[];
  limit: number;
}): Promise<SessionRow[]> {
  const root = join(homedir(), ".claude", "projects");
  let dirs: string[];
  try {
    dirs = (await readdir(root, { withFileTypes: true }))
      .filter((d) => d.isDirectory() && d.name !== "memory")
      .map((d) => d.name);
  } catch {
    return [];
  }
  const files: Array<{ path: string; mtime: number }> = [];
  for (const dir of dirs) {
    let names: string[];
    try {
      names = await readdir(join(root, dir));
    } catch {
      continue;
    }
    for (const name of names) {
      if (!/^[0-9a-f-]{36}\.jsonl$/.test(name)) continue;
      const path = join(root, dir, name);
      try {
        files.push({ path, mtime: (await stat(path)).mtimeMs });
      } catch {
        // vanished
      }
    }
  }
  files.sort((a, b) => b.mtime - a.mtime);
  const rows: SessionRow[] = [];
  const q = opts.query.toLowerCase();
  for (const file of files.slice(0, 400)) {
    if (rows.length >= opts.limit) break;
    if (!(await under(root, file.path))) continue;
    let head: Array<Record<string, unknown>>;
    let tail: Array<Record<string, unknown>>;
    try {
      head = parseLines(await readSlice(file.path, "head", 64 * 1024), false).slice(0, 60);
      tail = parseLines(await readSlice(file.path, "tail", 16 * 1024), true);
    } catch {
      continue;
    }
    const first = (key: string) => {
      for (const r of head) {
        const v = str(r[key]);
        if (v) return v;
      }
      return null;
    };
    const cwd = first("cwd");
    if (!cwdMatches(cwd, opts.cwds)) continue;
    let title: string | null = null;
    for (const r of [...tail].reverse()) {
      if (r.type === "custom-title" && str(r.customTitle)) {
        title = str(r.customTitle);
        break;
      }
    }
    if (!title) {
      for (const r of [...tail].reverse()) {
        if (r.type === "ai-title" && str(r.aiTitle)) {
          title = str(r.aiTitle);
          break;
        }
      }
    }
    const id =
      first("sessionId") ??
      file.path
        .split("/")
        .pop()
        ?.replace(/\.jsonl$/, "") ??
      "";
    const row: SessionRow = {
      provider: "claude",
      id,
      title: title ?? "(untitled Claude Code session)",
      cwd,
      branch: first("gitBranch"),
      updatedAt: new Date(file.mtime).toISOString(),
      path: file.path,
      note: first("entrypoint") ?? "",
    };
    if (q && !`${row.title} ${row.cwd ?? ""}`.toLowerCase().includes(q)) continue;
    rows.push(row);
  }
  return rows;
}

function codexRoot(): string {
  return process.env.CODEX_HOME || join(homedir(), ".codex");
}

async function newestStateDb(root: string): Promise<string | null> {
  try {
    const names = (await readdir(root)).filter((n) => /^state_\d+\.sqlite$/.test(n));
    names.sort((a, b) => Number(/\d+/.exec(b)?.[0]) - Number(/\d+/.exec(a)?.[0]));
    return names[0] ? join(root, names[0]) : null;
  } catch {
    return null;
  }
}

interface SqliteLike {
  DatabaseSync: new (
    path: string,
    opts: { readOnly: boolean },
  ) => {
    prepare(sql: string): { all(...args: unknown[]): Array<Record<string, unknown>> };
    close(): void;
  };
}

async function scanCodexIndex(opts: {
  query: string;
  cwds: string[];
  limit: number;
}): Promise<SessionRow[] | null> {
  const root = codexRoot();
  const dbPath = await newestStateDb(root);
  if (!dbPath) return null;
  let sqlite: SqliteLike;
  try {
    sqlite = (await import("node:sqlite")) as unknown as SqliteLike;
  } catch {
    return null;
  }
  try {
    const db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    try {
      const rows = db
        .prepare(
          `SELECT id, rollout_path, cwd, title, git_branch, model, archived, updated_at_ms
             FROM threads WHERE originator IS NOT 'bb'
             ORDER BY updated_at_ms DESC LIMIT 1000`,
        )
        .all();
      const q = opts.query.toLowerCase();
      const out: SessionRow[] = [];
      for (const r of rows) {
        if (out.length >= opts.limit) break;
        const cwd = str(r.cwd);
        if (!cwdMatches(cwd, opts.cwds)) continue;
        const title = str(r.title) ?? "(untitled Codex session)";
        if (q && !`${title} ${cwd ?? ""}`.toLowerCase().includes(q)) continue;
        const rollout = str(r.rollout_path);
        out.push({
          provider: "codex",
          id: String(r.id),
          title: title.slice(0, 200),
          cwd,
          branch: str(r.git_branch),
          updatedAt: new Date(Number(r.updated_at_ms) || 0).toISOString(),
          path: rollout && (await under(root, rollout)) ? rollout : null,
          note: [str(r.model), r.archived ? "archived" : ""].filter(Boolean).join(" · "),
        });
      }
      return out;
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

async function findRollout(root: string, id: string): Promise<string | null> {
  for (const sub of ["sessions", "archived_sessions"]) {
    const stack = [join(root, sub)];
    let visited = 0;
    while (stack.length && visited < 5000) {
      const dir = stack.pop() as string;
      visited++;
      let entries: Array<{ name: string; isDirectory(): boolean }>;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const e of entries) {
        const p = join(dir, e.name);
        if (e.isDirectory()) stack.push(p);
        else if (
          e.name.startsWith("rollout-") &&
          (e.name.endsWith(`${id}.jsonl`) || e.name.endsWith(`${id}.jsonl.zst`))
        )
          return p;
      }
    }
  }
  return null;
}

async function scanCodexFallback(opts: { query: string; limit: number }): Promise<SessionRow[]> {
  const root = codexRoot();
  let raw: string;
  try {
    raw = await readFile(join(root, "session_index.jsonl"), "utf8");
  } catch {
    return [];
  }
  const q = opts.query.toLowerCase();
  const rows = parseLines(raw, false)
    .map((r) => ({ id: str(r.id), title: str(r.thread_name), updatedAt: str(r.updated_at) }))
    .filter(
      (r): r is { id: string; title: string | null; updatedAt: string | null } => r.id !== null,
    )
    .filter((r) => !q || (r.title ?? "").toLowerCase().includes(q))
    .sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""))
    .slice(0, opts.limit);
  const out: SessionRow[] = [];
  for (const r of rows) {
    const path = await findRollout(root, r.id);
    out.push({
      provider: "codex",
      id: r.id,
      title: r.title ?? "(untitled Codex session)",
      cwd: null,
      branch: null,
      updatedAt: r.updatedAt ?? "",
      path,
      note: path ? "" : "metadata only",
    });
  }
  return out;
}

export async function scanCodex(opts: {
  query: string;
  cwds: string[];
  limit: number;
}): Promise<SessionRow[]> {
  const primary = await scanCodexIndex(opts);
  if (primary) return primary;
  return scanCodexFallback(opts);
}
