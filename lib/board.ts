// The product board: the developer backlog (`.dev/backlog.md`, `.dev/done.md`
// in the plugin's own checkout, local and never committed) and the live work
// of every agent, as Kanban columns. Read at call time, so the board is always
// current. A marketplace install has no `.dev/`: the board then shows only the
// agents' work.

import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { Task } from "./types.ts";

export type BoardColumn = "backlog" | "next" | "progress" | "waiting" | "done";
export const COLUMNS: readonly BoardColumn[] = ["backlog", "next", "progress", "waiting", "done"];

export interface BoardCard {
  /** Unique on the board (a backlog id can repeat). */
  key: string;
  /** B-0xx, S-0xx or a task ref. */
  id: string;
  title: string;
  priority: string | null;
  owner: string | null;
  column: BoardColumn;
  source: "backlog" | "shipped" | "task";
  /** The status as written, or the task's state. */
  status: string;
  /** A short mark beside the status: blocked, waits on BB core, … */
  badge: string | null;
  /** ISO date or time, when known. */
  at: string | null;
  threadId: string | null;
  slug: string | null;
}

export interface BoardView {
  /** The backlog file was found. */
  backlog: boolean;
  backlogAt: string | null;
  cards: BoardCard[];
  readAt: string;
}

const TITLE_MAX = 160;
const STATUS_MAX = 400;
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const plain = (s: string) => s.replace(/`/g, "").replace(/\s+/g, " ").trim();

interface Entry {
  id: string;
  title: string;
  body: string[];
}

/** `### <ID> title` blocks; the body runs to the next heading. */
function entries(md: string, idRe: RegExp): Entry[] {
  const out: Entry[] = [];
  let cur: Entry | null = null;
  for (const line of md.split("\n")) {
    if (line.startsWith("#")) {
      cur = null;
      const m = /^###\s+(\S+)\s+(.*)$/.exec(line);
      if (m?.[1] && idRe.test(m[1])) {
        cur = { id: m[1], title: m[2] ?? "", body: [] };
        out.push(cur);
      }
      continue;
    }
    cur?.body.push(line);
  }
  return out;
}

/** The value of `Key:` up to the next ` · ` on any body line. */
function field(body: string[], key: string): string | null {
  const re = new RegExp(`(?:^|·)\\s*-?\\s*${key}:\\s*([^·]*)`, "i");
  for (const line of body) {
    const m = re.exec(line);
    if (m?.[1]?.trim()) return m[1].trim();
  }
  return null;
}

// Waiting on a person, named in the file (the owner): «waiting for Ana»,
// «needs Ana's list». BB and its maintainers are not the owner.
const OWNER = /\b(waiting (for|on)|waits on|needs) (?!BB\b)[A-Z][a-z]+\b/;
const DONE = /^(obsolete|merged|released|fixed|decided|done|shipped|landed)\b/i;
const PROGRESS = /^(in progress|building|built\b)/i;

/** Where a backlog status puts its card. Order matters: the owner first. */
export function columnOf(
  status: string,
  priority: string | null,
): { column: BoardColumn; badge: string | null } {
  const s = status.trim();
  if (OWNER.test(s)) return { column: "waiting", badge: null };
  if (DONE.test(s) && !/\bopen\b/i.test(s)) return { column: "done", badge: null };
  if (PROGRESS.test(s)) return { column: "progress", badge: null };
  const top = priority === "P0" || priority === "P1";
  if (/^blocked\b/i.test(s)) return { column: "backlog", badge: "blocked" };
  if (/^waiting for bb\b|needs bb\b/i.test(s)) return { column: "backlog", badge: "waits on BB" };
  if (/^waiting for\b/i.test(s)) return { column: top ? "next" : "backlog", badge: "waiting" };
  if (/^not landed\b|parked/i.test(s)) return { column: "backlog", badge: "parked" };
  return { column: top ? "next" : "backlog", badge: null };
}

/** The entry's own priority: the first P0–P3 on its Priority line, else the section's. */
export function priorityOf(body: string[], section: string | null): string | null {
  const p = field(body, "Priority");
  const m = p ? /\bP[0-3]\b/.exec(p) : null;
  return m ? m[0] : section;
}

export function parseBacklog(
  md: string,
  owners: Map<string, string>,
  names: readonly string[] = [],
): BoardCard[] {
  // Section priority from `## P1 — …` headings, as a fallback.
  const sectionOf = new Map<number, string>();
  let section: string | null = null;
  const lines = md.split("\n");
  lines.forEach((line, i) => {
    const m = /^##\s+(P[0-3])\b/.exec(line);
    if (m?.[1]) section = m[1];
    else if (/^##\s/.test(line)) section = null;
    sectionOf.set(i, section ?? "");
  });
  const cards: BoardCard[] = [];
  let index = 0;
  let lineNo = 0;
  const headingSection = new Map<string, string | null>();
  for (const line of lines) {
    const m = /^###\s+(B-\d+)\b/.exec(line);
    if (m?.[1]) headingSection.set(`${m[1]}#${index++}`, sectionOf.get(lineNo) || null);
    lineNo++;
  }
  index = 0;
  for (const e of entries(md, /^B-\d+$/)) {
    const key = `${e.id}#${index++}`;
    const priority = priorityOf(e.body, headingSection.get(key) ?? null);
    const status = plain(field(e.body, "Status") ?? "open");
    const { column, badge } = columnOf(status, priority);
    cards.push({
      key,
      id: e.id,
      title: clip(plain(e.title), TITLE_MAX),
      priority,
      owner: ownerOf(status, owners, names),
      column,
      source: "backlog",
      status: clip(status, STATUS_MAX),
      badge,
      at: field(e.body, "Date")?.match(/\d{4}-\d{2}-\d{2}/)?.[0] ?? null,
      threadId: null,
      slug: null,
    });
  }
  return cards;
}

/**
 * Who works on an entry, from its status only (the body names reporters too):
 * an agent whose task runs in a thread the status names, or «<agent> task».
 */
export function ownerOf(
  status: string,
  owners: Map<string, string>,
  names: readonly string[] = [],
): string | null {
  for (const m of status.matchAll(/\bthr_[a-z0-9]{6,}\b/g)) {
    const who = owners.get(m[0]);
    if (who) return who;
  }
  for (const name of names) if (status.includes(`${name} task`)) return name;
  return null;
}

/** Shipped entries (`### S-0xx`) dated within `days` of `now`, newest first as written. */
export function parseDone(md: string, now: Date, days = 2): BoardCard[] {
  const since = new Date(now.getTime() - days * 86_400_000).toISOString().slice(0, 10);
  const cards: BoardCard[] = [];
  for (const e of entries(md, /^S-\d+$/)) {
    const date = e.body.join(" ").match(/Date:\s*(\d{4}-\d{2}-\d{2})/)?.[1] ?? null;
    if (!date || date < since) continue;
    const tag = e.body.join(" ").match(/tag\s+`?(v\d+\.\d+\.\d+)/)?.[1];
    cards.push({
      key: `${e.id}#done`,
      id: e.id,
      title: clip(plain(e.title), TITLE_MAX),
      priority: null,
      owner: null,
      column: "done",
      source: "shipped",
      status: tag ? `shipped · ${tag}` : "shipped",
      badge: null,
      at: date,
      threadId: null,
      slug: null,
    });
  }
  return cards;
}

export interface AgentTasks {
  slug: string;
  name: string;
  tasks: readonly Task[];
}

const RECENT_MS = 12 * 3_600_000;
/** Newest finished tasks on the board. */
const FINISHED_MAX = 20;
/** Newest shipped entries on the board; the full list stays in done.md. */
const SHIPPED_MAX = 12;

/** Live work of the agents: open tasks, and the newest tasks that ended in the last 12 hours. */
export function taskCards(agents: readonly AgentTasks[], now: Date): BoardCard[] {
  const cards: BoardCard[] = [];
  const finished: BoardCard[] = [];
  for (const a of agents) {
    for (const t of a.tasks) {
      if (t.purpose === "avatar") continue;
      const base = {
        key: `${a.slug}:${t.ref}`,
        id: t.ref,
        title: clip(plain(t.title), TITLE_MAX),
        priority: null,
        owner: a.name,
        source: "task" as const,
        badge: null,
        threadId: t.route ? null : t.threadId,
        slug: a.slug,
      };
      if (t.state === "needs_you" && !t.needsYou?.dismissedAt) {
        cards.push({
          ...base,
          column: "waiting",
          status: clip(plain(t.needsYou?.text ?? "needs you"), STATUS_MAX),
          at: t.startedAt ?? t.createdAt,
        });
      } else if (t.state === "review") {
        // Finished with a result that carries no status line: the user looks at it.
        cards.push({ ...base, column: "waiting", status: "result to review", at: t.finishedAt });
      } else if (["queued", "starting", "running", "needs_you"].includes(t.state)) {
        cards.push({
          ...base,
          column: "progress",
          status: t.state === "needs_you" ? "running" : t.state,
          at: t.startedAt ?? t.createdAt,
        });
      } else if (t.finishedAt && now.getTime() - Date.parse(t.finishedAt) < RECENT_MS) {
        finished.push({ ...base, column: "done", status: t.state, at: t.finishedAt });
      }
    }
  }
  finished.sort((a, b) => (b.at ?? "").localeCompare(a.at ?? ""));
  return [...cards, ...finished.slice(0, FINISHED_MAX)];
}

/**
 * The `.dev/` folder of the main checkout: beside the source, or, in a git
 * worktree, beside the repository the worktree belongs to.
 */
export function devDir(sourceDir: string | null): string | null {
  if (!sourceDir) return null;
  const own = join(sourceDir, ".dev");
  if (existsSync(join(own, "backlog.md"))) return own;
  const git = join(sourceDir, ".git");
  try {
    if (!statSync(git).isFile()) return null;
    const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(git, "utf8"));
    if (!m?.[1]) return null;
    const gitdir = isAbsolute(m[1]) ? m[1] : resolve(sourceDir, m[1]);
    // <repo>/.git/worktrees/<name> → <repo>
    const repo = dirname(dirname(dirname(gitdir)));
    const main = join(repo, ".dev");
    return existsSync(join(main, "backlog.md")) ? main : null;
  } catch {
    return null;
  }
}

const ORDER: Record<string, number> = { P0: 0, P1: 1, P2: 2, P3: 3 };

export function buildBoard(
  dir: string | null,
  agents: readonly AgentTasks[],
  now = new Date(),
): BoardView {
  const owners = new Map<string, string>();
  for (const a of agents) for (const t of a.tasks) if (t.threadId) owners.set(t.threadId, a.name);
  const read = (name: string) => {
    if (!dir) return null;
    try {
      return readFileSync(join(dir, name), "utf8");
    } catch {
      return null;
    }
  };
  const backlogMd = read("backlog.md");
  const doneMd = read("done.md");
  let backlogAt: string | null = null;
  if (dir && backlogMd !== null) {
    try {
      backlogAt = statSync(join(dir, "backlog.md")).mtime.toISOString();
    } catch {}
  }
  const cards = [
    ...(backlogMd
      ? parseBacklog(
          backlogMd,
          owners,
          agents.map((a) => a.name),
        )
      : []),
    ...(doneMd ? parseDone(doneMd, now).slice(0, SHIPPED_MAX) : []),
    ...taskCards(agents, now),
  ];
  const rank = (c: BoardCard) => ORDER[c.priority ?? ""] ?? 9;
  const col = (c: BoardCard) => COLUMNS.indexOf(c.column);
  cards.sort((a, b) => {
    if (a.column !== b.column) return col(a) - col(b);
    if (a.column === "done") return (b.at ?? "").localeCompare(a.at ?? "");
    return rank(a) - rank(b) || (b.at ?? "").localeCompare(a.at ?? "");
  });
  return { backlog: backlogMd !== null, backlogAt, cards, readAt: now.toISOString() };
}
