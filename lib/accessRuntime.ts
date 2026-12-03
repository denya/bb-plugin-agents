// AGT-331 (D-027): the agent's access file lives in one folder that stays the agent's.
// The first personal-workspace thread of an agent (its desk, or a desk-less worker or
// routine run) fixes `accessFolder`; a replacement desk and a desk-less run reuse that
// environment, so Claude Code finds the file in its cwd. When BB cannot reuse it (the
// environment is gone), the new folder gets a byte-equal copy, never a file rebuilt
// from defaults. The file is written on plugin start (offered defaults, migration), on
// a grant and on a remove: never at thread launch.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  type AccessBook,
  type AccessEntry,
  accessFilePath,
  bookPath,
  copyAccessFile,
  readAccessFile,
  readBook,
  syncDefaults,
  type WriteResult,
  writeBook,
} from "./access.ts";
import { errMessage, type Runtime } from "./runtime.ts";

export interface AccessFolder {
  environmentId: string;
  path: string;
}

type EnvLike = { path?: string | null; status?: string; lifecycle?: { phase?: string } };

async function envOf(rt: Runtime, environmentId: string): Promise<EnvLike | null> {
  return (await rt.sdk.environments.get({ environmentId }).catch(() => null)) as EnvLike | null;
}

const live = (e: EnvLike | null) =>
  !!e?.path && e.status === "ready" && e.lifecycle?.phase === "active";

export function accessFolderOf(rt: Runtime, slug: string): AccessFolder | null {
  return rt.store.get(slug)?.agent.accessFolder ?? null;
}

export function accessFileOf(rt: Runtime, slug: string): string | null {
  const f = accessFolderOf(rt, slug);
  return f ? accessFilePath(f.path) : null;
}

export function bookOf(rt: Runtime, slug: string): { file: string; book: AccessBook } {
  const file = bookPath(rt.store.root, slug);
  return { file, book: readBook(file) };
}

/** The environment a new personal-workspace thread of the agent should reuse, or null. */
export async function accessEnvironment(
  rt: Runtime,
  slug: string,
): Promise<{ type: "reuse"; environmentId: string } | null> {
  const f = accessFolderOf(rt, slug);
  if (!f) return null;
  return live(await envOf(rt, f.environmentId))
    ? { type: "reuse", environmentId: f.environmentId }
    : null;
}

/** Offers new defaults and records pre-existing entries (plugin start, a new folder). */
export function syncAccess(rt: Runtime, slug: string): WriteResult | null {
  const file = accessFileOf(rt, slug);
  if (!file) return null;
  const { file: bf, book } = bookOf(rt, slug);
  const res = syncDefaults(file, book);
  writeBook(bf, book);
  return res;
}

/**
 * After a personal-workspace thread of the agent started: the first one fixes the
 * agent's folder; one that landed in another folder (its environment was gone) gets a
 * byte-equal copy of the file and becomes the agent's folder.
 */
export async function settleAccessFolder(
  rt: Runtime,
  slug: string,
  threadId: string,
): Promise<WriteResult | null> {
  try {
    const record = rt.store.get(slug);
    if (!record) return null;
    const t = (await rt.sdk.threads.get({ threadId }).catch(() => null)) as {
      environmentId?: string | null;
    } | null;
    if (!t?.environmentId) return null;
    const prev = record.agent.accessFolder ?? null;
    if (prev?.environmentId === t.environmentId) return null;
    const env = await envOf(rt, t.environmentId);
    if (!env?.path) return null;
    const next: AccessFolder = { environmentId: t.environmentId, path: env.path };
    if (prev) {
      // AGT-331 v3.3: an unreadable old file is not copied, nor replaced by the snapshot.
      const old = readAccessFile(accessFilePath(prev.path));
      const copied =
        old.status !== "unreadable" && copyAccessFile(accessFilePath(prev.path), next.path);
      if (
        !copied &&
        old.status !== "unreadable" &&
        readAccessFile(accessFilePath(next.path)).status === "missing"
      ) {
        // The old folder is gone too: the last bytes the plugin saw.
        const { book } = bookOf(rt, slug);
        if (book.snapshot) {
          const dest = accessFilePath(next.path);
          mkdirSync(dirname(dest), { recursive: true });
          writeFileSync(dest, book.snapshot, { mode: 0o600, flag: "wx" });
        }
      }
      rt.bb.log.info(`access: ${slug} moved to a new folder; file copied`);
    }
    record.agent.accessFolder = next;
    await rt.store.saveAgent(slug);
    return syncAccess(rt, slug);
  } catch (err) {
    rt.bb.log.warn(`access folder: ${errMessage(err)}`);
    return null;
  }
}

/** Plugin start: every live agent with a known folder gets its file (migration). */
export async function startupAccess(rt: Runtime): Promise<string> {
  const counts = { created: 0, changed: 0, unchanged: 0, invalid: 0, unreadable: 0, noFolder: 0 };
  for (const slug of rt.store.slugs()) {
    const rec = rt.store.get(slug);
    if (!rec || rec.agent.archivedAt || rec.agent.deletedAt) continue;
    try {
      const settled =
        !rec.agent.accessFolder && rec.agent.frontDesk.threadId
          ? await settleAccessFolder(rt, slug, rec.agent.frontDesk.threadId)
          : null;
      const res = settled ?? (rec.agent.accessFolder ? syncAccess(rt, slug) : null);
      if (!res) counts.noFolder += 1;
      else counts[res.status] += 1;
    } catch (err) {
      rt.bb.log.warn(`access: ${slug}: ${errMessage(err)}`);
    }
  }
  return `access files: ${counts.created} created, ${counts.changed} updated, ${counts.unchanged} unchanged, ${counts.invalid} not JSON (left as is), ${counts.unreadable} unreadable (left as is), ${counts.noFolder} without a folder yet`;
}

/** For doctor and `access list`: the file's state and entries. */
export function accessView(
  rt: Runtime,
  slug: string,
): {
  file: string | null;
  state: "ok" | "missing" | "invalid" | "unreadable" | "no-folder";
  why?: string;
  entries: AccessEntry[];
} {
  const file = accessFileOf(rt, slug);
  if (!file) return { file: null, state: "no-folder", entries: [] };
  const st = readAccessFile(file);
  if (st.status === "ok") return { file, state: "ok", entries: st.entries };
  if (st.status === "invalid" || st.status === "unreadable")
    return { file, state: st.status, why: st.why, entries: [] };
  return { file, state: "missing", entries: [] };
}
