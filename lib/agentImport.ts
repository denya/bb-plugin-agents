/**
 * B-009: agents from files. A Markdown file with an optional front matter
 * (`name`, `description` or `role`, `emoji`) becomes an agent: the body is its
 * instructions. Claude Code agent files (~/.claude/agents/*.md) and simple
 * exported prompts fit as they are. Each agent arrives archived, so nothing
 * runs until the user switches it on; a name already taken is left alone.
 */
import { readdir, readFile, stat } from "node:fs/promises";
import { basename, extname, isAbsolute, join } from "node:path";
import { isSingleEmoji } from "./avatar.ts";
import { createAgent } from "./ops.ts";
import type { Runtime } from "./runtime.ts";
import { charCount, FILE_LIMITS } from "./types.ts";

export const IMPORT_MAX_FILES = 50;

export interface ParsedAgent {
  name: string;
  instructions: string;
  emoji: string | null;
}

const unquote = (v: string) => v.trim().replace(/^(["'])(.*)\1$/, "$2");

/** Front matter (`---` … `---`, `key: value` lines) and body; no front matter → body only. */
export function parseAgentFile(text: string, fileName: string): ParsedAgent {
  const src = text.replace(/^﻿/, "").replace(/\r\n/g, "\n");
  const meta: Record<string, string> = {};
  let body = src;
  const m = /^---\n([\s\S]*?)\n---\n?/.exec(src);
  if (m?.[1] !== undefined) {
    body = src.slice(m[0].length);
    for (const line of m[1].split("\n")) {
      const kv = /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(line);
      if (kv?.[1] && kv[2] !== undefined) meta[kv[1].toLowerCase()] = unquote(kv[2]);
    }
  }
  const fallback = basename(fileName, extname(fileName)).replace(/[-_]+/g, " ").trim();
  const name = (meta.name || fallback).slice(0, 60).trim();
  const role = (meta.description || meta.role || "").trim();
  const text2 = body.trim();
  const instructions = role && !text2.startsWith(role) ? `${role}\n\n${text2}`.trim() : text2;
  const emoji = meta.emoji && isSingleEmoji(meta.emoji) ? meta.emoji : null;
  return { name, instructions, emoji };
}

/** Markdown files of a path: the file itself, or a folder's *.md (not recursive). */
export async function agentFiles(path: string): Promise<string[]> {
  if (!isAbsolute(path)) throw new Error(`Give the path as an absolute path: ${path}`);
  const s = await stat(path);
  if (s.isFile()) return [path];
  const names = (await readdir(path)).filter((n) => n.toLowerCase().endsWith(".md")).sort();
  return names.map((n) => join(path, n));
}

export interface AgentImportRow {
  file: string;
  name: string;
  state: "created" | "exists" | "error" | "would-create";
  slug?: string;
  error?: string;
}

/** Imports each file as an archived agent. */
export async function importAgents(
  rt: Runtime,
  paths: readonly string[],
  opts: { dryRun?: boolean } = {},
): Promise<AgentImportRow[]> {
  const files: string[] = [];
  for (const p of paths) files.push(...(await agentFiles(p)));
  if (files.length > IMPORT_MAX_FILES)
    throw new Error(`At most ${IMPORT_MAX_FILES} files at once; got ${files.length}.`);
  const names = new Set(
    rt.store.slugs().map((s) => rt.store.require(s).agent.name.trim().toLowerCase()),
  );
  const rows: AgentImportRow[] = [];
  for (const file of files) {
    let parsed: ParsedAgent;
    try {
      parsed = parseAgentFile(await readFile(file, "utf8"), file);
    } catch (err) {
      rows.push({ file, name: "", state: "error", error: (err as Error).message });
      continue;
    }
    const row: AgentImportRow = { file, name: parsed.name, state: "created" };
    if (!parsed.name) {
      rows.push({ ...row, state: "error", error: "no name" });
      continue;
    }
    if (!parsed.instructions) {
      rows.push({ ...row, state: "error", error: "no instructions in the file" });
      continue;
    }
    if (charCount(parsed.instructions) > FILE_LIMITS.identity) {
      rows.push({
        ...row,
        state: "error",
        error: `instructions too long: ${charCount(parsed.instructions)} of ${FILE_LIMITS.identity} characters`,
      });
      continue;
    }
    const key = parsed.name.toLowerCase();
    if (names.has(key)) {
      rows.push({ ...row, state: "exists" });
      continue;
    }
    names.add(key);
    if (opts.dryRun) {
      rows.push({ ...row, state: "would-create" });
      continue;
    }
    try {
      const made = await createAgent(rt, {
        name: parsed.name,
        role: parsed.instructions,
        bindings: [],
      });
      await rt.store.run(made.slug, async () => {
        const a = rt.store.require(made.slug).agent;
        a.archivedAt = new Date().toISOString();
        if (parsed.emoji) a.avatar = { kind: "emoji", value: parsed.emoji };
        await rt.store.saveAgent(made.slug);
        await rt.store.appendLog(made.slug, `imported from ${basename(file)}, archived`);
      });
      rt.signal(made.slug, "archived");
      rows.push({ ...row, slug: made.slug });
    } catch (err) {
      rows.push({ ...row, state: "error", error: (err as Error).message });
    }
  }
  return rows;
}

export function importAgentsText(rows: readonly AgentImportRow[], dryRun: boolean): string {
  const line = (r: AgentImportRow) =>
    r.state === "error"
      ? `✗ ${basename(r.file)}: ${r.error}`
      : r.state === "exists"
        ? `= ${r.name}: an agent with this name exists, left as it is`
        : r.state === "would-create"
          ? `+ ${r.name} (would be created, archived)`
          : `+ ${r.name} (${r.slug}), archived`;
  const made = rows.filter((r) => r.state === "created" || r.state === "would-create").length;
  return [
    ...rows.map(line),
    dryRun
      ? `${made} would be created. Nothing was changed (dry run).`
      : `${made} created, archived: switch each on in the app, under archived agents.`,
  ].join("\n");
}
