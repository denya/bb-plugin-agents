// AGT-561 (D-132): the page images of an independent check. A scan cannot be
// compared on its recognised text alone, so a step may carry its pages: checked
// and hashed when the step is registered, hashed again before they leave. They
// reach the verifier as BB attachments, and it may open those copies and nothing else.

import { realpathSync } from "node:fs";
import { open, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { readCliBytes } from "./briefFile.ts";
import { sha256 } from "./ids.ts";
import type { Runtime } from "./runtime.ts";
import type { EventRowLike } from "./turns.ts";

const MB = 1024 * 1024;
export const MAX_PAGES = 20;
export const MAX_PAGE_BYTES = 5 * MB;
export const MAX_PAGES_BYTES = 40 * MB;
/** A check with pages reads them one by one; its own limit, also the step's lease. */
export const PAGES_TIMEOUT_SEC = 240;

export const pageFile = z
  .object({ path: z.string().min(1), sha256: z.string().regex(/^[a-f0-9]{64}$/) })
  .strict();
export type PageFile = z.infer<typeof pageFile>;
export type Page = { bytes: Buffer; ext: "png" | "jpg" | "webp" };

/**
 * Providers whose checks were tried live with page images (AGT-561, AGT-594).
 * `opens`: the model gets the path and opens the page with Read, so every page it
 * opened is on record; otherwise the image itself is in the model's input.
 * Verified live: claude-code (16.12.2026, opens: true), codex (16.12.2026, opens: false),
 * antigravity-plus gemini-4-neon & gemini-helium (21.12.2026, opens: false).
 */
export const PAGE_PROVIDERS: Record<string, { opens: boolean }> = {
  "claude-code": { opens: true },
  codex: { opens: false },
  "antigravity-plus": { opens: false },
};

/**
 * The fingerprint of a step's material. With pages: sha256 of the canonical JSON
 * `{"evidence":…,"files":[sha256…]}` (no spaces, non-ASCII as is, pages in order).
 * The caller's script computes the same value: the vector in checkPages.test.ts is shared.
 */
export function stepInput(evidence: string, files?: readonly { sha256: string }[]): string {
  return files?.length
    ? sha256(JSON.stringify({ evidence, files: files.map((f) => f.sha256) }))
    : sha256(evidence);
}

/** The type by content, never by name. */
export function imageType(b: Buffer): Page["ext"] | null {
  if (b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])))
    return "png";
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "jpg";
  if (b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP")
    return "webp";
  return null;
}

/** Registration: each page is a real image in the caller's own folders, as hashed and within the limits. */
export async function checkPages(
  rt: Runtime,
  threadId: string,
  files: readonly PageFile[],
  opts: { home?: string } = {},
): Promise<PageFile[]> {
  if (files.length > MAX_PAGES)
    throw new Error(`Too many pages: ${files.length}, at most ${MAX_PAGES} for one check.`);
  let total = 0;
  const out: PageFile[] = [];
  for (const f of files) {
    const { path, bytes } = await readCliBytes(rt, threadId, f.path, MAX_PAGE_BYTES, {
      ...opts,
      scoped: true,
    });
    if (!imageType(bytes)) throw new Error(`Not a PNG, JPEG or WebP image: ${f.path}`);
    if (sha256(bytes) !== f.sha256) throw new Error(`The file does not match its hash: ${f.path}`);
    total += bytes.length;
    if (total > MAX_PAGES_BYTES)
      throw new Error(`The pages are over ${MAX_PAGES_BYTES / MB} MB together, at: ${f.path}`);
    out.push({ path, sha256: f.sha256 });
  }
  return out;
}

/**
 * Before a run: the same bytes as registered, or null. What is hashed here is what is
 * sent, so a file swapped later changes nothing.
 */
export async function loadPages(files: readonly PageFile[]): Promise<Page[] | null> {
  const out: Page[] = [];
  for (const f of files) {
    try {
      // The registered path was already canonical: a link put there since is refused.
      if (realpathSync(f.path) !== f.path) return null;
      const fh = await open(f.path, "r");
      try {
        const st = await fh.stat();
        if (!st.isFile() || st.size > MAX_PAGE_BYTES) return null;
        const bytes = await fh.readFile();
        const ext = imageType(bytes);
        if (!ext || sha256(bytes) !== f.sha256) return null;
        out.push({ bytes, ext });
      } finally {
        await fh.close();
      }
    } catch {
      return null;
    }
  }
  return out;
}

/** Where BB keeps its data: attachments and each thread's storage. */
const bbDir = (home?: string) =>
  home ? join(home, ".bb") : (process.env.BB_DATA_DIR ?? join(homedir(), ".bb"));

type Item = { type?: string; path?: unknown; cmd?: unknown };

/**
 * The copies of the pages in a verifier's own thread, as BB recorded them in the
 * request the plugin sent. Read from the events, so it holds after a reload.
 */
export function attachedPages(
  rows: readonly EventRowLike[],
  threadId: string,
  home?: string,
): Set<string> {
  const dir = join(bbDir(home), "thread-storage", threadId, "Attachments");
  const request = rows.find((r) => r.type === "client/turn/requested");
  const input = (request?.data as { input?: { type?: string; path?: unknown }[] } | undefined)
    ?.input;
  return new Set(
    (input ?? [])
      .filter((i) => i.type === "localImage" && typeof i.path === "string")
      .map((i) => i.path as string)
      .filter((name) => name !== "" && !name.includes("/") && !name.startsWith("."))
      .map((name) => join(dir, name)),
  );
}

/**
 * The check is over: its copies of the pages go. BB has no call for it, so they are
 * removed where it keeps them (the upload, and the thread's own copy). Only names BB
 * gave to this plugin's uploads; a copy that is not there is no error.
 */
export async function dropCopies(
  names: Iterable<string>,
  projectId: string | null,
  threadId: string | null,
  home?: string,
): Promise<void> {
  for (const name of names) {
    if (!/^page-\d{1,2}[\w-]*\.(png|jpe?g|webp)$/.test(name)) continue;
    if (projectId)
      await unlink(join(bbDir(home), "attachments", projectId, name)).catch(() => undefined);
    if (threadId)
      await unlink(join(bbDir(home), "thread-storage", threadId, "Attachments", name)).catch(
        () => undefined,
      );
  }
}

/** Narrows B-194 for a step with pages only: a plain read of one of its own copies. */
export function opensPage(item: Item, pages: ReadonlySet<string>): boolean {
  if (item.type !== "imageView" && item.type !== "fileRead") return false;
  if (item.cmd !== undefined || typeof item.path !== "string" || !pages.has(item.path))
    return false;
  try {
    const dir = item.path.slice(0, item.path.lastIndexOf("/"));
    return realpathSync(item.path) === join(realpathSync(dir), item.path.slice(dir.length + 1));
  } catch {
    return false;
  }
}

/** How many of the pages the model has really seen: BB reports a page read as `imageView`. */
export function pagesOpened(rows: readonly EventRowLike[], pages: ReadonlySet<string>): number {
  const seen = new Set<string>();
  for (const r of rows) {
    if (r.type !== "item/completed") continue;
    const item = (r.data as { item?: Item } | undefined)?.item;
    if (item?.type === "imageView" && opensPage(item, pages)) seen.add(item.path as string);
  }
  return seen.size;
}
