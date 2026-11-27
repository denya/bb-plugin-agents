// FILES: lines → file link targets (spec 9, "File links").

import { basename, isAbsolute, normalize, relative } from "node:path";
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

/** `path | label` → [path, label] (spec v3 10.1). */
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
    if (/^https?:\/\//i.test(line)) {
      try {
        const url = new URL(line);
        out.push({ label: scrub(given ?? linkLabel(url)) || url.hostname, url: url.toString() });
      } catch {
        // not a link
      }
      continue;
    }
    if (!looksLikePath(line)) continue;
    const label = scrub(given ?? (basename(line) || line)) || "file";
    if (isAbsolute(line)) {
      const path = normalize(line);
      if (ctx.storageRoot) {
        const rel = relative(ctx.storageRoot, path);
        if (rel && !rel.startsWith("..") && !isAbsolute(rel)) {
          out.push({
            label,
            target: { kind: "thread-storage", threadId: ctx.threadId, path: rel },
          });
          continue;
        }
      }
      if (ctx.workspacePath && ctx.environmentId) {
        const rel = relative(ctx.workspacePath, path);
        if (rel && !rel.startsWith("..") && !isAbsolute(rel)) {
          out.push({
            label,
            target: { kind: "workspace", environmentId: ctx.environmentId, path: rel },
          });
          continue;
        }
      }
      if (ctx.hostId) out.push({ label, target: { kind: "host", hostId: ctx.hostId, path } });
      continue;
    }
    if (ctx.environmentId) {
      const path = normalize(line).replace(/^\.\//, "");
      out.push({ label, target: { kind: "workspace", environmentId: ctx.environmentId, path } });
    }
  }
  return out;
}
