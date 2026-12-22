// AGT-331 (D-027): the agent's access file lives in one folder that stays the agent's.
// The first personal-workspace thread of an agent (its desk, or a desk-less worker or
// routine run) fixes `accessFolder`; a replacement desk and a desk-less run reuse that
// environment, so Claude Code finds the file in its cwd. When BB cannot reuse it (the
// environment is gone), the new folder gets a byte-equal copy, never a file rebuilt
// from defaults. The file is written on plugin start (offered defaults, migration), on
// a grant and on a remove: never at thread launch.
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  type AccessBook,
  type AccessEntry,
  type AccessMove,
  accessFilePath,
  bookPath,
  copyAccessFile,
  planAccessMove,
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
  rt.store.assertWriter();
  const { file: bf, book } = bookOf(rt, slug);
  const res = syncDefaults(file, book);
  writeBook(bf, book);
  return res;
}

/** AGT-338: a plan made before the spawn, from the old file's state at that time. */
export interface AccessPlan {
  how: AccessMove;
  why?: string;
}

/**
 * AGT-338 (D-031): read before `threads.spawn` when the agent's folder cannot be
 * reused: how its file will follow into the new folder. Null when there is no folder.
 */
export function planAccessFor(rt: Runtime, slug: string): AccessPlan | null {
  const f = accessFolderOf(rt, slug);
  if (!f) return null;
  const old = readAccessFile(accessFilePath(f.path));
  const how = planAccessMove(old, bookOf(rt, slug).book.snapshot);
  return old.status === "unreadable" ? { how, why: old.why } : { how };
}

/**
 * After a personal-workspace thread of the agent started: the first one fixes the
 * agent's folder; one that landed in another folder (its environment was gone) gets
 * its file by the plan made before the spawn (AGT-338): a byte-equal copy, the
 * plugin's last snapshot, nothing (defaults follow), or, when the old file is
 * unreadable and there is no snapshot, the agent keeps its old folder (held) and
 * plans again at the next launch. The old file is never touched.
 *
 * Known limits (D-031): the snapshot is refreshed on plugin start and on grants, so
 * rules the user added by hand after that are not in it; BB creates the new folder
 * only at spawn, so the file lands right after dispatch (as for the copy, D-027).
 */
export async function settleAccessFolder(
  rt: Runtime,
  slug: string,
  threadId: string,
  plan?: AccessPlan | null,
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
    rt.store.assertWriter();
    const next: AccessFolder = { environmentId: t.environmentId, path: env.path };
    if (prev) {
      // D-033: `fresh` is a plan made before the spawn (old file ENOENT, no snapshot),
      // never a fallback. Any step that does not carry the policy holds the move.
      // `undefined`: no caller planned (plugin start), so plan now; `null`: the caller made no plan.
      const p: AccessPlan = (plan === undefined ? planAccessFor(rt, slug) : plan) ?? {
        how: "held",
        why: "no plan",
      };
      const from = accessFilePath(prev.path);
      const to = accessFilePath(next.path);
      const { file: bf, book } = bookOf(rt, slug);
      const record_ = (how: AccessMove, why?: string) => {
        book.lastMove = {
          from,
          to,
          how,
          ...(why ? { why } : {}),
          at: new Date().toISOString(),
        };
        writeBook(bf, book);
      };
      const bHasFile = () => readAccessFile(to).status !== "missing" || existsSync(to);
      const writeSnapshot = (): string | null => {
        if (!book.snapshot) return "no snapshot";
        if (bHasFile()) return `${to} has a file`;
        try {
          mkdirSync(dirname(to), { recursive: true });
          writeFileSync(to, book.snapshot, { mode: 0o600, flag: "wx" });
          return null;
        } catch (err) {
          return `snapshot not written: ${errMessage(err)}`;
        }
      };
      let how: AccessMove = p.how;
      let why = p.why;
      if (how === "copy") {
        let copied = false;
        let failed = "";
        try {
          copied = copyAccessFile(from, next.path);
          if (!copied) failed = bHasFile() ? `${to} has a file` : `${from} gone or unreadable`;
        } catch (err) {
          failed = errMessage(err);
        }
        if (!copied) {
          why = `copy failed: ${failed}`;
          const snap = writeSnapshot();
          if (snap === null) how = "snapshot";
          else {
            how = "held";
            why = `${why}; ${snap}`;
          }
        }
      } else if (how === "snapshot") {
        const snap = writeSnapshot();
        if (snap !== null) {
          how = "held";
          why = why ? `${why}; ${snap}` : snap;
        }
      }
      if (how === "held") {
        // Nothing written, nothing adopted, no sync: the snapshot keeps the policy.
        record_("held", why);
        rt.bb.log.warn(
          `access: ${slug} held: ${from} not carried (${why ?? "error"}); the agent keeps its folder, the new one runs without the file`,
        );
        return null;
      }
      record_(how, why);
      rt.bb.log.info(
        how === "copy"
          ? `access: ${slug} moved to a new folder; file copied`
          : how === "snapshot"
            ? `access: ${slug} moved to a new folder; restored from snapshot${why ? ` (${why})` : ""}`
            : `access: ${slug} moved to a new folder; no file to carry, defaults follow`,
      );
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
