// AGT-459 (Security, high): a file named on the CLI (`routine update --brief-file`,
// `routine add --file`) is read by the plugin server, outside every sandbox. From an
// agent's own thread it may come only from that thread's workspace, its thread storage
// or the agent's access folder; from anywhere it must be a regular file under a cap,
// read with a bounded read so /dev/zero or a growing file cannot exhaust memory.

import { constants } from "node:fs";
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

/** The folders an agent's own thread may name a file in: its own, never the target's. */
async function threadRoots(rt: Runtime, threadId: string, home: string): Promise<string[]> {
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
  const own = threadAgent(rt, threadId).agent;
  const access = own ? rt.store.get(own)?.agent.accessFolder?.path : null;
  if (access) roots.push(access);
  const homeReal = await canonical(home);
  const real: string[] = [];
  for (const r of roots) {
    const c = await canonical(r);
    if (c && c !== "/" && c !== homeReal) real.push(c);
  }
  return real;
}

/** A text file named on the CLI, under the checks of `readCliBytes`. */
export async function readCliFile(...args: Parameters<typeof readCliBytes>): Promise<string> {
  return (await readCliBytes(...args)).bytes.toString("utf8");
}

/**
 * Read a file named on the CLI. `threadId` is the caller's thread (absent from a
 * terminal). From an agent's thread the folder check comes first, with one refusal, so
 * the thread cannot learn whether, or as what, a path exists elsewhere on the server.
 */
export async function readCliBytes(
  rt: Runtime,
  threadId: string | undefined,
  file: string,
  maxBytes: number,
  opts: { home?: string; scoped?: boolean } = {},
): Promise<{ path: string; bytes: Buffer }> {
  const refuse = (why: string, code = "refused") =>
    new PluginCliError(`Not read: ${file}: ${why}`, { code });
  const tooLarge = () => refuse(`larger than ${Math.round(maxBytes / 1024)} KB`, "too_large");
  // The plugin server reads the file, from its own folder: a relative path would miss.
  if (!isAbsolute(file))
    throw new PluginCliError(`Give the file as an absolute path: ${file}`, { code: "usage" });
  const real = await canonical(file);
  if (threadId && (opts.scoped || pluginThread(rt, threadId))) {
    const roots = await threadRoots(rt, threadId, opts.home ?? homedir());
    const store = await canonical(rt.store.root);
    const inside = (root: string) => !!real && (real === root || real.startsWith(`${root}/`));
    if (!real || !roots.some(inside) || (store && inside(store)))
      throw refuse("from an agent's thread, only a file in its workspace or thread storage");
  }
  if (!real) throw refuse("not found", "file_unreadable");
  const st = await stat(real).catch(() => null);
  if (!st?.isFile()) throw refuse("not a regular file");
  if (st.size > maxBytes) throw tooLarge();
  if (basename(real).startsWith(".env")) throw refuse("this file is not read");
  // No link followed, no wait on a FIFO swapped in since the stat; then the same file.
  const fh = await open(real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const now = await fh.stat();
    if (!now.isFile() || now.ino !== st.ino || now.dev !== st.dev)
      throw refuse("the file changed while it was read");
    // A bounded read: the file may have grown since the stat.
    const buf = Buffer.alloc(maxBytes + 1);
    let n = 0;
    while (n <= maxBytes) {
      const { bytesRead } = await fh.read(buf, n, maxBytes + 1 - n, n);
      if (!bytesRead) break;
      n += bytesRead;
    }
    if (n > maxBytes) throw tooLarge();
    return { path: real, bytes: buf.subarray(0, n) };
  } finally {
    await fh.close();
  }
}
