// AGT-509: the quick Telegram stream's watch list comes from the probes.
// The plugin writes `live-watch.json` next to each account's imported/latest.db:
// the union of the chats every probe of every agent watches on that archive.
// The stream receiver (scripts/telegram-probe-stream.py) reads it and
// reconnects when it changes, so a chat added to a probe or to its list file
// joins the stream without anyone editing the stream configuration.
//
// «Private chats except a list» is not enumerated: `dm: true` asks the emitter
// to pass every private chat except `dmExcept`, so the first message of a new
// private chat is streamed too.

import { constants } from "node:fs";
import { open, readFile, rename, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { CHAT_ID, readTgList, type TgSource } from "./probe-sources.ts";

export const TG_WATCH_FILE = "live-watch.json";

export interface TgWatch {
  /** Chats watched by id (`chatIds` and list files). */
  chats: string[];
  /** Every private chat, except `dmExcept`, is watched too. */
  dm: boolean;
  /** Private chats left out of `dm` (only those excluded by every such probe). */
  dmExcept: string[];
}

/** One Telegram source of a probe, with the folder its list files are relative to. */
export interface TgWatchEntry {
  source: TgSource;
  agentDir: string;
}

export const tgWatchPath = (archivePath: string) => join(dirname(archivePath), TG_WATCH_FILE);

const sorted = (ids: Iterable<string>) =>
  [...new Set(ids)].filter((id) => CHAT_ID.test(id)).sort((a, b) => a.localeCompare(b));

/**
 * The watch list per archive path. An archive whose list file cannot be read
 * is left out (its file stays as it was), so a passing read error never
 * shrinks the stream.
 */
export async function buildTgWatch(
  entries: TgWatchEntry[],
  readList: (relative: string, agentDir: string) => Promise<string[]> = readTgList,
): Promise<Map<string, TgWatch>> {
  const acc = new Map<string, { chats: Set<string>; except: Set<string>[]; broken: boolean }>();
  for (const { source, agentDir } of entries) {
    let a = acc.get(source.path);
    if (!a) {
      a = { chats: new Set(), except: [], broken: false };
      acc.set(source.path, a);
    }
    for (const id of source.chatIds) a.chats.add(String(id));
    const sel = source.chats;
    if (!sel) continue;
    try {
      if ("list" in sel) for (const id of await readList(sel.list, agentDir)) a.chats.add(id);
      else a.except.push(new Set(sel.exclude ? await readList(sel.exclude, agentDir) : []));
    } catch {
      a.broken = true;
    }
  }
  const out = new Map<string, TgWatch>();
  for (const [path, a] of acc) {
    if (a.broken) continue;
    const [first, ...rest] = a.except;
    const except = first ? [...first].filter((id) => rest.every((set) => set.has(id))) : [];
    out.set(path, { chats: sorted(a.chats), dm: a.except.length > 0, dmExcept: sorted(except) });
  }
  return out;
}

/** Writes the watch file (0600, atomic) when its content changed; true when written. */
export async function writeTgWatch(archivePath: string, watch: TgWatch): Promise<boolean> {
  const path = tgWatchPath(archivePath);
  const text = `${JSON.stringify(watch)}\n`;
  const old = await readFile(path, "utf8").catch(() => null);
  if (old === text) return false;
  const tmp = `${path}.${process.pid}.next`;
  const handle = await open(
    tmp,
    constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await handle.chmod(0o600);
    await handle.writeFile(text, "utf8");
  } finally {
    await handle.close();
  }
  try {
    await rename(tmp, path);
  } catch (err) {
    await unlink(tmp).catch(() => {});
    throw err;
  }
  return true;
}
