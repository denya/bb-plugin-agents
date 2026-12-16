// B-204 (AGT-181): Telegram probes wake within about a minute. An optional
// writer outside this plugin appends one line
// per new incoming message to `live-ids.log` next to each account's
// imported/latest.db: `rowid|chat_id|message_id|ISO date`. Ids and dates only,
// never text. The plugin watches that file like the WhatsApp store.
//
// Rules: a live row is untrusted (strict regex); it only makes its probes due
// and joins `fresh`; it never raises the cursor (archive rows do). No file =
// the feature is off. A file whose mtime is older than 10 min = the stream is
// down; the 5-min archive snapshot keeps working as before.

import { constants, type FSWatcher, watch } from "node:fs";
import { open, stat } from "node:fs/promises";
import { dirname, join } from "node:path";

export const TG_LIVE_FILE = "live-ids.log";
export const TG_LIVE_TEXT_FILE = "live-msgs.jsonl";
export const TG_LIVE_DEBOUNCE_MS = 10_000;
export const TG_LIVE_MIN_READ_MS = 60_000;
export const TG_LIVE_MAX_ROWS = 500;
export const TG_LIVE_DEAD_MS = 10 * 60_000;
/** The first read of a file takes only its tail. */
const FIRST_READ_BYTES = 64 * 1024;
const MAX_LINE = 120;
const LINE =
  /^(\d{1,20})\|(-?\d{1,20})\|(\d{1,20})\|(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?(?:Z|[+-]\d\d:\d\d))(?:\|([01]))?$/;

export interface LiveRow {
  chat: string;
  msg: string;
  /** message_date in ms. */
  at: number;
  out?: boolean;
}

/** The live file of an archive path (…/imported/latest.db → …/imported/live-ids.log). */
export const tgLivePath = (archivePath: string) => join(dirname(archivePath), TG_LIVE_FILE);

/** Strict parse: anything but `rowid|chat_id|message_id|ISO date` is dropped. */
export function parseLiveLines(text: string): LiveRow[] {
  const out: LiveRow[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.length > MAX_LINE) continue;
    const m = LINE.exec(line);
    if (!m) continue;
    const at = Date.parse(m[4] as string);
    if (!Number.isFinite(at)) continue;
    out.push({
      chat: m[2] as string,
      msg: m[3] as string,
      at,
      ...(m[5] ? { out: m[5] === "1" } : {}),
    });
  }
  return out;
}

interface FileState {
  offset: number;
  ino: number;
  /** `chat|msg` → row, oldest first. */
  rows: Map<string, LiveRow>;
  partial: string;
}

const files = new Map<string, FileState>();
const watchers = new Map<string, FSWatcher>();
const timers = new Map<string, ReturnType<typeof setTimeout>>();
/** Archive path → when the live file last grew (after the debounce). */
const changed = new Map<string, number>();
/** Archive path → the live file's size at the last event. */
const sizes = new Map<string, number>();

/** Arms a folder watch for one archive's live file; called every tick (re-arms a closed one). */
export function watchTgLive(
  archivePath: string,
  clock: () => number = Date.now,
  onChange?: () => void,
): void {
  const dir = dirname(archivePath);
  if (watchers.has(dir)) return;
  try {
    const w = watch(dir, (_type, file) => {
      if (
        onChange &&
        (!file || String(file) === "latest.db" || String(file) === TG_LIVE_TEXT_FILE)
      ) {
        onChange();
        return;
      }
      if (file && String(file) !== TG_LIVE_FILE) return;
      // A heartbeat only touches the file: only growth (a new line) counts.
      stat(tgLivePath(archivePath))
        .then((st) => {
          const was = sizes.get(archivePath);
          sizes.set(archivePath, st.size);
          if (was !== undefined && st.size <= was) return;
          if (onChange) {
            onChange();
            return;
          }
          clearTimeout(timers.get(archivePath));
          const t = setTimeout(() => changed.set(archivePath, clock()), TG_LIVE_DEBOUNCE_MS);
          t.unref?.();
          timers.set(archivePath, t);
        })
        .catch(() => undefined);
    });
    w.on("error", () => {
      w.close();
      watchers.delete(dir);
    });
    w.unref?.();
    watchers.set(dir, w);
  } catch {
    // No folder (yet): the next tick tries again; the snapshot still works.
  }
}

interface LiveText {
  rowid: string;
  chat: string;
  msg: string;
  at: string;
  from: string;
  out: boolean;
  /** Attachment type, "" for none. A row of an older writer has no key and is not used. */
  media: string;
  text: string;
}

/** AGT-560: the attachment type of an archive or live row; "" for none or an unsafe value. */
const tgMedia = (media: unknown): string =>
  typeof media === "string" && media !== "none" && /^[A-Za-z0-9_-]{1,32}$/.test(media) ? media : "";

/** The text a classifier reads: live and archive rows get the same attachment label. */
export function tgText(media: unknown, text: string): string {
  const kind = tgMedia(media);
  return kind ? `[attachment: ${kind}] ${text}` : text;
}

export function parseLiveTexts(
  text: string,
  requested: ReadonlyMap<string, number>,
): Map<string, LiveText> {
  const found = new Map<string, LiveText>();
  for (const line of text.split("\n")) {
    if (!line || line.length > 26_000) continue;
    try {
      const row = JSON.parse(line) as Partial<LiveText> | null;
      if (
        !row ||
        typeof row.rowid !== "string" ||
        !/^\d{1,20}$/.test(row.rowid) ||
        typeof row.chat !== "string" ||
        !/^-?\d{1,20}$/.test(row.chat) ||
        typeof row.msg !== "string" ||
        !/^\d{1,20}$/.test(row.msg) ||
        typeof row.at !== "string" ||
        typeof row.from !== "string" ||
        row.from.length > 200 ||
        typeof row.out !== "boolean" ||
        typeof row.media !== "string" ||
        row.media !== tgMedia(row.media) ||
        typeof row.text !== "string" ||
        row.text.length > 4000
      )
        continue;
      const id = `${row.chat}|${row.msg}`;
      const time = Date.parse(row.at);
      if (Number.isFinite(time) && requested.get(id) === time) found.set(id, row as LiveText);
    } catch {
      // The writer may still be appending its last row.
    }
  }
  return found;
}

/** Read private writer output only for ids already observed in this archive's id stream. */
export async function readTgLiveTexts(archivePath: string, requested: ReadonlyMap<string, number>) {
  try {
    const file = await open(
      join(dirname(archivePath), TG_LIVE_TEXT_FILE),
      constants.O_RDONLY | constants.O_NOFOLLOW,
    );
    try {
      const info = await file.stat();
      const limit = 5 * 1024 * 1024;
      if (!info.isFile() || (info.mode & 0o077) !== 0 || info.size > limit)
        return new Map<string, LiveText>();
      const buffer = Buffer.alloc(info.size);
      const { bytesRead } = await file.read(buffer, 0, info.size, 0);
      return parseLiveTexts(buffer.subarray(0, bytesRead).toString("utf8"), requested);
    } finally {
      await file.close();
    }
  } catch {
    return new Map<string, LiveText>();
  }
}

/** Test seam and shutdown. */
export function stopTgWatches(): void {
  for (const w of watchers.values()) w.close();
  for (const t of timers.values()) clearTimeout(t);
  watchers.clear();
  timers.clear();
  changed.clear();
  sizes.clear();
  files.clear();
}

/** Test seam: the live file of this archive changed at this time. */
export function noteTgLive(archivePath: string, at: number): void {
  changed.set(archivePath, at);
}

/** Whether a change of the live file makes a probe with this archive due now. */
export function tgLiveDue(archivePath: string, last: number | null, now: number): boolean {
  const at = changed.get(archivePath);
  if (at === undefined) return false;
  return last === null || (at > last && now - last >= TG_LIVE_MIN_READ_MS);
}

/**
 * Reads what was appended to the live file since the last read and returns the
 * rows held in memory for this archive. A missing file gives none; a shrink or
 * a new inode starts again from 0; the first read takes the last 64 KB.
 */
export async function loadTgLive(archivePath: string): Promise<LiveRow[]> {
  const path = tgLivePath(archivePath);
  let st: Awaited<ReturnType<typeof stat>>;
  try {
    st = await stat(path);
  } catch {
    files.delete(archivePath);
    return [];
  }
  let f = files.get(archivePath);
  if (!f) {
    f = {
      offset: Math.max(0, st.size - FIRST_READ_BYTES),
      ino: st.ino,
      rows: new Map(),
      partial: "",
    };
    files.set(archivePath, f);
  }
  if (st.ino !== f.ino || st.size < f.offset) {
    f.offset = 0;
    f.ino = st.ino;
    f.partial = "";
  }
  if (st.size > f.offset) {
    const len = Math.min(st.size - f.offset, 1024 * 1024);
    const fh = await open(path, "r");
    try {
      const buf = Buffer.alloc(len);
      const { bytesRead } = await fh.read(buf, 0, len, f.offset);
      f.offset += bytesRead;
      const text = f.partial + buf.subarray(0, bytesRead).toString("utf8");
      const cut = text.lastIndexOf("\n");
      f.partial = cut < 0 ? text.slice(-MAX_LINE) : text.slice(cut + 1).slice(-MAX_LINE);
      for (const r of parseLiveLines(cut < 0 ? "" : text.slice(0, cut))) {
        const k = `${r.chat}|${r.msg}`;
        f.rows.delete(k);
        f.rows.set(k, r);
      }
      while (f.rows.size > TG_LIVE_MAX_ROWS) f.rows.delete(f.rows.keys().next().value as string);
    } finally {
      await fh.close();
    }
  }
  return [...f.rows.values()];
}

/** Drops live rows the archive now holds (its highest message_id per chat is at or above them). */
export function pruneTgLive(archivePath: string, archiveMax: Record<string, string>): void {
  const f = files.get(archivePath);
  if (!f) return;
  for (const [k, r] of f.rows) {
    const m = archiveMax[r.chat];
    if (m !== undefined && Number(m) >= Number(r.msg)) f.rows.delete(k);
  }
}

/** The live stream's state for one archive: off (no file), up, or down (no heartbeat for 10 min). */
export async function tgLiveHealth(
  archivePath: string,
  now: number,
): Promise<{ state: "off" } | { state: "up" | "down"; ageMin: number }> {
  try {
    const st = await stat(tgLivePath(archivePath));
    const age = now - st.mtimeMs;
    return { state: age > TG_LIVE_DEAD_MS ? "down" : "up", ageMin: Math.round(age / 60_000) };
  } catch {
    return { state: "off" };
  }
}
