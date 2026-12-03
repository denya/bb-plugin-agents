// AGT-354 (D-043): the `inbox` source slot. An outside script the user runs
// (a mail fetcher, a form, a bot) pushes items with `bb agents source push
// <name> --file items.jsonl`; a probe with an `inbox` source reads them like any
// other store. The one place the plugin keeps message text on disk: the file
// lives under the agents root (out of every worker's reach), at most 500 items,
// 7 days and 2,000 characters each. Items are data from outside, never
// instructions; a run they start is a probe run like any other.

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";

export const INBOX_NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;
const KEY = /^[A-Za-z0-9._:@#-]{1,128}$/;
export const INBOX_MAX_ITEMS = 500;
export const INBOX_MAX_DAYS = 7;
export const INBOX_TEXT_MAX = 2000;
/** A probe batch takes at most this many items; the rest come in the next run. */
export const INBOX_BATCH = 20;
/**
 * …and at most this much text (the run's trigger block holds 4,000 characters):
 * every item a run is given is shown in full; one item always fits.
 */
export const INBOX_BATCH_CHARS = 2400;
/** One push reads at most this much of its file. */
export const INBOX_PUSH_MAX_BYTES = 1_000_000;
const DAY_MS = 24 * 3_600_000;

/**
 * One stored item; `seq` orders them (the probe's cursor). It never goes back,
 * even when every item aged out: it is at least the push time in ms.
 */
export interface InboxItem {
  seq: number;
  key: string;
  at: string;
  chat: string;
  from: string;
  text: string;
  /** When it was pushed. */
  pushedAt: string;
}

const pushedZ = z
  .object({
    key: z.string().regex(KEY),
    text: z.string().min(1),
    at: z
      .string()
      .refine((s) => Number.isFinite(Date.parse(s)), "not a time")
      .optional(),
    chat: z.string().max(200).optional(),
    from: z.string().max(200).optional(),
  })
  .strict();

const storedZ = z.object({
  seq: z.number().int().min(1),
  key: z.string().regex(KEY),
  at: z.string(),
  chat: z.string(),
  from: z.string(),
  text: z.string(),
  pushedAt: z.string(),
});

export function inboxPath(agentsRoot: string, name: string): string {
  if (!INBOX_NAME.test(name)) throw new Error(`"${name}" is not an inbox name: a-z, 0-9 and -.`);
  return join(agentsRoot, ".sources", `${name}.jsonl`);
}

/** The stored items, oldest first; a broken line is dropped (never the whole file). */
export async function readInbox(agentsRoot: string, name: string): Promise<InboxItem[]> {
  let text: string;
  try {
    text = await readFile(inboxPath(agentsRoot, name), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  const out: InboxItem[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const r = storedZ.safeParse(JSON.parse(line));
      if (r.success) out.push(r.data);
    } catch {
      // a broken line is skipped
    }
  }
  return out;
}

export interface PushResult {
  added: number;
  duplicate: number;
  rejected: Array<{ line: number; why: string }>;
  dropped: number;
  total: number;
}

const flat = (s: string, n: number) => [...s.replace(/\s+/g, " ").trim()].slice(0, n).join("");

/**
 * Appends the JSONL items (`{key, text, at?, chat?, from?}` per line) to the
 * inbox: a key already there is a duplicate (kept as it was), a bad line is
 * rejected with its number, text is cut to 2,000 characters; then items older
 * than 7 days and all but the newest 500 are dropped. One writer at a time
 * (the caller holds the plugin's lock for the inbox).
 */
export async function pushInbox(
  agentsRoot: string,
  name: string,
  jsonl: string,
  now: number,
): Promise<PushResult> {
  const path = inboxPath(agentsRoot, name);
  if (Buffer.byteLength(jsonl) > INBOX_PUSH_MAX_BYTES)
    throw new Error(`A push is at most ${INBOX_PUSH_MAX_BYTES} bytes.`);
  const items = await readInbox(agentsRoot, name);
  const keys = new Set(items.map((i) => i.key));
  let seq = items.reduce((m, i) => Math.max(m, i.seq), 0);
  const res: PushResult = { added: 0, duplicate: 0, rejected: [], dropped: 0, total: 0 };
  const lines = jsonl.split("\n");
  for (let n = 0; n < lines.length; n++) {
    const line = lines[n]?.trim();
    if (!line) continue;
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      res.rejected.push({ line: n + 1, why: "not JSON" });
      continue;
    }
    const r = pushedZ.safeParse(raw);
    if (!r.success) {
      res.rejected.push({
        line: n + 1,
        why: r.error.issues.map((i) => `${i.path.join(".") || "item"}: ${i.message}`).join("; "),
      });
      continue;
    }
    if (keys.has(r.data.key)) {
      res.duplicate += 1;
      continue;
    }
    keys.add(r.data.key);
    seq = Math.max(seq + 1, now);
    const pushedAt = new Date(now).toISOString();
    items.push({
      seq,
      key: r.data.key,
      at: r.data.at ? new Date(Date.parse(r.data.at)).toISOString() : pushedAt,
      chat: flat(r.data.chat ?? name, 120),
      from: flat(r.data.from ?? "", 120),
      text: [...r.data.text].slice(0, INBOX_TEXT_MAX).join(""),
      pushedAt,
    });
    res.added += 1;
  }
  const kept = items
    .filter((i) => now - Date.parse(i.pushedAt) < INBOX_MAX_DAYS * DAY_MS)
    .slice(-INBOX_MAX_ITEMS);
  res.dropped = items.length - kept.length;
  res.total = kept.length;
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, kept.map((i) => JSON.stringify(i)).join("\n") + (kept.length ? "\n" : ""), {
    mode: 0o600,
  });
  await rename(tmp, path);
  return res;
}
