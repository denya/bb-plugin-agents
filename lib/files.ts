// FILES: lines → file link targets.

import { basename, isAbsolute, normalize, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { isLocalDest, type LocalLink, rewriteLocalLinks } from "./localLinks.ts";
import { scrub } from "./scrub.ts";
import type { FileLinkRecord } from "./types.ts";

export interface FileContext {
  threadId: string;
  hostId: string | null;
  environmentId: string | null;
  storageRoot: string | null;
  /** Absolute path of the worker's workspace, when known. */
  workspacePath?: string | null;
}

function looksLikePath(line: string): boolean {
  if (line.length === 0 || line.length > 1024) return false;
  if (/\s{2,}/.test(line)) return false;
  if (/^[a-z]+:\/\//i.test(line)) return false;
  if (line.includes("..")) return false;
  return /^[~./\w@-][\w@./~ +()-]*$/u.test(line) || isAbsolute(line);
}

/** `path | label` → [path, label]. */
function splitLabel(raw: string): [string, string | null] {
  const at = raw.lastIndexOf(" | ");
  if (at < 0) return [raw.trim(), null];
  const label = raw.slice(at + 3).trim();
  return [raw.slice(0, at).trim(), label ? label.slice(0, 120) : null];
}

function linkLabel(url: URL): string {
  const seg = url.pathname.split("/").filter(Boolean).pop();
  return seg ? `${url.hostname} · ${decodeURIComponent(seg)}` : url.hostname;
}

export function fileLinks(lines: readonly string[], ctx: FileContext): FileLinkRecord[] {
  const out: FileLinkRecord[] = [];
  for (const rawLine of lines) {
    const [line, given] = splitLabel(rawLine.trim());
    const rec = fileLinkOf(line, given, ctx);
    if (rec) out.push(rec);
  }
  return out;
}

/** AGT-348 (D-042): one record from a path (or URL) and its label, kept apart. */
export function fileLinkOf(
  line: string,
  labelIn: string | null,
  ctx: FileContext,
): FileLinkRecord | null {
  const given = labelIn?.trim() ? labelIn.trim().slice(0, 120) : null;
  if (/^https?:\/\//i.test(line)) {
    try {
      const url = new URL(line);
      return { label: scrub(given ?? linkLabel(url)) || url.hostname, url: url.toString() };
    } catch {
      return null; // not a link
    }
  }
  if (!looksLikePath(line)) return null;
  const label = scrub(given ?? (basename(line) || line)) || "file";
  if (isAbsolute(line)) {
    const path = normalize(line);
    if (ctx.storageRoot) {
      const rel = relative(ctx.storageRoot, path);
      if (rel && !rel.startsWith("..") && !isAbsolute(rel))
        return { label, target: { kind: "thread-storage", threadId: ctx.threadId, path: rel } };
    }
    if (ctx.workspacePath && ctx.environmentId) {
      const rel = relative(ctx.workspacePath, path);
      if (rel && !rel.startsWith("..") && !isAbsolute(rel))
        return {
          label,
          target: { kind: "workspace", environmentId: ctx.environmentId, path: rel },
        };
    }
    if (ctx.hostId) return { label, target: { kind: "host", hostId: ctx.hostId, path } };
    return null;
  }
  if (!ctx.environmentId) return null;
  const path = normalize(line).replace(/^\.\//, "");
  return { label, target: { kind: "workspace", environmentId: ctx.environmentId, path } };
}

// ----- AGT-342 (D-036): local links in the text ------------------------------

/** A local link's destination as an absolute path, or null when it is not one. */
export function localPathOf(dest: string, home: string): string | null {
  const d = dest.trim();
  if (!isLocalDest(d)) return null;
  if (/^file:\/\//i.test(d)) {
    try {
      return normalize(fileURLToPath(d));
    } catch {
      return null;
    }
  }
  let p = d;
  try {
    p = decodeURI(d);
  } catch {
    p = d;
  }
  return normalize(p.startsWith("~/") ? `${home}${p.slice(1)}` : p);
}

/** Server side: the text with local links rewritten, and the links for file records. */
export function extractLocalLinks(
  text: string,
  home: string,
): { text: string; links: LocalLink[] } {
  return rewriteLocalLinks(text, (d) => localPathOf(d, home));
}

/** File records for those links, after the ones already there; no duplicates. */
export function withLocalLinks(
  files: readonly FileLinkRecord[],
  links: readonly LocalLink[],
  ctx: FileContext,
): FileLinkRecord[] {
  const key = (f: FileLinkRecord) => ("url" in f ? f.url : `${f.target.kind}:${f.target.path}`);
  const have = new Set(files.map(key));
  const more = links
    .map((l) => fileLinkOf(l.path, l.label ?? null, ctx))
    .filter((f): f is FileLinkRecord => f !== null)
    .filter((f) => {
      if (have.has(key(f))) return false;
      have.add(key(f));
      return true;
    });
  return [...files, ...more];
}
