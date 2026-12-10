// AGT-459 (Security, high): a file named on the CLI (`routine update --brief-file`,
// `routine add --file`) is read by the plugin server, outside every sandbox. From an
// agent's own thread it may come only from that thread's workspace, its thread storage
// or the agent's access folder; from anywhere it must be a regular file under a cap,
// read with a bounded read so /dev/zero or a growing file cannot exhaust memory.

import { open, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import { PluginCliError } from "@get-bb/plugin-sdk";
import { pluginThread } from "./routines.ts";
import type { Runtime } from "./runtime.ts";
import { threadAgent } from "./threadAgent.ts";

export const BRIEF_FILE_MAX_BYTES = 16 * 1024;
export const SPEC_FILE_MAX_BYTES = 256 * 1024;

async function canonical(p: string): Promise<string | null> {
  try {
    return await realpath(resolve(p));
  } catch {
    return null;
  }
}

/** The folders an agent's own thread may name a file in. */
async function threadRoots(
  rt: Runtime,
  threadId: string,
  slug: string | null,
  home: string,
): Promise<string[]> {
  const roots: string[] = [join(home, ".bb", "thread-storage", threadId)];
  const t = (await rt.sdk.threads.get({ threadId }).catch(() => null)) as {
    environmentId?: string | null;
  } | null;
  if (t?.environmentId) {
    const env = (await rt.sdk.environments
      ?.get({ environmentId: t.environmentId })
      .catch(() => null)) as { path?: string | null; hostId?: string | null } | null;
    const local = !env?.hostId || !rt.primaryHostId || env.hostId === rt.primaryHostId;
    if (env?.path && local) roots.push(env.path);
  }
  const owner = slug ?? threadAgent(rt, threadId).agent;
  const access = owner ? rt.store.get(owner)?.agent.accessFolder?.path : null;
  if (access) roots.push(access);
  const real: string[] = [];
  for (const r of roots) {
    const c = await canonical(r);
    if (c && c !== "/" && c !== (await canonical(home))) real.push(c);
  }
  return real;
}

/**
 * Read a text file named on the CLI. `threadId` is the caller's thread (absent from a
 * terminal); `slug` is the agent the command changes, whose access folder counts too.
 */
export async function readCliFile(
  rt: Runtime,
  threadId: string | undefined,
  slug: string | null,
  file: string,
  maxBytes: number,
  opts: { home?: string } = {},
): Promise<string> {
  const refuse = (why: string, code = "refused") =>
    new PluginCliError(`Not read: ${file}: ${why}`, { code });
  // The plugin server reads the file, from its own folder: a relative path would miss.
  if (!isAbsolute(file))
    throw new PluginCliError(`Give the file as an absolute path: ${file}`, { code: "usage" });
  const real = await canonical(file);
  if (!real) throw refuse("not found", "file_unreadable");
  const st = await stat(real).catch(() => null);
  if (!st?.isFile()) throw refuse("not a regular file");
  if (st.size > maxBytes)
    throw refuse(`larger than ${Math.round(maxBytes / 1024)} KB`, "too_large");
  if (basename(real).startsWith(".env")) throw refuse("this file is not read");
  const inside = (root: string) => real === root || real.startsWith(`${root}/`);
  const store = await canonical(rt.store.root);
  if (threadId && pluginThread(rt, threadId)) {
    const roots = await threadRoots(rt, threadId, slug, opts.home ?? homedir());
    if (!roots.some(inside))
      throw refuse("from an agent's thread, only a file in its workspace or thread storage");
    if (store && inside(store)) throw refuse("this file is not read");
  }
  // A bounded read: the file may have grown or been swapped since the stat.
  const fh = await open(real, "r");
  try {
    const buf = Buffer.alloc(maxBytes + 1);
    let n = 0;
    while (n <= maxBytes) {
      const { bytesRead } = await fh.read(buf, n, maxBytes + 1 - n, n);
      if (!bytesRead) break;
      n += bytesRead;
    }
    if (n > maxBytes) throw refuse(`larger than ${Math.round(maxBytes / 1024)} KB`, "too_large");
    return buf.subarray(0, n).toString("utf8");
  } finally {
    await fh.close();
  }
}
