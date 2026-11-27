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

export function fileLinks(lines: readonly string[], ctx: FileContext): FileLinkRecord[] {
  const out: FileLinkRecord[] = [];
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!looksLikePath(line)) continue;
    const label = scrub(basename(line) || line) || "file";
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
