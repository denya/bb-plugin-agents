// Starred messages and results.

import type { FileLinkRecord, PublicEntry, StarredJson } from "./types.ts";
import { withoutVis } from "./vis.ts";

export const STAR_KEY = /^e:(c_\d{6})$/;

export function setStar(
  file: StarredJson,
  key: string,
  starred: boolean,
  now = new Date().toISOString(),
): boolean {
  const has = file.items.some((i) => i.key === key);
  if (starred && !has) {
    file.items.push({ key, at: now });
    return true;
  }
  if (!starred && has) {
    file.items = file.items.filter((i) => i.key !== key);
    return true;
  }
  return false;
}

const IMAGE_EXT = /\.(png|jpe?g|gif|webp|heic|heif|avif|bmp)$/i;
const MD_IMAGE = /!\[([^\]]*)\]\((https:\/\/[^\s)]+)\)/g;
export const MAX_STAR_IMAGES = 6;

/** Raster types the /star-image route serves; SVG is left out on purpose. */
export const STAR_IMAGE_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".heic": "image/heic",
  ".heif": "image/heif",
  ".avif": "image/avif",
  ".bmp": "image/bmp",
};

/**
 * B-198 (Security's audit H7): the bytes are the image their type says. A
 * file named .png that holds anything else (a key behind a symlink) is not served.
 */
export function imageBytesMatch(bytes: Uint8Array, type: string): boolean {
  const b = (i: number) => bytes[i] ?? -1;
  const ascii = (from: number, text: string) =>
    [...text].every((ch, i) => b(from + i) === ch.charCodeAt(0));
  switch (type) {
    case "image/png":
      return [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((v, i) => b(i) === v);
    case "image/jpeg":
      return b(0) === 0xff && b(1) === 0xd8 && b(2) === 0xff;
    case "image/gif":
      return ascii(0, "GIF87a") || ascii(0, "GIF89a");
    case "image/webp":
      return ascii(0, "RIFF") && ascii(8, "WEBP");
    case "image/bmp":
      return ascii(0, "BM");
    case "image/heic":
    case "image/heif":
    case "image/avif":
      return ascii(4, "ftyp");
    default:
      return false;
  }
}

/** An image a star can show: a served attachment or result file, or a web URL. */
export type StarImage =
  | { kind: "attachment"; handle: string; name: string }
  | { kind: "file"; index: number; name: string }
  | { kind: "url"; url: string; name: string };

export interface StarRow {
  key: string;
  kind: "user" | "agent" | "result";
  /** The first two lines with words, plain text (plainPreview), for the collapsed card and the CLI. */
  text: string;
  /** The whole message as Markdown (vis markers kept), for the expanded card. */
  body: string;
  vis: string[];
  images: StarImage[];
  /** Result files and links that are not images. */
  files: FileLinkRecord[];
  /** Names of attachments that are not images. */
  attachments: string[];
  by: string;
  title: string | null;
  ts: string;
  anchor: string;
}

export function isImageName(name: string, mime?: string | null): boolean {
  return (mime ?? "").startsWith("image/") || IMAGE_EXT.test(name);
}

// A table's separator row, a horizontal rule, a code fence: no words to show.
const NO_TEXT_LINE =
  /^\s*(\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?|([-*_]\s*){3,}|(`{3,}|~{3,}).*)\s*$/;

const CODE_SPAN = /(`[^`]+`)/;
const BARE_URL = /(https?:\/\/[^\s<>()\]]+)/;

/**
 * Emphasis and strike marks off a stretch of prose. Underscores inside a word
 * stay (snake_case, __init__, отчёт_2026_финал.md): a word is letters and
 * digits of any script, not only Latin ones, with their combining marks (a
 * macOS file name spells «й» as «и» plus a mark).
 */
function unmark(s: string): string {
  return s
    .replace(/\*\*(?=\S)(.+?)(?<=\S)\*\*/g, "$1")
    .replace(/(^|[^\p{L}\p{M}\p{N}_])__(?=\S)(.+?)(?<=\S)__(?![\p{L}\p{M}\p{N}_])/gu, "$1$2")
    .replace(/~~(?=\S)(.+?)(?<=\S)~~/g, "$1")
    .replace(/(^|[^\p{L}\p{M}\p{N}_*])\*(?=\S)([^*]+?)(?<=\S)\*(?![\p{L}\p{M}\p{N}_*])/gu, "$1$2")
    .replace(/(^|[^\p{L}\p{M}\p{N}_])_(?=\S)([^_]+?)(?<=\S)_(?![\p{L}\p{M}\p{N}_])/gu, "$1$2");
}

/**
 * One Markdown line as plain text: no marks, link syntax or table pipes. The
 * text of a code span and a bare address are kept as they are: `__init__`
 * and https://x.io/_a_/b are not emphasis.
 */
function plainLine(line: string): string {
  let s = line
    .replace(/^\s{0,3}#{1,6}\s+/, "")
    .replace(/^\s*(>\s?)+/, "")
    .split(CODE_SPAN)
    .map((part, i) =>
      i % 2 === 1
        ? part.slice(1, -1)
        : part
            .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
            .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
            .replace(/<(https?:\/\/[^>\s]+)>/g, "$1")
            .split(BARE_URL)
            .map((text, j) => (j % 2 === 1 ? text : unmark(text)))
            .join(""),
    )
    .join("");
  if (/^\s*\|.*\|\s*$/.test(s))
    s = s
      .trim()
      .slice(1, -1)
      .split("|")
      .map((c) => c.trim())
      .filter(Boolean)
      .join(" · ");
  return s.trim();
}

/** The first two lines with words, as plain text, for a collapsed star (D1). */
export function plainPreview(markdown: string): string {
  const out: string[] = [];
  for (const line of markdown.split("\n")) {
    if (!line.trim() || NO_TEXT_LINE.test(line)) continue;
    const text = plainLine(line);
    if (text) out.push(text);
    if (out.length === 2) break;
  }
  return out.join("\n");
}

/** Rows newest star first; keys whose entry is gone are dropped. */
export function starRows(
  file: StarredJson,
  entries: readonly PublicEntry[],
  agentName: string,
): StarRow[] {
  const byId = new Map(entries.map((e) => [e.id, e]));
  const out: StarRow[] = [];
  for (const item of [...file.items].sort((a, b) => b.at.localeCompare(a.at))) {
    const id = STAR_KEY.exec(item.key)?.[1];
    const e = id ? byId.get(id) : undefined;
    if (!e || e.kind === "notice") continue;
    const raw = e.text ?? "";
    const text = plainPreview(withoutVis(raw));
    const images: StarImage[] = [];
    for (const m of raw.matchAll(MD_IMAGE))
      images.push({ kind: "url", url: m[2] ?? "", name: m[1] ?? "" });
    const files: FileLinkRecord[] = [];
    const attachments: string[] = [];
    if (e.kind === "user")
      for (const a of e.attachments) {
        if (a.type === "localImage" || isImageName(a.name, a.mimeType))
          images.push({ kind: "attachment", handle: a.handle, name: a.name });
        else attachments.push(a.name);
      }
    if (e.kind === "task")
      (e.files ?? []).forEach((f, index) => {
        if (!("url" in f) && f.target.kind === "host" && isImageName(f.target.path))
          images.push({ kind: "file", index, name: f.label });
        else files.push(f);
      });
    const base = {
      key: item.key,
      text,
      body: raw,
      vis: "vis" in e && Array.isArray(e.vis) ? e.vis : [],
      images: images.slice(0, MAX_STAR_IMAGES),
      files,
      attachments,
      ts: e.ts,
      anchor: e.id,
    };
    if (e.kind === "user") out.push({ ...base, kind: "user", by: "You", title: null });
    else if (e.kind === "agent") out.push({ ...base, kind: "agent", by: agentName, title: null });
    else out.push({ ...base, kind: "result", by: agentName, title: e.title });
  }
  return out;
}

/** The local file behind a star's image, or null when the entry has no such image. */
export function starImagePath(
  entries: readonly PublicEntry[],
  entryId: string,
  ref: { handle?: string; file?: number },
): string | null {
  const e = entries.find((x) => x.id === entryId);
  if (!e) return null;
  if (e.kind === "user" && ref.handle) {
    const a = e.attachments.find((x) => x.handle === ref.handle);
    return a && (a.type === "localImage" || isImageName(a.name, a.mimeType)) ? a.path : null;
  }
  if (e.kind === "task" && ref.file !== undefined) {
    const f = e.files?.[ref.file];
    return f && !("url" in f) && f.target.kind === "host" && isImageName(f.target.path)
      ? f.target.path
      : null;
  }
  return null;
}

/**
 * Security's re-check of H7: a worker's result file is served only outside the
 * agents' data, keys and app data. Hidden folders are refused, except BB's
 * workspaces and thread storage where workers write their files.
 */
export function starFileAllowed(real: string, home: string): boolean {
  const h = home.replace(/\/+$/, "");
  if (!real.startsWith(`${h}/`)) return !/\/\.[^/]/.test(real);
  const rel = real.slice(h.length + 1);
  if (/^\.bb\/(plugins|thread-storage)\//.test(rel)) return true;
  if (
    /^Library\/(Keychains|Application Support|Containers|Group Containers|Mail|Messages)\//.test(
      rel,
    )
  )
    return false;
  return !/(^|\/)\.[^/]/.test(rel);
}
