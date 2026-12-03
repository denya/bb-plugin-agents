// AGT-344: a file chip whose target is a folder on the plugin's own host. BB's
// FileLink and its external open do nothing for a folder, so the plugin marks
// such records (`dir: true`) when the chat is read, and opens a folder in
// Finder through its own RPC. The path always comes from the stored record,
// never from the client; nothing is ever executed: a package (an .app and the
// like) is only revealed in its parent folder.
import { execFile } from "node:child_process";
import { statSync } from "node:fs";
import { basename, isAbsolute } from "node:path";
import type { Runtime } from "./runtime.ts";
import type { FileLinkRecord, PublicEntry } from "./types.ts";

type HostRecord = Extract<FileLinkRecord, { target: unknown }>;

/** Folders macOS treats as one item (opening one would launch or install it). */
const PACKAGE =
  /\.(app|appex|bundle|framework|kext|mpkg|pkg|plugin|prefpane|qlgenerator|saver|service|workflow|xpc)$/i;

const TTL = 60_000;
const kinds = new Map<string, { dir: boolean; at: number }>();

/** Whether `path` is a folder now (cached for a minute; a missing path is not). */
export function isFolder(path: string, now = Date.now()): boolean {
  const hit = kinds.get(path);
  if (hit && now - hit.at < TTL) return hit.dir;
  let dir = false;
  try {
    dir = statSync(path).isDirectory();
  } catch {
    dir = false;
  }
  if (kinds.size > 2000) kinds.clear();
  kinds.set(path, { dir, at: now });
  return dir;
}

export function forgetFolderKinds(): void {
  kinds.clear();
}

const localHost = (rt: Runtime, r: FileLinkRecord): r is HostRecord =>
  "target" in r &&
  r.target.kind === "host" &&
  !!rt.primaryHostId &&
  r.target.hostId === rt.primaryHostId &&
  isAbsolute(r.target.path);

/** Entries with their folder chips marked, records stored before this included. */
export function withFolderMarks(rt: Runtime, entries: PublicEntry[]): PublicEntry[] {
  return entries.map((e) => {
    const files = (e as { files?: FileLinkRecord[] }).files;
    if (!files?.length) return e;
    let changed = false;
    const marked = files.map((f) => {
      if (!localHost(rt, f) || !isFolder(f.target.path)) return f;
      changed = true;
      return { ...f, dir: true as const };
    });
    return changed ? ({ ...e, files: marked } as PublicEntry) : e;
  });
}

export type Exec = (file: string, args: string[]) => Promise<void>;

const run: Exec = (file, args) =>
  new Promise((resolve, reject) =>
    execFile(file, args, { timeout: 10_000 }, (err) => (err ? reject(err) : resolve())),
  );

/** The `open` arguments: a plain folder opens in Finder; a package is only revealed. */
export function openArgs(path: string): string[] {
  return PACKAGE.test(basename(path)) ? ["-R", path] : ["-a", "Finder", path];
}

/** files.openFolder: a folder chip of a stored entry opens in Finder on this host. */
export async function openFolder(
  rt: Runtime,
  input: { slug: string; entry: string; path: string },
  opts: { exec?: Exec; platform?: string } = {},
): Promise<{ opened: boolean; why?: string }> {
  const e = rt.store.view(input.slug).find((x) => x.id === input.entry);
  const files = (e as { files?: FileLinkRecord[] } | undefined)?.files ?? [];
  const same = files.filter(
    (f): f is HostRecord =>
      "target" in f && f.target.kind === "host" && f.target.path === input.path,
  );
  const rec = same.find((f) => localHost(rt, f)) ?? same[0];
  if (!rec) return { opened: false, why: "no such folder in this message" };
  if (!localHost(rt, rec)) return { opened: false, why: "the folder is on another computer" };
  if ((opts.platform ?? process.platform) !== "darwin")
    return { opened: false, why: "opening folders works on macOS only" };
  kinds.delete(rec.target.path);
  if (!isFolder(rec.target.path)) return { opened: false, why: "not a folder (moved or gone?)" };
  try {
    await (opts.exec ?? run)("/usr/bin/open", openArgs(rec.target.path));
    return { opened: true };
  } catch (err) {
    return { opened: false, why: (err as Error).message.slice(0, 200) };
  }
}
