// Starred messages and results (spec v3 10.2).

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

/** An image a star can show: a served attachment or result file, or a web URL. */
export type StarImage =
  | { kind: "attachment"; handle: string; name: string }
  | { kind: "file"; index: number; name: string }
  | { kind: "url"; url: string; name: string };

export interface StarRow {
  key: string;
  kind: "user" | "agent" | "result";
  /** The first two non-empty lines, for the collapsed card and the CLI. */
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

/** Rows newest star first; keys whose entry is gone are dropped (spec 10.2). */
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
    const text = withoutVis(raw)
      .split("\n")
      .filter((l) => l.trim())
      .slice(0, 2)
      .join("\n");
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
