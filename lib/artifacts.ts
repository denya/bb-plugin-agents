// Files and links from results (spec v3 10.1): items, pins, the copy guard.

import { randomBytes } from "node:crypto";
import { copyFile, mkdir, realpath, rename, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import type { Artifact, ArtifactsJson, FileLinkRecord, TaskEntry } from "./types.ts";

const ALNUM = "abcdefghijklmnopqrstuvwxyz0123456789";
const newId = () => `a_${Array.from(randomBytes(6), (x) => ALNUM[x % ALNUM.length]).join("")}`;

export function artifactKey(link: FileLinkRecord): string {
  if ("url" in link) return `link:${link.url}`;
  const t = link.target;
  if (t.kind === "workspace") return `file:workspace:${t.environmentId}:${t.path}`;
  if (t.kind === "host") return `file:host:${t.hostId}:${t.path}`;
  return `file:thread-storage:${t.threadId}:${t.path}`;
}

const keyOf = (a: Artifact): string =>
  a.kind === "link"
    ? `link:${a.url}`
    : artifactKey({ label: a.label, target: a.target as NonNullable<Artifact["target"]> });

/** Adds or updates the items of one published result entry (spec 3.4). */
export function addArtifactsFromEntry(file: ArtifactsJson, entry: TaskEntry): boolean {
  let changed = false;
  for (const link of entry.files ?? []) {
    const key = artifactKey(link);
    const existing = file.items.find((a) => keyOf(a) === key);
    if (existing) {
      existing.ts = entry.ts;
      existing.entryId = entry.id;
      existing.task = entry.task;
      existing.taskTitle = entry.title;
      existing.label = link.label;
      existing.missing = false;
      changed = true;
      continue;
    }
    file.items.push({
      id: newId(),
      kind: "url" in link ? "link" : "file",
      label: link.label,
      target: "url" in link ? null : link.target,
      url: "url" in link ? link.url : null,
      task: entry.task,
      taskTitle: entry.title,
      entryId: entry.id,
      ts: entry.ts,
      pinnedAt: null,
      kept: null,
      missing: false,
    });
    changed = true;
  }
  return changed;
}

/** Pinned first (newest pin first), then the others newest first (spec 10.1). */
export function orderedArtifacts(items: readonly Artifact[]): Artifact[] {
  const pinned = items
    .filter((a) => a.pinnedAt)
    .sort((a, b) => (b.pinnedAt ?? "").localeCompare(a.pinnedAt ?? ""));
  const rest = items.filter((a) => !a.pinnedAt).sort((a, b) => b.ts.localeCompare(a.ts));
  return [...pinned, ...rest];
}

// ----- copy guard (spec 10.1 step 1; audit finding 7) -------------------------------

async function canonical(p: string): Promise<string> {
  const r = resolve(p);
  try {
    return await realpath(r);
  } catch {
    return r;
  }
}

/**
 * The real path must be a regular file outside the agents' data, BB, keys and
 * tool configuration, and not a .env file. `ownKept` is the agent's own kept/.
 *
 * `workspaceRoot` (workspace targets only): BB keeps worktrees and scratch
 * workspaces under ~/.bb, so a file whose real path lies inside that
 * workspace is exempt from the ~/.bb entry alone; every other entry still
 * applies, and a symlink that leaves the workspace is judged where it lands.
 */
export async function mayCopy(
  path: string,
  agentsRoot: string,
  ownKept: string,
  opts: { workspaceRoot?: string | undefined; home?: string | undefined } = {},
): Promise<{ ok: true; real: string; size: number } | { ok: false; reason: string }> {
  let real: string;
  try {
    real = await realpath(resolve(path));
  } catch {
    return { ok: false, reason: "not found" };
  }
  const st = await stat(real).catch(() => null);
  if (!st?.isFile()) return { ok: false, reason: "not found" };
  const home = opts.home ?? homedir();
  const bbRoot = join(home, ".bb");
  const deny = [
    agentsRoot,
    bbRoot,
    join(home, ".ssh"),
    join(home, ".gnupg"),
    join(home, "Library", "Keychains"),
    join(home, ".claude"),
    join(home, ".codex"),
    join(home, ".config"),
    join(home, ".aws"),
  ];
  const kept = await canonical(ownKept);
  const inside = (root: string) => real === root || real.startsWith(`${root}/`);
  const inWorkspace = opts.workspaceRoot ? inside(await canonical(opts.workspaceRoot)) : false;
  if (!inside(kept)) {
    for (const d of deny) {
      if (d === bbRoot && inWorkspace) continue;
      if (inside(await canonical(d))) return { ok: false, reason: "this file is not copied" };
    }
  }
  if (basename(real).startsWith(".env")) return { ok: false, reason: "this file is not copied" };
  return { ok: true, real, size: st.size };
}

export const MAX_KEPT_BYTES = 50 * 1024 * 1024;

/** Copies a pinned file to <agent>/kept/ (spec 10.1 step 2). */
export async function keepCopy(
  real: string,
  agentDir: string,
  itemId: string,
): Promise<{ path: string; copiedAt: string }> {
  const dir = join(agentDir, "kept");
  await mkdir(dir, { recursive: true });
  const dest = join(dir, `${itemId}-${basename(real)}`);
  const tmp = `${dest}.tmp-${process.pid}`;
  await copyFile(real, tmp);
  await rename(tmp, dest);
  return { path: dest, copiedAt: new Date().toISOString() };
}

export const fileIcon = (label: string): string => {
  const ext = label.toLowerCase().split(".").pop() ?? "";
  if (["png", "jpg", "jpeg", "gif", "webp", "svg"].includes(ext)) return "image";
  if (["csv", "xlsx", "xls", "ods", "tsv"].includes(ext)) return "table";
  if (["md", "txt", "pdf", "doc", "docx", "rtf", "html"].includes(ext)) return "document";
  if (["ts", "tsx", "js", "py", "json", "sh", "rb", "go", "rs"].includes(ext)) return "code";
  return "other";
};

/**
 * Files whose workspace was retired and that have no kept copy are missing
 * (10.1). `environmentId` null: every workspace file (the agent is archived).
 */
export function markMissing(file: ArtifactsJson, environmentId: string | null): boolean {
  let changed = false;
  for (const a of file.items) {
    if (a.kind !== "file" || a.kept || a.missing || a.target?.kind !== "workspace") continue;
    if (environmentId !== null && a.target.environmentId !== environmentId) continue;
    a.missing = true;
    changed = true;
  }
  return changed;
}
